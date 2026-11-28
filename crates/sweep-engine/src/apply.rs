//! Apply selected plan candidates with revalidation and filesystem deletes.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use sweep_errors::{EngineError, FailureReasonCode, GuardrailError};
use sweep_types::{
    ApplyOutcome, ApplyReport, EntryType, PathFailure, ScanCandidate, ScanEntry, ScanPlan,
    PROTOCOL_VERSION,
};

use crate::guardrails;

type FileIdentity = (u64, u64);

struct RevalidatedEntry {
    entry: ScanEntry,
    identity: Option<FileIdentity>,
}

fn file_identity(path: &Path, meta: &fs::Metadata) -> std::io::Result<Option<FileIdentity>> {
    sweep_fs::file_identity(path, meta).map(|id| id.map(|id| (id.device, id.inode)))
}

/// Apply a [`ScanPlan`]: revalidate selected candidates, delete ready entries, return a report.
pub fn apply_plan(plan: &ScanPlan) -> Result<ApplyReport, EngineError> {
    apply_plan_controlled(plan, &AtomicBool::new(false), &mut |_| {})
}

/// Stops before the next destructive operation; a running removal finishes.
pub fn apply_plan_controlled(
    plan: &ScanPlan,
    cancelled: &AtomicBool,
    on_deleted: &mut dyn FnMut(&str),
) -> Result<ApplyReport, EngineError> {
    apply_plan_controlled_with_limit(plan, cancelled, &mut |_| {}, on_deleted, None)
}

pub fn apply_plan_controlled_with_limit(
    plan: &ScanPlan,
    cancelled: &AtomicBool,
    on_begin: &mut dyn FnMut(&str),
    on_deleted: &mut dyn FnMut(&str),
    max_bytes: Option<u64>,
) -> Result<ApplyReport, EngineError> {
    apply_plan_controlled_with_progress(
        plan,
        cancelled,
        on_begin,
        on_deleted,
        max_bytes,
        &mut |_, _, _| {},
    )
}

pub fn apply_plan_controlled_with_progress(
    plan: &ScanPlan,
    cancelled: &AtomicBool,
    on_begin: &mut dyn FnMut(&str),
    on_deleted: &mut dyn FnMut(&str),
    max_bytes: Option<u64>,
    on_preparing: &mut dyn FnMut(&str, usize, usize),
) -> Result<ApplyReport, EngineError> {
    apply_plan_controlled_with_activity(
        plan,
        cancelled,
        on_begin,
        on_deleted,
        max_bytes,
        on_preparing,
        &mut |_, _| {},
    )
}

/// Opt-in removal activity; the final report remains the outcome authority.
pub fn apply_plan_controlled_with_activity(
    plan: &ScanPlan,
    cancelled: &AtomicBool,
    on_begin: &mut dyn FnMut(&str),
    on_deleted: &mut dyn FnMut(&str),
    max_bytes: Option<u64>,
    on_preparing: &mut dyn FnMut(&str, usize, usize),
    on_activity: &mut dyn FnMut(&str, u64),
) -> Result<ApplyReport, EngineError> {
    if plan.protocol_version != PROTOCOL_VERSION {
        return Err(EngineError::Guardrail(
            GuardrailError::UnsupportedProtocolVersion {
                found: plan.protocol_version.clone(),
                expected: PROTOCOL_VERSION.to_owned(),
            },
        ));
    }

    guardrails::assert_safe_cwd(&plan.target_dir)?;
    let budget = sweep_fs::ResourceBudget::default();
    if plan.selected_candidate_ids.len()
        > sweep_types::ScanLimits::default().max_candidates as usize
    {
        budget.fail("maxCandidates");
    }
    let mut observed_bytes = 0u64;
    for candidate in &plan.candidates {
        if !budget.candidate(
            candidate.entry.path.len(),
            crate::candidate_field_chars(candidate),
        ) {
            break;
        }
        observed_bytes = observed_bytes
            .checked_add(candidate.entry.estimated_bytes)
            .filter(|&n| n <= 9_007_199_254_740_991)
            .ok_or_else(|| EngineError::InvalidPlan {
                message: "byte counter overflow".to_owned(),
            })?;
    }
    if plan.summary.estimated_total_bytes > 9_007_199_254_740_991 {
        return Err(EngineError::InvalidPlan {
            message: "byte counter overflow".to_owned(),
        });
    }
    if let Some(message) = budget.error() {
        return Err(EngineError::ResourceLimit { message });
    }

    // Vec::contains would make selection O(candidates × selected); the plan
    // format keeps `selected_candidate_ids` a Vec on the wire, so build the
    // lookup once here (JS already uses a Set).
    let selected_ids: std::collections::HashSet<&str> = plan
        .selected_candidate_ids
        .iter()
        .map(String::as_str)
        .collect();
    let selected: Vec<&ScanCandidate> = plan
        .candidates
        .iter()
        .filter(|candidate| selected_ids.contains(candidate.id.as_str()))
        .collect();

    let known_ids: std::collections::HashSet<&str> =
        plan.candidates.iter().map(|c| c.id.as_str()).collect();
    if known_ids.len() != plan.candidates.len()
        || selected_ids.iter().any(|id| !known_ids.contains(id))
    {
        return Err(EngineError::InvalidPlan {
            message: "duplicate candidate IDs or unknown selection".to_owned(),
        });
    }

    // The target is untrusted input too: a relative/`..`-carrying spelling
    // resolves against the applying process's cwd, and a leaf symlink like
    // /proc/self/cwd resolves to wherever the victim ran sweep - every
    // downstream canonical check then passes under the resolved path. Both
    // scanners refuse leaf-symlink roots, so a plan carrying one is forged.
    // JS parity: validatePlan + executePlanDeletion.
    if !has_canonical_spelling(&plan.target_dir) {
        return Err(EngineError::InvalidPlan {
            message: "plan targetDir is not a canonical absolute path".to_owned(),
        });
    }
    if path_uses_process_relative_root(&plan.target_dir) {
        return Err(EngineError::InvalidPlan {
            message: "plan targetDir resolves through a process-relative path".to_owned(),
        });
    }
    match fs::symlink_metadata(&plan.target_dir) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            return Err(EngineError::InvalidPlan {
                message: "plan target is not a real directory".to_owned(),
            });
        }
        Ok(_) => {}
        Err(err) => {
            return Err(EngineError::InvalidPlan {
                message: format!("plan target cannot be inspected: {err}"),
            });
        }
    }
    if selected.is_empty() {
        return Ok(ApplyReport::empty(plan));
    }
    // Resolve the target once: lexical containment alone is not enough - a
    // directory inside the tree can be swapped for a symlink between scan and
    // apply, and rm would then recurse through it outside the target.
    // An unresolvable root is NOT "no check": a dangling-then-repointed
    // target would otherwise proceed with zero canonical verification, so
    // every delete fails closed instead (JS parity: EOUTSIDE per entry).
    let real_root = fs::canonicalize(&plan.target_dir).ok();
    // Identity pin, not just a path: a root renamed away and recreated under
    // the same spelling resolves identically but is a different directory.
    // Unix dev:ino and Windows volume:file-index pin the directory identity.
    let real_root_id = real_root.as_deref().and_then(|root| {
        fs::metadata(root)
            .ok()
            .and_then(|meta| file_identity(root, &meta).ok().flatten())
    });
    let scanned_root = plan.target_identity.as_ref();
    let current_root = real_root_id.map(|(device, inode)| {
        sweep_fs::FileIdentity {
            device,
            inode,
            links: 0,
        }
        .snapshot()
    });
    if current_root.is_none() {
        return Err(EngineError::InvalidPlan {
            message: "filesystem root identity is unavailable; apply is disabled on this filesystem; rescanning cannot establish a stable identity".to_owned(),
        });
    }
    if scanned_root.is_none() || scanned_root != current_root.as_ref() {
        return Err(EngineError::InvalidPlan {
            message:
                "plan root identity is missing or changed since scan; scan again before applying"
                    .to_owned(),
        });
    }

    let mut ready: Vec<ScanEntry> = Vec::new();
    let mut entry_identities = std::collections::HashMap::new();
    let mut ids_by_path = std::collections::HashMap::new();
    let mut failed_paths: Vec<PathFailure> = Vec::new();

    let mut outcomes: Vec<ApplyOutcome> = selected
        .iter()
        .map(|c| ApplyOutcome {
            candidate_id: c.id.clone(),
            status: "unattempted".to_owned(),
            covered_by: None,
        })
        .collect();
    let outcome_index: std::collections::HashMap<&str, usize> = selected
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();
    for candidate in &selected {
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        outcomes[outcome_index[candidate.id.as_str()]].status = "failed".to_owned();
        if !is_path_within_root(&candidate.entry.path, &plan.target_dir) {
            failed_paths.push(path_failure(
                &candidate.entry.path,
                FailureReasonCode::OutsideTarget,
                "candidate path is outside the plan target directory".to_owned(),
            ));
            continue;
        }

        // A plan file is untrusted input: riskTier is attacker-controlled, so
        // safety classifications are re-derived from the path. The scanner
        // never emits the target root itself or anything inside VCS metadata -
        // a plan that selects them was hand-made. Aligned with the JS engine's
        // revalidateCandidates. Case-insensitive filesystems make "/TMP/PROJ"
        // the same directory as "/tmp/proj", so compare case-folded there.
        if same_resolved_path(&candidate.entry.path, &plan.target_dir) {
            failed_paths.push(path_failure(
                &candidate.entry.path,
                FailureReasonCode::ProtectedPath,
                "candidate path is the plan target directory itself".to_owned(),
            ));
            continue;
        }
        // A path spelling that is not canonical - a trailing separator or a
        // spelling normalize() would rewrite - can never be a scanner
        // product. `symlink_metadata` on a trailing separator follows a leaf
        // symlink to a directory, silently disabling the delete-time
        // symlink recheck. Runs after the semantic root checks so "is the
        // target" still reports protected_path; must run before the first
        // leaf-resolving syscall. JS parity: revalidateCandidates.
        if !has_canonical_spelling(&candidate.entry.path) {
            failed_paths.push(path_failure(
                &candidate.entry.path,
                FailureReasonCode::FilesystemError,
                "candidate path is not in canonical form".to_owned(),
            ));
            continue;
        }
        if guardrails::path_has_protected_vcs_segment(&candidate.entry.path) {
            failed_paths.push(path_failure(
                &candidate.entry.path,
                FailureReasonCode::ProtectedPath,
                "candidate path is inside protected VCS metadata".to_owned(),
            ));
            continue;
        }
        // JS parity: revalidateCandidates. A saved plan can rename a leaf to
        // look safe; the basename is what makes `.env`, `src`, and manifests
        // unremovable. Git's index does not cover gitignored env files.
        if std::path::Path::new(&candidate.entry.path)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(guardrails::is_protected_project_name)
        {
            failed_paths.push(path_failure(
                &candidate.entry.path,
                FailureReasonCode::ProtectedPath,
                "candidate is a protected project file (manifest, lockfile, env or src)".to_owned(),
            ));
            continue;
        }

        match revalidate_candidate(candidate, real_root.as_deref()) {
            Ok(validated) => {
                outcomes[outcome_index[candidate.id.as_str()]].status = "unattempted".to_owned();
                // Only a validated candidate can own a removal receipt. A
                // later rejected duplicate spelling must not overwrite it.
                ids_by_path
                    .entry(candidate.entry.path.as_str())
                    .or_insert(candidate.id.as_str());
                entry_identities.insert(validated.entry.path.clone(), validated.identity);
                ready.push(validated.entry);
            }
            Err(failure) => failed_paths.push(failure),
        }
    }

    // Resolve aliases once, before preflight can yield to external writers.
    // The same frozen keys drive deduplication, deletion IDs and coverage.
    let selected_keys: std::collections::HashMap<&str, String> = selected
        .iter()
        .map(|c| (c.id.as_str(), dedupe_key(&c.entry.path)))
        .collect();
    let ready = deduplicate_nested_entries(
        ready
            .into_iter()
            .map(|entry| {
                (
                    selected_keys[ids_by_path[entry.path.as_str()]].clone(),
                    entry,
                )
            })
            .collect(),
    );
    if let Some(limit) = max_bytes.filter(|_| !cancelled.load(Ordering::Acquire)) {
        let mut sizes = std::collections::HashMap::new();
        for (completed, (_, entry)) in ready.iter().enumerate() {
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            let id = ids_by_path[entry.path.as_str()];
            on_preparing(id, completed, ready.len());
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            let size = sweep_fs::measure_size_with_budget_controlled(
                camino::Utf8Path::new(&entry.path),
                plan.summary.exact,
                &budget,
                Some(cancelled),
            );
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            if let Some(message) = budget.error() {
                return Err(EngineError::ResourceLimit { message });
            }
            sizes.insert(entry.path.clone(), size);
            on_preparing(id, completed + 1, ready.len());
        }
        let mut total = 0u64;
        for (_, entry) in &ready {
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            let size = sizes
                .get(&entry.path)
                .ok_or_else(|| EngineError::InvalidPlan {
                    message: "missing refreshed size".to_owned(),
                })?;
            if !size.complete {
                return Err(GuardrailError::CurrentSizeUnavailable {
                    path: entry.path.clone(),
                }
                .into());
            }

            total = total
                .checked_add(size.bytes)
                .filter(|&n| n <= 9_007_199_254_740_991)
                .ok_or_else(|| EngineError::InvalidPlan {
                    message: "refreshed byte counter overflow".to_owned(),
                })?;
        }
        if !cancelled.load(Ordering::Acquire) && total > limit {
            return Err(GuardrailError::SizeLimitExceeded {
                selected_bytes: total,
            }
            .into());
        }
    }
    let mut deleted_count = 0u32;
    let mut total_bytes_freed = 0u64;

    let mut removed = std::collections::HashMap::new();
    let mut removed_dirs = std::collections::HashMap::new();
    // Recursive removals that failed part-way. A nested selection deduped
    // under one may already be gone; it was never "unattempted".
    let mut failed_dirs = std::collections::HashMap::new();
    for (key, entry) in ready {
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        // Original plan paths are stable data; live canonical parents are not.
        let id = ids_by_path[entry.path.as_str()];
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        // apply_begin must only fire for an entry that will actually be
        // attempted - a cancel landing between the checks above used to
        // paint a phantom "deleting" line for work that never ran.
        on_begin(id);
        // The callback can block on stdout or discover a closed consumer.
        // Recheck before crossing the destructive boundary in either case.
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        let result = match real_root.as_deref() {
            Some(root) => delete_entry(
                &entry,
                root,
                real_root_id,
                entry_identities[&entry.path],
                cancelled,
                &mut |count| on_activity(id, count),
            ),
            None => Err(path_failure(
                &entry.path,
                FailureReasonCode::OutsideTarget,
                "containment root could not be resolved".to_owned(),
            )),
        };
        match result {
            Ok(()) => {
                deleted_count += 1;
                total_bytes_freed += entry.estimated_bytes; // preflight checked all candidate bytes before any removal
                outcomes[outcome_index[id]].status = "deleted".to_owned();
                removed.insert(key.clone(), id);
                if entry.entry_type == EntryType::Directory && !entry.is_symlink {
                    removed_dirs.insert(key, id);
                }
                on_deleted(id);
            }
            Err(failure) => {
                outcomes[outcome_index[id]].status = "failed".to_owned();
                failed_paths.push(failure);
                if entry.entry_type == EntryType::Directory && !entry.is_symlink {
                    failed_dirs.insert(key, id);
                }
            }
        }
    }
    for c in &selected {
        let index = outcome_index[c.id.as_str()];
        if outcomes[index].status != "unattempted" {
            continue;
        }
        let key = &selected_keys[c.id.as_str()];
        // Nearest attempted ancestor decides: a completed one covers this
        // selection, a failed one leaves it failed (state uncertain, possibly
        // partially removed) and names the operation it was inside.
        let mut covering = removed.get(key.as_str()).map(|id| ("covered", *id));
        let mut parent = Path::new(&key).parent();
        while covering.is_none() {
            let Some(path) = parent else {
                break;
            };
            let spelled = path.to_string_lossy();
            covering = removed_dirs
                .get(spelled.as_ref())
                .map(|id| ("covered", *id))
                .or_else(|| failed_dirs.get(spelled.as_ref()).map(|id| ("failed", *id)));
            parent = path.parent();
        }
        if let Some((status, id)) = covering {
            outcomes[index].status = status.to_owned();
            outcomes[index].covered_by = Some(id.to_owned());
        }
    }

    Ok(ApplyReport {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        target_dir: plan.target_dir.clone(),
        selected_candidate_ids: selected.iter().map(|c| c.id.clone()).collect(),
        deleted_count,
        failed_count: failed_paths.len() as u32,
        total_bytes_freed,
        failed_paths,
        outcomes: Some(outcomes),
        interrupted: Some(cancelled.load(Ordering::Acquire)),
    })
}

fn revalidate_candidate(
    candidate: &ScanCandidate,
    real_root: Option<&Path>,
) -> Result<RevalidatedEntry, PathFailure> {
    let path = Path::new(candidate.entry.path.as_str());
    if let Some(root) = real_root {
        validate_real_parent(path, root)?;
    }
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) => {
            return Err(path_failure(
                &candidate.entry.path,
                classify_io_error(&err),
                err.to_string(),
            ));
        }
    };

    let is_symlink = meta.file_type().is_symlink();
    let entry_type = if is_symlink {
        EntryType::Symlink
    } else if meta.is_dir() {
        EntryType::Directory
    } else {
        EntryType::File
    };

    if is_symlink != candidate.entry.is_symlink {
        return Err(path_failure(
            &candidate.entry.path,
            FailureReasonCode::ChangedSymlinkState,
            "candidate type changed since plan creation".to_owned(),
        ));
    }

    if entry_type != candidate.entry.entry_type {
        return Err(path_failure(
            &candidate.entry.path,
            FailureReasonCode::ChangedEntryType,
            "candidate entry type changed since plan creation".to_owned(),
        ));
    }

    // Symlink candidates are unlinked (the link removed, never followed), so
    // real containment only matters for real entries - an ancestor swapped to
    // a symlink pointing outside the root must not be deleted through.
    if !is_symlink {
        if let Some(root) = real_root {
            match fs::canonicalize(path) {
                Ok(real_candidate) => {
                    // Canonical equality means the candidate IS the target root
                    // spelled differently (case-variant, symlinked parent) -
                    // never deletable.
                    if real_candidate == root {
                        return Err(path_failure(
                            &candidate.entry.path,
                            FailureReasonCode::ProtectedPath,
                            "candidate path resolves to the plan target directory itself"
                                .to_owned(),
                        ));
                    }
                    if !real_candidate.starts_with(root) {
                        return Err(path_failure(
                            &candidate.entry.path,
                            FailureReasonCode::OutsideTarget,
                            "candidate resolves outside the plan target directory".to_owned(),
                        ));
                    }
                    // A symlinked ancestor can place a lexical-clean path
                    // inside VCS metadata (sub -> repo/.git): check the
                    // canonical path too. JS parity.
                    if guardrails::path_has_protected_vcs_segment(&real_candidate.to_string_lossy())
                    {
                        return Err(path_failure(
                            &candidate.entry.path,
                            FailureReasonCode::ProtectedPath,
                            "candidate resolves inside protected VCS metadata".to_owned(),
                        ));
                    }
                }
                Err(err) => {
                    return Err(path_failure(
                        &candidate.entry.path,
                        classify_io_error(&err),
                        err.to_string(),
                    ));
                }
            }
        }
    }

    let current = sweep_fs::file_identity(path, &meta).map_err(|err| {
        path_failure(
            &candidate.entry.path,
            classify_io_error(&err),
            err.to_string(),
        )
    })?;
    if candidate.entry.identity.is_none()
        || candidate.entry.identity != current.map(sweep_fs::FileIdentity::snapshot)
    {
        return Err(path_failure(
            &candidate.entry.path,
            FailureReasonCode::FilesystemError,
            "candidate identity is missing or changed since scan; scan again".to_owned(),
        ));
    }
    Ok(RevalidatedEntry {
        entry: candidate.entry.clone(),
        identity: current.map(|id| (id.device, id.inode)),
    })
}

/// True when a path resolves through a process-relative magic root
/// (`/proc/self`, `/proc/<pid>/cwd|root|fd`, `/dev/fd`, `/dev/std*`): such a
/// spelling means "wherever the applying process runs". A forged plan can
/// carry `targetDir: /proc/self/cwd` + candidates inside it and delete under
/// the victim's cwd while every canonical check passes. JS parity:
/// pathUsesProcessRelativeRoot.
fn path_uses_process_relative_root(path: &str) -> bool {
    if cfg!(windows) {
        return false;
    }
    let segments: Vec<String> = lexical_abs(Path::new(path))
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(segment) => Some(segment.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    let (first, second, third) = (
        segments.first().map(String::as_str),
        segments.get(1).map(String::as_str),
        segments.get(2).map(String::as_str),
    );
    if first == Some("dev")
        && matches!(
            second,
            Some("fd") | Some("stdin") | Some("stdout") | Some("stderr")
        )
    {
        return true;
    }
    if first == Some("proc") && matches!(second, Some("self") | Some("thread-self")) {
        return true;
    }
    if first == Some("proc")
        && second.is_some_and(|pid| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()))
        && (matches!(
            third,
            Some("cwd") | Some("root") | Some("fd") | Some("fdinfo")
        ) || (third == Some("task")
            && segments
                .get(3)
                .is_some_and(|tid| !tid.is_empty() && tid.bytes().all(|b| b.is_ascii_digit()))
            && matches!(
                segments.get(4).map(String::as_str),
                Some("cwd") | Some("root") | Some("fd") | Some("fdinfo")
            )))
    {
        return true;
    }
    false
}

fn is_path_within_root(candidate_path: &str, root_path: &str) -> bool {
    let candidate = lexical_abs(Path::new(candidate_path));
    let root = lexical_abs(Path::new(root_path));
    if candidate == root {
        return true;
    }
    match candidate.strip_prefix(&root) {
        // Only an actual `..` first segment means escape - `..foo` is a legal
        // directory name that lives INSIDE the root and must not be refused.
        // A prefix check on the string would get this wrong; components do
        // not conflate the two.
        Ok(relative) => {
            !relative.as_os_str().is_empty()
                && relative.components().next() != Some(std::path::Component::ParentDir)
        }
        Err(_) => false,
    }
}

/// Resolved-path equality, case-folded where the filesystem is (macOS/Windows).
/// A case-variant spelling of the same directory must not slip past the
/// root-protection check on a case-insensitive volume.
fn same_resolved_path(a: &str, b: &str) -> bool {
    let ra = lexical_abs(Path::new(a));
    let rb = lexical_abs(Path::new(b));
    if ra == rb {
        return true;
    }
    if cfg!(windows) || cfg!(target_os = "macos") {
        ra.to_string_lossy().to_lowercase() == rb.to_string_lossy().to_lowercase()
    } else {
        false
    }
}

fn lexical_abs(path: &Path) -> std::path::PathBuf {
    use std::path::{Component, PathBuf};
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Comparison key for dedupe and outcome mapping: the *canonical* parent
/// joined to the leaf name, case-folded where the filesystem folds. Lexical
/// keys let a forged plan list the same inode twice through a symlinked
/// ancestor (`sub/x` and `alias/x` where `alias` -> `sub`) - the pair
/// survives dedupe and two delete jobs race onto one target. The leaf
/// itself is never resolved: two symlink candidates pointing at one target
/// are distinct unlinks. JS parity: dedupeKey.
fn dedupe_key(path: &str) -> String {
    let normalized = lexical_abs(Path::new(path));
    let key = match normalized
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok())
    {
        Some(real_parent) => real_parent.join(normalized.file_name().unwrap_or_default()),
        None => normalized,
    };
    let spelling = key.to_string_lossy().into_owned();
    if cfg!(windows) || cfg!(target_os = "macos") {
        spelling.to_lowercase()
    } else {
        spelling
    }
}

fn deduplicate_nested_entries(mut keyed: Vec<(String, ScanEntry)>) -> Vec<(String, ScanEntry)> {
    keyed.sort_by(|left, right| left.0.cmp(&right.0));
    let mut retained = Vec::new();
    let mut retained_exact = std::collections::HashSet::new();
    let mut retained_dirs = std::collections::HashSet::new();
    for (key, entry) in keyed {
        // Exact-path duplicates dedupe too - a crafted plan listing the same
        // path twice would otherwise double-delete and report a phantom
        // "missing" failure. Ancestor probing walks the entry's own parent
        // chain against retained directory keys: O(n * depth), not O(n²).
        // Aligned with the JS deduplicateNestedEntries.
        if retained_exact.contains(&key) {
            continue;
        }
        let mut inside_retained = false;
        let mut current = Path::new(key.as_str()).parent().map(Path::to_path_buf);
        while let Some(dir) = current {
            if retained_dirs.contains(dir.to_string_lossy().as_ref()) {
                inside_retained = true;
                break;
            }
            current = dir.parent().map(Path::to_path_buf);
        }
        if inside_retained {
            continue;
        }
        retained_exact.insert(key.clone());
        if entry.entry_type == EntryType::Directory && !entry.is_symlink {
            retained_dirs.insert(key.clone());
        }
        retained.push((key, entry));
    }
    retained
}

fn delete_entry(
    entry: &ScanEntry,
    real_root: &Path,
    real_root_id: Option<(u64, u64)>,
    expected_identity: Option<FileIdentity>,
    cancelled: &AtomicBool,
    on_activity: &mut dyn FnMut(u64),
) -> Result<(), PathFailure> {
    let path = Path::new(entry.path.as_str());
    #[cfg(not(target_os = "linux"))]
    let _ = (cancelled, on_activity);

    // Identity pin, not just a path: a renamed-away-and-recreated root
    // resolves to the same spelling but is a different directory. Re-stat
    // right before the delete so that swap fails closed. JS parity.
    #[cfg(any(unix, windows))]
    {
        let root_ok = real_root_id
            .and_then(|expected| {
                fs::metadata(real_root)
                    .ok()
                    .map(|meta| file_identity(real_root, &meta).ok().flatten() == Some(expected))
            })
            .unwrap_or(false);
        if !root_ok {
            return Err(path_failure(
                &entry.path,
                FailureReasonCode::OutsideTarget,
                "containment root was replaced mid-apply".to_owned(),
            ));
        }
    }

    // Shrink the validate-then-delete race: an ancestor swapped for a
    // symlink after revalidation redirects remove_dir_all outside the
    // target. Re-canonicalize the parent right before the delete - the
    // escape window shrinks to the syscall itself. JS parity.
    validate_real_parent(path, real_root)?;
    // Type-flip check: a real dir swapped for a symlink since validation
    // must not be deleted through or unlinked as the wrong kind.
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let now_symlink = meta.file_type().is_symlink();
            let now_type = if now_symlink {
                EntryType::Symlink
            } else if meta.is_dir() {
                EntryType::Directory
            } else {
                EntryType::File
            };
            if now_symlink != entry.is_symlink {
                return Err(path_failure(
                    &entry.path,
                    FailureReasonCode::ChangedSymlinkState,
                    "entry symlink state changed since validation".to_owned(),
                ));
            }
            if now_type != entry.entry_type {
                return Err(path_failure(
                    &entry.path,
                    FailureReasonCode::ChangedEntryType,
                    "entry type changed since validation".to_owned(),
                ));
            }
            let current_identity = file_identity(path, &meta).map_err(|err| {
                path_failure(&entry.path, classify_io_error(&err), err.to_string())
            })?;
            if expected_identity.is_some() && current_identity != expected_identity {
                return Err(path_failure(
                    &entry.path,
                    FailureReasonCode::FilesystemError,
                    "entry was replaced since revalidation".to_owned(),
                ));
            }
            // A mount point inside the root is invisible to canonical paths
            // - they still spell "inside" - but st_dev exposes it. Removing
            // across that boundary would delete a filesystem the scan never
            // covered. JS parity: current.dev !== rootNow.dev.
            #[cfg(any(unix, windows))]
            {
                if let Some((root_dev, _)) = real_root_id {
                    if current_identity.is_none_or(|(device, _)| device != root_dev) {
                        return Err(path_failure(
                            &entry.path,
                            FailureReasonCode::OutsideTarget,
                            "candidate sits on a different filesystem than the target".to_owned(),
                        ));
                    }
                }
            }
        }
        Err(err) => {
            return Err(path_failure(
                &entry.path,
                classify_io_error(&err),
                err.to_string(),
            ));
        }
    }

    #[cfg(target_os = "linux")]
    let result = (|| -> std::io::Result<()> {
        let root_identity = real_root_id
            .ok_or_else(|| std::io::Error::other("missing containment root identity"))?;
        let identity =
            expected_identity.ok_or_else(|| std::io::Error::other("missing candidate identity"))?;
        let parent = path
            .parent()
            .ok_or_else(|| std::io::Error::other("missing candidate parent"))?;
        let parent = fs::canonicalize(parent)?;
        if guardrails::path_has_protected_vcs_segment(&parent.to_string_lossy()) {
            return Err(std::io::Error::other(
                "parent resolves inside protected VCS metadata",
            ));
        }
        let relative = parent.join(
            path.file_name()
                .ok_or_else(|| std::io::Error::other("missing candidate leaf"))?,
        );
        let relative = relative
            .strip_prefix(real_root)
            .map_err(|_| std::io::Error::other("candidate parent outside root"))?;
        sweep_fs::RemovalRoot::open(real_root, root_identity)?.remove_with_progress(
            relative,
            identity,
            !entry.is_symlink && entry.entry_type == EntryType::Directory,
            cancelled,
            on_activity,
        )
    })();
    // Pin the parent before mutating: the directory synced afterwards must be
    // the one the removal changed, never a replacement under the same name.
    #[cfg(all(unix, not(target_os = "linux")))]
    let pinned_parent = match path.parent().map(fs::File::open) {
        Some(Ok(dir)) => dir,
        Some(Err(err)) => {
            return Err(path_failure(
                &entry.path,
                classify_io_error(&err),
                err.to_string(),
            ))
        }
        None => {
            return Err(path_failure(
                &entry.path,
                FailureReasonCode::FilesystemError,
                "missing candidate parent".to_owned(),
            ))
        }
    };
    #[cfg(not(target_os = "linux"))]
    let result = if entry.is_symlink {
        fs::remove_file(path).or_else(|err| {
            // Windows refuses remove_file on dir symlinks/junctions; remove_dir
            // deletes the link itself. Re-verify the leaf is still a reparse
            // point first - a swap to a real dir must not be removed by the
            // fallback. On POSIX remove_file never needs it, so the real
            // error propagates with its true code. JS parity.
            if cfg!(windows) && is_reparse_or_symlink(path) {
                fs::remove_dir(path)
            } else {
                Err(err)
            }
        })
    } else if entry.entry_type == EntryType::File {
        // remove_file only: a file swapped for a populated dir in the
        // check->act gap must fail (ENOTDIR on unix), never recurse into
        // content the scan never saw. JS parity: unlink dispatch.
        fs::remove_file(path)
    } else {
        // remove_dir_all errors on a missing path (no force flag) - a
        // renamed-away entry is an honest failure, never a phantom delete.
        fs::remove_dir_all(path)
    };

    let result = result.and_then(|()| {
        // Post-delete verify: a path that still exists after a successful
        // removal is an anomaly (recreated mid-delete or exotic fs
        // semantics) - report it, don't claim it. JS parity.
        if fs::symlink_metadata(path).is_ok() {
            Err(std::io::Error::other("path still exists after delete"))
        } else {
            Ok(())
        }
    });
    // Linux syncs the pinned parent descriptor inside RemovalRoot. Elsewhere,
    // sync the parent pinned before the removal, after checking its name still
    // resolves to it, so a power loss cannot roll back a removal the journal
    // receipt later certifies. std's sync_all is F_FULLFSYNC on Apple
    // platforms. Windows cannot open a directory handle for flushing through
    // std; NTFS journals its metadata, and that residual is documented.
    #[cfg(all(unix, not(target_os = "linux")))]
    let result = result.and_then(|()| {
        use std::os::unix::fs::MetadataExt;
        let parent = path
            .parent()
            .ok_or_else(|| std::io::Error::other("missing candidate parent"))?;
        let pinned = pinned_parent.metadata()?;
        let named = fs::metadata(parent)?;
        if (pinned.dev(), pinned.ino()) != (named.dev(), named.ino()) {
            return Err(std::io::Error::other(
                "removed, but the parent directory was replaced before it could be synced; its durability is unknown",
            ));
        }
        pinned_parent.sync_all().map_err(|err| {
            std::io::Error::new(
                err.kind(),
                format!("removed, but the parent directory could not be synced ({err}); the removal may not survive a power loss"),
            )
        })
    });

    result.map_err(|err| {
        let message = if entry.entry_type == EntryType::Directory && !entry.is_symlink {
            format!("{err}; directory removal may already have removed some descendants")
        } else {
            err.to_string()
        };
        path_failure(&entry.path, classify_io_error(&err), message)
    })
}

/// Windows dir-symlinks and junctions are reparse points - distinguishable
/// from a real directory via the file attribute bit.
#[cfg(windows)]
fn is_reparse_or_symlink(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    fs::symlink_metadata(path)
        .map(|meta| meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
        .unwrap_or(false)
}

#[cfg(all(not(windows), not(target_os = "linux")))]
fn is_reparse_or_symlink(_path: &Path) -> bool {
    false
}

/// A candidate path must reach the leaf it names: no `.`/`..`/duplicate
/// separators and no trailing separator - `symlink_metadata` on a trailing
/// separator follows a leaf symlink to a directory, disabling the
/// delete-time symlink recheck. JS parity: hasCanonicalPathSpelling.
fn has_canonical_spelling(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let ends_sep = path.ends_with('/') || (cfg!(windows) && path.ends_with('\\'));
    if path.len() > 1 && ends_sep {
        return false;
    }
    lexical_abs(Path::new(path)).as_os_str() == std::ffi::OsStr::new(path)
}

/// Unlink never follows a leaf symlink, but it does resolve its ancestors.
/// Share this check between revalidation and the destructive boundary.
fn validate_real_parent(path: &Path, root: &Path) -> Result<(), PathFailure> {
    let display = path.to_string_lossy();
    let parent = path.parent().ok_or_else(|| {
        path_failure(
            &display,
            FailureReasonCode::OutsideTarget,
            "candidate has no parent".to_owned(),
        )
    })?;
    let real_parent = fs::canonicalize(parent)
        .map_err(|err| path_failure(&display, classify_io_error(&err), err.to_string()))?;
    if !real_parent.starts_with(root) {
        return Err(path_failure(
            &display,
            FailureReasonCode::OutsideTarget,
            "parent resolves outside containment root".to_owned(),
        ));
    }
    if guardrails::path_has_protected_vcs_segment(&real_parent.to_string_lossy()) {
        return Err(path_failure(
            &display,
            FailureReasonCode::ProtectedPath,
            "parent resolves inside protected VCS metadata".to_owned(),
        ));
    }
    Ok(())
}

fn path_failure(path: &str, code: FailureReasonCode, error: String) -> PathFailure {
    PathFailure {
        path: path.to_owned(),
        code: code.as_str().to_owned(),
        error,
    }
}

fn classify_io_error(err: &std::io::Error) -> FailureReasonCode {
    match err.kind() {
        ErrorKind::NotFound => FailureReasonCode::Missing,
        ErrorKind::PermissionDenied => FailureReasonCode::PermissionDenied,
        ErrorKind::WouldBlock | ErrorKind::AddrInUse => FailureReasonCode::Busy,
        // err.kind() is authoritative - a filename literally containing
        // "ENOENT" must not shadow the real failure class. JS parity.
        _ => FailureReasonCode::FilesystemError,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sweep_types::{RiskTier, ScanCandidate, ScanPlanSummary, SelectionPolicy};
    use tempfile::tempdir;

    #[test]
    fn an_empty_selection_still_requires_an_existing_real_target() -> std::io::Result<()> {
        let owned = tempdir()?;
        let target = owned.path().join("missing");
        let plan = ScanPlan::empty(target.to_string_lossy().into_owned(), "test");
        assert!(apply_plan(&plan).is_err());
        Ok(())
    }

    #[test]
    fn a_rejected_duplicate_path_cannot_take_the_valid_candidates_receipt() -> std::io::Result<()> {
        let owned = tempdir()?;
        let artifact = owned.path().join("node_modules");
        fs::create_dir(&artifact)?;
        let mut plan = ScanPlan::empty(owned.path().to_string_lossy().into_owned(), "test");
        let good = candidate(
            &artifact.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        );
        let mut bad = good.clone();
        bad.id = "rejected_duplicate".to_owned();
        plan.selected_candidate_ids = vec![good.id.clone(), bad.id.clone()];
        plan.candidates = vec![good, bad];
        let mut plan = approved_fixture(&plan);
        plan.candidates[1].entry.identity = None;
        let report = apply_plan(&plan).unwrap_or_else(|err| panic!("apply: {err}"));
        let outcomes = report.outcomes.unwrap_or_default();
        assert_eq!(outcomes[0].status, "deleted");
        assert_eq!(outcomes[1].status, "failed");
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 1);
        assert!(!artifact.exists());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn deduplication_keeps_frozen_keys_when_an_alias_changes() -> std::io::Result<()> {
        let owned = tempdir()?;
        let first = owned.path().join("first");
        let second = owned.path().join("second");
        let alias = owned.path().join("alias");
        fs::create_dir(&first)?;
        fs::create_dir(&second)?;
        std::os::unix::fs::symlink(&first, &alias)?;
        let candidate = candidate(
            &alias.join("node_modules").to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        );
        let frozen = dedupe_key(&candidate.entry.path);
        fs::remove_file(&alias)?;
        std::os::unix::fs::symlink(&second, &alias)?;
        assert_ne!(frozen, dedupe_key(&candidate.entry.path));
        let ready = deduplicate_nested_entries(vec![(frozen.clone(), candidate.entry)]);
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].0, frozen);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn proc_task_magic_roots_are_process_relative() {
        for leaf in ["cwd", "root", "fd", "fdinfo"] {
            assert!(path_uses_process_relative_root(&format!(
                "/proc/123/task/456/{leaf}/project"
            )));
            assert!(path_uses_process_relative_root(&format!(
                "/proc//123//task//456//{leaf}/project"
            )));
        }
        assert!(!path_uses_process_relative_root(
            "/proc/123/task/456/status"
        ));
    }

    #[test]
    fn saved_snapshots_refuse_replaced_candidates_and_roots() {
        for replace_root in [false, true] {
            let owned = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
            let root = owned.path().join("project");
            let artifact = root.join("node_modules");
            fs::create_dir_all(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
            let path = camino::Utf8Path::from_path(&root).unwrap_or_else(|| panic!("utf8"));
            let plan = crate::scan_to_plan(path).unwrap_or_else(|e| panic!("scan: {e}"));
            if replace_root {
                fs::rename(&root, owned.path().join("original"))
                    .unwrap_or_else(|e| panic!("rename: {e}"));
            } else {
                fs::rename(&artifact, root.join("original"))
                    .unwrap_or_else(|e| panic!("rename: {e}"));
            }
            fs::create_dir_all(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
            fs::write(artifact.join("keep"), b"replacement")
                .unwrap_or_else(|e| panic!("write: {e}"));
            let applied = super::apply_plan(&plan);
            if replace_root {
                assert!(applied.is_err(), "replaced root was approved");
            } else {
                let report = applied.unwrap_or_else(|e| panic!("apply: {e}"));
                assert_eq!(report.deleted_count, 0);
                assert_eq!(report.failed_count, 1);
                assert!(report.failed_paths[0].error.contains("identity"));
            }
            assert_eq!(
                fs::read(artifact.join("keep")).unwrap_or_else(|e| panic!("read: {e}")),
                b"replacement"
            );
        }
    }

    #[test]
    fn missing_scan_snapshots_cannot_authorize_deletion() {
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let artifact = dir.path().join("node_modules");
        fs::create_dir(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let root = camino::Utf8Path::from_path(dir.path()).unwrap_or_else(|| panic!("utf8"));
        let mut plan = crate::scan_to_plan(root).unwrap_or_else(|e| panic!("scan: {e}"));
        plan.candidates[0].entry.identity = None;
        let report = super::apply_plan(&plan).unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.failed_count, 1);
        plan.target_identity = None;
        assert!(super::apply_plan(&plan).is_err());
        assert!(artifact.exists());
    }

    // Hand-built operation fixtures intentionally capture their approval snapshot
    // before invoking apply. Saved-plan regressions call the real entrypoint
    // directly and never refresh a snapshot after replacement.
    fn approved_fixture(plan: &ScanPlan) -> ScanPlan {
        let mut approved = plan.clone();
        let snapshot = |path: &str| {
            fs::symlink_metadata(path)
                .ok()
                .and_then(|meta| {
                    sweep_fs::file_identity(Path::new(path), &meta)
                        .ok()
                        .flatten()
                })
                .map(sweep_fs::FileIdentity::snapshot)
        };
        approved.target_identity = snapshot(&approved.target_dir);
        for candidate in &mut approved.candidates {
            candidate.entry.identity = snapshot(&candidate.entry.path);
        }
        approved
    }

    #[cfg(unix)]
    #[test]
    fn protect_symlink_candidates_beneath_vcs_aliases() {
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let git = dir.path().join(".git");
        fs::create_dir(&git).unwrap_or_else(|err| panic!("mkdir failed: {err}"));
        let kept = dir.path().join("kept");
        fs::write(&kept, "keep").unwrap_or_else(|err| panic!("write failed: {err}"));
        std::os::unix::fs::symlink(&kept, git.join("node_modules"))
            .unwrap_or_else(|err| panic!("symlink failed: {err}"));
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&git, &alias)
            .unwrap_or_else(|err| panic!("symlink failed: {err}"));
        let path = alias.join("node_modules").to_string_lossy().into_owned();
        let selected = candidate(&path, "node_modules", EntryType::Symlink, true);
        let root =
            fs::canonicalize(dir.path()).unwrap_or_else(|err| panic!("canonicalize failed: {err}"));
        let root_id = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&root).ok().map(|m| (m.dev(), m.ino()))
        };
        let validation = revalidate_candidate(&selected, Some(&root));
        assert!(validation.is_err(), "VCS symlink passed revalidation");
        assert!(
            delete_entry(
                &selected.entry,
                &root,
                root_id,
                None,
                &AtomicBool::new(false),
                &mut |_| {},
            )
            .is_err(),
            "VCS symlink passed delete-time checks"
        );
        assert!(fs::symlink_metadata(git.join("node_modules")).is_ok());
        assert!(kept.exists());
    }

    #[test]
    fn cancellation_preserves_first_operation_and_partitions_nested_selections() {
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let first = dir.path().join("a");
        let nested = first.join("nested");
        let last = dir.path().join("z");
        fs::create_dir_all(&nested).unwrap_or_else(|e| panic!("mkdir: {e}"));
        fs::create_dir_all(&last).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![
            candidate(&first.to_string_lossy(), "a", EntryType::Directory, false),
            candidate(
                &nested.to_string_lossy(),
                "nested",
                EntryType::Directory,
                false,
            ),
            candidate(&last.to_string_lossy(), "z", EntryType::Directory, false),
        ];
        plan.selected_candidate_ids = plan.candidates.iter().map(|c| c.id.clone()).collect();
        let cancel = AtomicBool::new(false);
        let report = apply_plan_controlled(&approved_fixture(&plan), &cancel, &mut |_| {
            cancel.store(true, Ordering::Release)
        })
        .unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.interrupted, Some(true));
        assert!(!first.exists());
        assert!(last.exists());
        let outcomes = report
            .outcomes
            .unwrap_or_else(|| panic!("missing outcomes"));
        assert_eq!(
            outcomes
                .iter()
                .map(|o| o.status.as_str())
                .collect::<Vec<_>>(),
            vec!["deleted", "covered", "unattempted"]
        );
        assert_eq!(outcomes[1].covered_by.as_deref(), Some("cand_a"));
    }

    #[cfg(unix)]
    #[test]
    fn nested_selection_inside_a_failed_recursive_removal_is_failed_not_unattempted() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let parent = dir.path().join("a");
        let nested = parent.join("nested");
        let locked = parent.join("locked");
        fs::create_dir_all(nested.join("inner")).unwrap_or_else(|e| panic!("mkdir: {e}"));
        fs::create_dir_all(&locked).unwrap_or_else(|e| panic!("mkdir: {e}"));
        fs::write(locked.join("pinned"), b"x").unwrap_or_else(|e| panic!("write: {e}"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o500))
            .unwrap_or_else(|e| panic!("chmod: {e}"));
        if fs::remove_file(locked.join("pinned")).is_ok() {
            // Running with CAP_DAC_OVERRIDE (root): no failure to provoke.
            return;
        }
        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![
            candidate(&parent.to_string_lossy(), "a", EntryType::Directory, false),
            candidate(
                &nested.to_string_lossy(),
                "nested",
                EntryType::Directory,
                false,
            ),
        ];
        plan.selected_candidate_ids = plan.candidates.iter().map(|c| c.id.clone()).collect();
        let report = apply_plan_controlled(
            &approved_fixture(&plan),
            &AtomicBool::new(false),
            &mut |_| {},
        )
        .unwrap_or_else(|e| panic!("apply: {e}"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700))
            .unwrap_or_else(|e| panic!("chmod: {e}"));
        let outcomes = report
            .outcomes
            .unwrap_or_else(|| panic!("missing outcomes"));
        assert_eq!(outcomes[0].status, "failed");
        // The nested selection may already be gone; it was inside the failed
        // operation and must never read as unattempted or removed.
        assert_eq!(outcomes[1].status, "failed");
        assert_eq!(outcomes[1].covered_by.as_deref(), Some("cand_a"));
        assert_eq!(report.failed_count, 1);
    }

    #[test]
    fn cancellation_during_begin_preserves_the_candidate() {
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let artifact = dir.path().join("node_modules");
        fs::create_dir(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &artifact.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];
        let cancel = AtomicBool::new(false);
        let report = apply_plan_controlled_with_limit(
            &approved_fixture(&plan),
            &cancel,
            &mut |_| cancel.store(true, Ordering::Release),
            &mut |_| panic!("cancelled candidate was deleted"),
            None,
        )
        .unwrap_or_else(|e| panic!("apply: {e}"));
        assert!(artifact.exists());
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.interrupted, Some(true));
        assert_eq!(report.outcomes.unwrap_or_default()[0].status, "unattempted");
    }

    #[cfg(unix)]
    #[test]
    fn same_type_replacement_during_begin_is_preserved() {
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let artifact = dir.path().join("node_modules");
        let moved = dir.path().join("original");
        fs::create_dir(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &artifact.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];
        let report = apply_plan_controlled_with_limit(
            &approved_fixture(&plan),
            &AtomicBool::new(false),
            &mut |_| {
                fs::rename(&artifact, &moved).unwrap_or_else(|e| panic!("rename: {e}"));
                fs::create_dir(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
                fs::write(artifact.join("keep"), b"replacement")
                    .unwrap_or_else(|e| panic!("write: {e}"));
            },
            &mut |_| {},
            None,
        )
        .unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.failed_count, 1);
        assert!(artifact.join("keep").exists());
        assert!(moved.exists());
    }

    #[cfg(unix)]
    #[test]
    fn recursive_delete_unlinks_interior_symlinks_without_touching_their_targets() {
        let owned = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let root = owned.path().join("project");
        let artifact = root.join("node_modules");
        let external = owned.path().join("external");
        fs::create_dir_all(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        fs::create_dir(&external).unwrap_or_else(|e| panic!("mkdir: {e}"));
        fs::write(external.join("keep"), b"keep").unwrap_or_else(|e| panic!("write: {e}"));
        std::os::unix::fs::symlink(&external, artifact.join("linked-dir"))
            .unwrap_or_else(|e| panic!("symlink: {e}"));
        std::os::unix::fs::symlink(external.join("keep"), artifact.join("linked-file"))
            .unwrap_or_else(|e| panic!("symlink: {e}"));
        let mut plan = ScanPlan::empty(root.to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &artifact.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];
        let report = apply_plan(&approved_fixture(&plan)).unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 0);
        assert!(!artifact.exists());
        assert_eq!(
            fs::read(external.join("keep")).ok().as_deref(),
            Some(b"keep".as_slice())
        );
    }

    #[test]
    fn recursive_delete_preserves_external_hardlink_contents() {
        let owned = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let root = owned.path().join("project");
        let artifact = root.join("node_modules");
        let external = owned.path().join("keep");
        fs::create_dir_all(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        fs::write(&external, b"keep").unwrap_or_else(|e| panic!("write: {e}"));
        fs::hard_link(&external, artifact.join("linked"))
            .unwrap_or_else(|e| panic!("hardlink: {e}"));
        let mut plan = ScanPlan::empty(root.to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &artifact.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];
        let report = apply_plan(&approved_fixture(&plan)).unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 0);
        assert_eq!(
            fs::read(&external).ok().as_deref(),
            Some(b"keep".as_slice())
        );
        assert!(!artifact.exists());
    }

    #[cfg(unix)]
    #[test]
    fn covered_outcomes_keep_the_pre_delete_alias_identity() {
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let artifact = dir.path().join("node_modules");
        let child = artifact.join("child");
        let alias = dir.path().join("alias");
        fs::create_dir_all(&child).unwrap_or_else(|e| panic!("mkdir: {e}"));
        std::os::unix::fs::symlink(&artifact, &alias).unwrap_or_else(|e| panic!("symlink: {e}"));
        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![
            candidate(
                &artifact.to_string_lossy(),
                "node_modules",
                EntryType::Directory,
                false,
            ),
            candidate(
                &alias.join("child").to_string_lossy(),
                "child",
                EntryType::Directory,
                false,
            ),
        ];
        plan.selected_candidate_ids = plan.candidates.iter().map(|c| c.id.clone()).collect();
        let report = apply_plan(&approved_fixture(&plan)).unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 0);
        assert!(!artifact.exists());
        let outcomes = report.outcomes.unwrap_or_default();
        assert_eq!(outcomes[0].status, "deleted");
        assert_eq!(outcomes[1].status, "covered");
        assert_eq!(outcomes[1].covered_by.as_deref(), Some("cand_node_modules"));
    }

    #[test]
    fn forged_trailing_separator_path_fails_instead_of_following_a_leaf_symlink() {
        // lstat-style metadata on "x/" follows a leaf symlink to a dir, so the
        // symlink recheck would never see the link. The spelling itself is
        // rejected before any leaf syscall - JS parity: hasCanonicalPathSpelling.
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let artifact = dir.path().join("node_modules");
        fs::create_dir_all(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let mut spelled = artifact.to_string_lossy().into_owned();
        spelled.push('/');

        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &spelled,
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];

        let report = apply_plan(&approved_fixture(&plan)).unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.failed_count, 1);
        assert_eq!(report.failed_paths[0].code, "filesystem_error");
        assert!(artifact.exists(), "forged spelling deleted the dir");
    }

    #[test]
    fn a_vanished_target_root_fails_every_entry_closed() {
        // A root that cannot even be inspected is not a report of per-entry
        // failures - the whole plan is untrusted, so apply_plan refuses up
        // front and nothing is touched.
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let ghost = dir.path().join("gone");
        let candidate_path = ghost.join("node_modules");
        fs::create_dir_all(&candidate_path).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let mut plan = ScanPlan::empty(ghost.to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &candidate_path.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];
        fs::remove_dir_all(&ghost).unwrap_or_else(|e| panic!("rmdir: {e}"));

        let err = match apply_plan(&approved_fixture(&plan)) {
            Err(err) => err,
            Ok(_) => panic!("vanished target must refuse the plan"),
        };
        assert!(err.to_string().contains("cannot be inspected"), "{err}");
        assert!(!ghost.exists());
    }

    #[test]
    fn cancelled_before_any_entry_never_fires_apply_begin() {
        // apply_begin paints "deleting X" - it must only fire for an entry
        // that will actually be attempted, not for entries already cancelled.
        let dir = tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let artifact = dir.path().join("node_modules");
        fs::create_dir_all(&artifact).unwrap_or_else(|e| panic!("mkdir: {e}"));
        let mut plan = ScanPlan::empty(dir.path().to_string_lossy().into_owned(), "test");
        plan.candidates = vec![candidate(
            &artifact.to_string_lossy(),
            "node_modules",
            EntryType::Directory,
            false,
        )];
        plan.selected_candidate_ids = vec!["cand_node_modules".to_owned()];

        let cancel = AtomicBool::new(true);
        let mut begins = 0u32;
        let report = apply_plan_controlled(&approved_fixture(&plan), &cancel, &mut |_| begins += 1)
            .unwrap_or_else(|e| panic!("apply: {e}"));
        assert_eq!(begins, 0, "apply_begin fired for a cancelled entry");
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.interrupted, Some(true));
        assert!(artifact.exists());
    }

    fn candidate(path: &str, name: &str, entry_type: EntryType, is_symlink: bool) -> ScanCandidate {
        ScanCandidate {
            entry: ScanEntry {
                identity: None,
                path: path.to_owned(),
                name: name.to_owned(),
                estimated_bytes: 0,
                unique_bytes: None,
                bytes_known: None,
                modified_ms: None,
                is_symlink,
                entry_type,
            },
            id: format!("cand_{name}"),
            kind: name.to_owned(),
            risk_tier: RiskTier::Safe,
            reasons: vec!["default-pattern".to_owned()],
            selected_by_default: true,
            project_active_ms: None,
            project_root: None,
            worktree_of: None,
            worktree_state: None,
        }
    }

    #[test]
    fn apply_plan_deletes_selected_directory() {
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy();
        let artifact = dir.path().join("node_modules");
        fs::create_dir_all(&artifact).unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let artifact_path = artifact.to_string_lossy().into_owned();
        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.to_string(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![candidate(
                &artifact_path,
                "node_modules",
                EntryType::Directory,
                false,
            )],
            summary: ScanPlanSummary {
                candidate_count: 1,
                estimated_total_bytes: 0,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 1,
                skipped_dirs: 0,
                exact: false,
                selected_count: 1,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_node_modules".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 0);
        assert!(!artifact.exists());
    }

    #[test]
    fn apply_plan_rejects_outside_target_candidates() {
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy();
        let artifact = dir.path().join("node_modules");
        fs::create_dir_all(&artifact).unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let artifact_path = artifact.to_string_lossy().into_owned();
        let outside_path = "/tmp/outside-node_modules".to_owned();
        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.to_string(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![
                candidate(&artifact_path, "node_modules", EntryType::Directory, false),
                ScanCandidate {
                    entry: ScanEntry {
                        identity: None,
                        path: outside_path.clone(),
                        name: "node_modules".to_owned(),
                        estimated_bytes: 0,
                        unique_bytes: None,
                        bytes_known: None,
                        modified_ms: None,
                        is_symlink: false,
                        entry_type: EntryType::Directory,
                    },
                    id: "cand_outside".to_owned(),
                    kind: "node_modules".to_owned(),
                    risk_tier: RiskTier::Safe,
                    reasons: vec!["default-pattern".to_owned()],
                    selected_by_default: true,
                    project_active_ms: None,
                    project_root: None,
                    worktree_of: None,
                    worktree_state: None,
                },
            ],
            summary: ScanPlanSummary {
                candidate_count: 2,
                estimated_total_bytes: 0,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 1,
                skipped_dirs: 0,
                exact: false,
                selected_count: 2,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_node_modules".to_owned(), "cand_outside".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 1);
        assert_eq!(
            report.failed_paths[0].code,
            FailureReasonCode::OutsideTarget.as_str()
        );
        assert_eq!(report.failed_paths[0].path, outside_path);
        assert!(!artifact.exists());
    }

    #[test]
    #[cfg(unix)]
    fn apply_plan_rejects_candidate_behind_symlinked_ancestor() {
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let outside = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy();

        let sub = dir.path().join("sub");
        fs::create_dir_all(sub.join("node_modules"))
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        // The candidate passes a lexical root check, but "sub" now resolves
        // outside the target - removal must not recurse through the link.
        fs::remove_dir_all(&sub).unwrap_or_else(|err| panic!("rmdir failed: {err}"));
        std::os::unix::fs::symlink(outside.path(), &sub)
            .unwrap_or_else(|err| panic!("symlink failed: {err}"));
        let victim = outside.path().join("node_modules");
        fs::create_dir_all(&victim).unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let candidate_path = sub.join("node_modules").to_string_lossy().into_owned();
        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.to_string(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![candidate(
                &candidate_path,
                "node_modules",
                EntryType::Directory,
                false,
            )],
            summary: ScanPlanSummary {
                candidate_count: 1,
                estimated_total_bytes: 0,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 1,
                skipped_dirs: 0,
                exact: false,
                selected_count: 1,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_node_modules".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.failed_count, 1);
        assert_eq!(
            report.failed_paths[0].code,
            FailureReasonCode::OutsideTarget.as_str()
        );
        assert!(victim.exists());
    }

    #[test]
    fn apply_plan_refuses_protected_project_names() {
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let env = dir.path().join(".env");
        let src = dir.path().join("src");
        fs::write(&env, "present\n").unwrap_or_else(|err| panic!("write failed: {err}"));
        fs::create_dir(&src).unwrap_or_else(|err| panic!("mkdir failed: {err}"));
        fs::write(src.join("main.rs"), "fn main() {}\n")
            .unwrap_or_else(|err| panic!("write failed: {err}"));

        for (path, name) in [(env, ".env"), (src, "src")] {
            let spelling = path.to_string_lossy().into_owned();
            let plan = ScanPlan {
                target_identity: None,
                protocol_version: PROTOCOL_VERSION.to_owned(),
                target_dir: dir.path().to_string_lossy().into_owned(),
                selection_policy: SelectionPolicy::default(),
                candidates: vec![candidate(
                    &spelling,
                    "node_modules",
                    EntryType::Directory,
                    false,
                )],
                summary: ScanPlanSummary {
                    candidate_count: 1,
                    estimated_total_bytes: 0,
                    unique_total_bytes: None,
                    unique_bytes_partial: None,
                    scanned_dirs: 1,
                    skipped_dirs: 0,
                    exact: false,
                    selected_count: 1,
                    risk_counts: Default::default(),
                },
                selected_candidate_ids: vec!["cand_node_modules".to_owned()],
                created_at: "1970-01-01T00:00:00.000Z".to_owned(),
            };
            let report = apply_plan(&approved_fixture(&plan))
                .unwrap_or_else(|err| panic!("apply failed: {err}"));
            assert_eq!(report.deleted_count, 0, "{name} was deleted");
            assert_eq!(
                report.failed_paths[0].code,
                FailureReasonCode::ProtectedPath.as_str(),
                "{name}"
            );
            assert!(path.exists(), "{name} is gone");
        }
    }

    #[test]
    fn apply_plan_refuses_target_root_as_candidate() {
        // A forged plan can name the target root itself as a candidate - the
        // scanner never emits it, but apply must not remove_dir_all the whole
        // project (including its .git).
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy().into_owned();
        fs::create_dir_all(dir.path().join(".git"))
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let root_for_candidate = root.clone();
        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.clone(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![candidate(
                &root_for_candidate,
                "project",
                EntryType::Directory,
                false,
            )],
            summary: ScanPlanSummary {
                candidate_count: 1,
                estimated_total_bytes: 0,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 1,
                skipped_dirs: 0,
                exact: false,
                selected_count: 1,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_project".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 0);
        assert_eq!(report.failed_count, 1);
        assert_eq!(
            report.failed_paths[0].code,
            FailureReasonCode::ProtectedPath.as_str()
        );
        assert!(dir.path().join(".git").exists());
    }

    #[test]
    fn apply_plan_refuses_root_spelled_with_dot_segments() {
        // "target/." and "target/sub/.." resolve to the target root - the
        // canonical-equality check must catch spellings past the lexical one.
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy().into_owned();
        fs::create_dir_all(dir.path().join(".git"))
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));
        fs::create_dir_all(dir.path().join("sub"))
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        for spelling in [format!("{root}/."), format!("{root}/sub/..")] {
            let plan = ScanPlan {
                target_identity: None,
                protocol_version: PROTOCOL_VERSION.to_owned(),
                target_dir: root.clone(),
                selection_policy: SelectionPolicy::default(),
                candidates: vec![candidate(&spelling, "project", EntryType::Directory, false)],
                summary: ScanPlanSummary {
                    candidate_count: 1,
                    estimated_total_bytes: 0,
                    unique_total_bytes: None,
                    unique_bytes_partial: None,
                    scanned_dirs: 1,
                    skipped_dirs: 0,
                    exact: false,
                    selected_count: 1,
                    risk_counts: Default::default(),
                },
                selected_candidate_ids: vec!["cand_project".to_owned()],
                created_at: "1970-01-01T00:00:00.000Z".to_owned(),
            };

            let report = apply_plan(&approved_fixture(&plan))
                .unwrap_or_else(|err| panic!("apply failed: {err}"));
            assert_eq!(report.deleted_count, 0, "spelling {spelling} deleted root");
            assert_eq!(
                report.failed_paths[0].code,
                FailureReasonCode::ProtectedPath.as_str()
            );
        }
        assert!(dir.path().join(".git").exists());
    }

    #[test]
    fn apply_plan_refuses_vcs_metadata_candidates() {
        // riskTier is plan-controlled JSON - a forged "safe" tier must not
        // bypass the VCS protection applied at scan time.
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy();
        let git_dir = dir.path().join(".git");
        fs::create_dir_all(git_dir.join("objects"))
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let git_path = git_dir.to_string_lossy().into_owned();
        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.to_string(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![ScanCandidate {
                entry: ScanEntry {
                    identity: None,
                    path: git_path,
                    name: ".git".to_owned(),
                    estimated_bytes: 0,
                    unique_bytes: None,
                    bytes_known: None,
                    modified_ms: None,
                    is_symlink: false,
                    entry_type: EntryType::Directory,
                },
                id: "cand_git".to_owned(),
                kind: "node_modules".to_owned(),
                risk_tier: RiskTier::Safe,
                reasons: vec!["default-pattern".to_owned()],
                selected_by_default: true,
                project_active_ms: None,
                project_root: None,
                worktree_of: None,
                worktree_state: None,
            }],
            summary: ScanPlanSummary {
                candidate_count: 1,
                estimated_total_bytes: 0,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 1,
                skipped_dirs: 0,
                exact: false,
                selected_count: 1,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_git".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 0);
        assert_eq!(
            report.failed_paths[0].code,
            FailureReasonCode::ProtectedPath.as_str()
        );
        assert!(git_dir.exists());
    }

    #[test]
    fn apply_plan_deduplicates_exact_path_duplicates() {
        // The same path listed under two ids must delete once - the second
        // removal would ENOENT into a phantom "missing" failure.
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy();
        let artifact = dir.path().join("node_modules");
        fs::create_dir_all(&artifact).unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let artifact_path = artifact.to_string_lossy().into_owned();
        let mut dupe = candidate(&artifact_path, "node_modules", EntryType::Directory, false);
        dupe.id = "cand_dupe".to_owned();
        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.to_string(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![
                candidate(&artifact_path, "node_modules", EntryType::Directory, false),
                dupe,
            ],
            summary: ScanPlanSummary {
                candidate_count: 2,
                estimated_total_bytes: 0,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 1,
                skipped_dirs: 0,
                exact: false,
                selected_count: 2,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_node_modules".to_owned(), "cand_dupe".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 0);
        assert!(!artifact.exists());
    }

    #[test]
    fn apply_plan_deduplicates_nested_directory_candidates() {
        let dir = tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let root = dir.path().to_string_lossy();
        let parent = dir.path().join("dist");
        let child = parent.join("nested");
        fs::create_dir_all(&child).unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let parent_path = parent.to_string_lossy().into_owned();
        let child_path = child.to_string_lossy().into_owned();
        let mut parent_candidate = candidate(&parent_path, "dist", EntryType::Directory, false);
        parent_candidate.entry.estimated_bytes = 100;
        let mut child_candidate = candidate(&child_path, "nested", EntryType::Directory, false);
        child_candidate.id = "cand_nested".to_owned();
        child_candidate.entry.estimated_bytes = 40;

        let plan = ScanPlan {
            target_identity: None,
            protocol_version: PROTOCOL_VERSION.to_owned(),
            target_dir: root.to_string(),
            selection_policy: SelectionPolicy::default(),
            candidates: vec![parent_candidate, child_candidate],
            summary: ScanPlanSummary {
                candidate_count: 2,
                estimated_total_bytes: 140,
                unique_total_bytes: None,
                unique_bytes_partial: None,
                scanned_dirs: 2,
                skipped_dirs: 0,
                exact: false,
                selected_count: 2,
                risk_counts: Default::default(),
            },
            selected_candidate_ids: vec!["cand_dist".to_owned(), "cand_nested".to_owned()],
            created_at: "1970-01-01T00:00:00.000Z".to_owned(),
        };

        let report = apply_plan(&approved_fixture(&plan))
            .unwrap_or_else(|err| panic!("apply failed: {err}"));
        assert_eq!(report.deleted_count, 1);
        assert_eq!(report.failed_count, 0);
        assert_eq!(report.total_bytes_freed, 100);
        assert!(!parent.exists());
    }
}
