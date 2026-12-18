//! Sweep engine library for scan and apply flows.

mod apply;
mod classify;
pub mod discovery;
pub mod git_index;
mod guardrails;
pub mod project_activity;

use camino::Utf8Path;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{mpsc, Mutex};
use sweep_errors::EngineError;
use sweep_fs::{
    walk_matched_entries_with_budget, ResourceBudget, WalkConfig, WalkEntry, WalkHooks,
};
use sweep_types::{
    ApplyReport, EntryType, RiskTier, ScanCandidate, ScanPlan, ScanPlanSummary, SelectionMode,
    SelectionPolicy, SweepConfig, PROTOCOL_VERSION,
};

/// Options controlling scan behavior (exact sizing, progressive hooks, tracked checks).
#[derive(Default)]
pub struct ScanOptions<'a> {
    pub exact: bool,
    pub hooks: ScanHooks<'a>,
    pub limits: sweep_types::ScanLimits,
    /// When true, classify non-blocked candidates for git-tracked files and nested `.git`
    /// repositories in-process, reusing `.git` observations from directory sizing.
    pub git_tracked: bool,
    /// When true, compute per-project human-activity timestamps and project roots
    /// in-process in parallel across unique project roots (mirrors JS `ProjectActivityIndex`).
    pub project_activity: bool,
}

/// `(scanned_dirs, found, skipped_dirs, current_dir)` - aligned with the
/// JS `onProgress({ scannedDirs, found, skippedDirs, currentDir })`
/// payload; `current_dir` is the path being walked.
pub type OnProgress<'a> = dyn Fn(u32, u32, u32, &Utf8Path) + Sync + 'a;

/// Progressive scan callbacks aligned with the JS scanner hooks.
///
/// Callbacks are `Fn + Sync` so the rayon walk can emit matches from worker threads.
#[derive(Default)]
pub struct ScanHooks<'a> {
    pub on_entry: Option<&'a (dyn Fn(ScanCandidate) + Sync)>,
    pub on_entry_sized: Option<&'a (dyn Fn(ScanCandidate) + Sync)>,
    pub on_progress: Option<&'a OnProgress<'a>>,
}

/// Scan `target_dir` with default patterns and produce a protocol-aligned [`ScanPlan`].
pub fn scan_to_plan(target_dir: &Utf8Path) -> Result<ScanPlan, EngineError> {
    scan_to_plan_with_config(
        target_dir,
        &WalkConfig::default(),
        &SelectionPolicy::default(),
        ScanOptions::default(),
    )
}

/// Scan with explicit walk and selection configuration.
pub fn scan_to_plan_with_config(
    target_dir: &Utf8Path,
    walk_config: &WalkConfig,
    selection_policy: &SelectionPolicy,
    options: ScanOptions<'_>,
) -> Result<ScanPlan, EngineError> {
    if target_dir.as_str().is_empty() {
        return Err(EngineError::InvalidPlan {
            message: "target directory must not be empty".to_owned(),
        });
    }
    // JS parity: loadConfig rejects depth < -1. The walk would otherwise
    // answer invalid input with a successful empty plan - the "nothing to
    // clean" direction is the dangerous one.
    if walk_config.depth < -1 {
        return Err(EngineError::InvalidPlan {
            message: format!(
                "depth must be -1 or a non-negative integer (got {})",
                walk_config.depth
            ),
        });
    }

    guardrails::assert_safe_cwd(target_dir.as_str())?;

    let meta = std::fs::symlink_metadata(target_dir).map_err(|err| EngineError::InvalidPlan {
        message: format!("cannot read scan root {target_dir}: {err}"),
    })?;
    if !meta.is_dir() || meta.is_symlink() {
        return Err(EngineError::InvalidPlan {
            message: format!("scan root is not a real directory: {target_dir}"),
        });
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(EngineError::InvalidPlan {
                message: format!("scan root is a reparse point: {target_dir}"),
            });
        }
    }
    // Failure at the root is different from skipped subdirectories. Do not
    // turn an unreadable root into a successful empty cleanup plan.
    std::fs::read_dir(target_dir).map_err(|err| EngineError::InvalidPlan {
        message: format!("cannot read scan root {target_dir}: {err}"),
    })?;

    let target_identity = sweep_fs::file_identity(target_dir.as_std_path(), &meta)
        .ok()
        .flatten()
        .map(sweep_fs::FileIdentity::snapshot);
    let budget = ResourceBudget::new(options.limits);
    let hardlinks = sweep_fs::HardlinkTracker::new(budget.sizing_caps().0);
    let on_entry = options.hooks.on_entry;
    let on_progress = options.hooks.on_progress;
    let on_entry_sized = options.hooks.on_entry_sized;
    let found = std::sync::atomic::AtomicU32::new(0);

    // Sizer workers consume discoveries over this channel while the walk is
    // still running, so `on_entry_sized` fires as each in-process size job
    // resolves instead of every candidate popping in one burst after
    // traversal - the JS scanner's ProgressiveSizer shape, on real threads.
    let progressive = on_entry_sized.is_some();
    // Bounded for backpressure: the walk stalls if it outruns the sizers by a
    // few chunks instead of queueing every candidate in memory.
    let (entry_tx, entry_rx) = mpsc::sync_channel::<WalkEntry>(SIZER_QUEUE_BOUND);
    let shared = SizerShared {
        results: Mutex::new(HashMap::new()),
        emit_sized: on_entry_sized,
    };
    let walk = std::thread::scope(|scope| {
        // A single dispatcher feeds the shared CPU-aware sizing pool.
        // Both candidate jobs and nested directory jobs use that pool; no
        // size job parks a Rayon worker waiting for discovery or queue space.
        let sizer = if progressive {
            let shared_ref = &shared;
            let exact = options.exact;
            let budget = &budget;
            let hardlinks_ref = &hardlinks;
            Some(scope.spawn(move || {
                sweep_fs::size_entries_progressively_with_tracker(
                    entry_rx,
                    exact,
                    &|entry, size| record_sized(shared_ref, entry, size),
                    budget,
                    Some(hardlinks_ref),
                )
            }))
        } else {
            None
        };
        // Scoped so the closures - and their borrow of `entry_tx` - drop before
        // the sender does below.
        let walk = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let on_match = |entry: &WalkEntry| {
                let candidate = to_candidate(
                    entry,
                    sweep_fs::SubtreeSize {
                        bytes: 0,
                        unique_bytes: 0,
                        complete: false,
                    },
                    false,
                );
                // The filesystem walker charged the path/object. Account for
                // protocol strings before publishing or enqueueing any sizing.
                let enrichment = if candidate.entry.is_symlink {
                    "symlink-alias".len()
                } else {
                    0
                } + if candidate.entry.name == "node_modules"
                    && candidate.entry.entry_type == EntryType::Directory
                {
                    "workspace-stub".len()
                } else {
                    0
                };
                if !budget.candidate_metadata(candidate_field_chars(&candidate) + enrichment) {
                    return;
                }
                found.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if let Some(cb) = on_entry {
                    cb(candidate);
                }
                // The found line is fully buffered before the entry reaches a
                // sizer - an update can never overtake its own discovery event.
                if progressive {
                    let _ = entry_tx.send(entry.clone());
                }
            };
            let on_dir = |dirs: u32, skipped_dirs: u32, dir: &Utf8Path| {
                if let Some(cb) = on_progress {
                    cb(
                        dirs,
                        found.load(std::sync::atomic::Ordering::Relaxed),
                        skipped_dirs,
                        dir,
                    );
                }
            };
            let hooks = WalkHooks {
                on_match: Some(&on_match),
                on_dir: Some(&on_dir),
            };
            walk_matched_entries_with_budget(target_dir, walk_config, Some(&hooks), &budget)
        }));
        // Dropping the sender closes the channel so the sizers drain and exit.
        drop(entry_tx);
        if let Some(handle) = sizer {
            if let Err(payload) = handle.join() {
                std::panic::resume_unwind(payload);
            }
        }
        match walk {
            Ok(walk) => walk,
            Err(payload) => std::panic::resume_unwind(payload),
        }
    });
    if let Some(message) = budget.error() {
        return Err(EngineError::ResourceLimit { message });
    }
    let mut entries = walk.entries;
    let scanned_dirs = walk.scanned_dirs;
    let skipped_dirs = walk.skipped_dirs;

    if progressive {
        apply_progressive_sizes(&mut entries, &shared)?;
    } else {
        sweep_fs::apply_size_estimates_with_tracker(
            &mut entries,
            options.exact,
            &budget,
            Some(&hardlinks),
        );
    }

    if let Some(message) = budget.error() {
        return Err(EngineError::ResourceLimit { message });
    }
    let nested_hints: HashMap<std::path::PathBuf, git_index::NestedGitStatus> = entries
        .iter()
        .filter_map(|entry| {
            let status = match (entry.entry_type, entry.nested_git) {
                (sweep_fs::WalkEntryType::Directory, Some(true)) => {
                    git_index::NestedGitStatus::Found
                }
                (sweep_fs::WalkEntryType::Directory, Some(false)) => {
                    git_index::NestedGitStatus::NotFound
                }
                _ => return None,
            };
            Some((std::path::PathBuf::from(entry.path.as_str()), status))
        })
        .collect();
    let mut candidates: Vec<ScanCandidate> = entries
        .into_iter()
        .map(|entry| {
            to_candidate(
                &entry,
                sweep_fs::SubtreeSize {
                    bytes: entry.estimated_bytes,
                    unique_bytes: entry.unique_bytes,
                    complete: entry.bytes_known,
                },
                true,
            )
        })
        .collect();
    match (options.git_tracked, options.project_activity) {
        (true, true) => {
            let paths: Vec<std::path::PathBuf> = candidates
                .iter()
                .map(|c| std::path::PathBuf::from(&c.entry.path))
                .collect();
            let options_pa = project_activity::ProjectActivityOptions::default();
            let activities = std::thread::scope(|scope| {
                let activity_handle = scope.spawn(|| {
                    project_activity::compute_project_activities_with_max_workers(
                        &paths,
                        &options_pa,
                        8,
                    )
                });
                apply_git_tracked_blocking(&mut candidates, &nested_hints);
                match activity_handle.join() {
                    Ok(results) => results,
                    Err(payload) => std::panic::resume_unwind(payload),
                }
            });
            project_activity::stamp_project_activities(&mut candidates, activities);
        }
        (true, false) => apply_git_tracked_blocking(&mut candidates, &nested_hints),
        (false, true) => project_activity::apply_project_activity(&mut candidates),
        (false, false) => {}
    }

    let has_partial_candidate = candidates
        .iter()
        .any(|c| c.entry.bytes_known == Some(false));
    let unique_bytes_partial =
        hardlinks.is_capped() || (has_partial_candidate && hardlinks.has_multi_link());

    build_plan(
        target_dir.as_str(),
        target_identity,
        candidates,
        scanned_dirs,
        skipped_dirs,
        selection_policy,
        options.exact,
        Some(hardlinks.unique_total_bytes()),
        unique_bytes_partial.then_some(true),
    )
}

/// `(entry, bytes)` -> emit a sized candidate event.
type OnSized<'a> = dyn Fn(ScanCandidate) + Sync + 'a;

/// Shared state between the sizer dispatcher and its scoped worker threads.
struct SizerShared<'a> {
    /// path -> resolved size + nested-`.git` hint; authoritative for the final plan's sizes.
    results: Mutex<HashMap<String, (sweep_fs::SubtreeSize, Option<bool>)>>,
    emit_sized: Option<&'a OnSized<'a>>,
}

/// Discoveries wait in a bounded channel before the dispatcher admits at
/// most 32 candidate jobs onto the shared sizing pool.
const SIZER_QUEUE_BOUND: usize = 256;

fn record_sized(shared: &SizerShared, entry: &WalkEntry, size: sweep_fs::SubtreeSize) {
    shared
        .results
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(entry.path.as_str().to_owned(), (size, entry.nested_git));
    if let Some(emit) = shared.emit_sized {
        emit(to_candidate(entry, size, true));
    }
}

/// Consume sizing results as entries are finalized, releasing duplicate paths.
fn apply_progressive_sizes(
    entries: &mut [WalkEntry],
    shared: &SizerShared,
) -> Result<(), EngineError> {
    let mut results = shared.results.lock().unwrap_or_else(|p| p.into_inner());
    for entry in entries {
        let (size, nested_git) =
            results
                .remove(entry.path.as_str())
                .ok_or_else(|| EngineError::InvalidPlan {
                    message: format!("sizer did not report {}", entry.path),
                })?;
        entry.estimated_bytes = size.bytes;
        entry.unique_bytes = size.unique_bytes;
        entry.bytes_known = size.complete;
        entry.nested_git = nested_git;
    }
    Ok(())
}

fn push_unique_reason(reasons: &mut Vec<String>, reason: &str) {
    if !reasons.iter().any(|existing| existing == reason) {
        reasons.push(reason.to_owned());
    }
}

/// Apply git-tracked, unknown-status, and nested-repository protections onto
/// non-blocked candidates (mirrors JS `blockGitTracked`), reusing `.git`
/// observations from sizing when complete.
fn apply_git_tracked_blocking(
    candidates: &mut [ScanCandidate],
    nested_hints: &HashMap<std::path::PathBuf, git_index::NestedGitStatus>,
) {
    let checkable: Vec<std::path::PathBuf> = candidates
        .iter()
        .filter(|candidate| candidate.risk_tier != RiskTier::Blocked)
        .map(|candidate| std::path::PathBuf::from(&candidate.entry.path))
        .collect();
    if checkable.is_empty() {
        return;
    }
    let result = git_index::tracked_paths_with_hints(&checkable, nested_hints);
    if result.tracked.is_empty() && result.unknown.is_empty() && result.contains_git_repo.is_empty()
    {
        return;
    }
    for candidate in candidates.iter_mut() {
        if candidate.risk_tier == RiskTier::Blocked {
            continue;
        }
        let path = std::path::Path::new(&candidate.entry.path);
        let is_tracked = result.tracked.contains(path);
        let is_unknown = result.unknown.contains(path);
        let has_nested_repo = result.contains_git_repo.contains(path);
        if !is_tracked && !is_unknown && !has_nested_repo {
            continue;
        }
        if is_tracked {
            push_unique_reason(&mut candidate.reasons, "git-tracked");
            candidate.risk_tier = RiskTier::Blocked;
        } else if is_unknown {
            push_unique_reason(&mut candidate.reasons, "tracked-status-unknown");
            candidate.risk_tier = RiskTier::Dangerous;
        }
        if has_nested_repo {
            push_unique_reason(&mut candidate.reasons, "contains-git-repository");
            if candidate.risk_tier != RiskTier::Blocked {
                candidate.risk_tier = RiskTier::Dangerous;
            }
        }
        candidate.selected_by_default = false;
    }
}

/// Scan with protocol [`SweepConfig`] and selection policy from the JS bridge.
pub fn scan_to_plan_with_sweep_config(
    target_dir: &Utf8Path,
    config: &SweepConfig,
    selection_policy: &SelectionPolicy,
    options: ScanOptions<'_>,
) -> Result<ScanPlan, EngineError> {
    guardrails::assert_safe_config_patterns(config)?;
    scan_to_plan_with_config(
        target_dir,
        &WalkConfig::from(config),
        selection_policy,
        options,
    )
}

/// Apply a previously produced [`ScanPlan`] and return an [`ApplyReport`].
pub fn apply_plan(plan: &ScanPlan) -> Result<ApplyReport, EngineError> {
    apply::apply_plan(plan)
}

pub use apply::{
    apply_plan_controlled, apply_plan_controlled_with_activity, apply_plan_controlled_with_limit,
    apply_plan_controlled_with_progress,
};

#[allow(clippy::too_many_arguments)]
fn build_plan(
    target_dir: &str,
    target_identity: Option<sweep_types::FilesystemIdentity>,
    candidates: Vec<ScanCandidate>,
    scanned_dirs: u32,
    skipped_dirs: u32,
    selection_policy: &SelectionPolicy,
    exact: bool,
    unique_total_bytes: Option<u64>,
    unique_bytes_partial: Option<bool>,
) -> Result<ScanPlan, EngineError> {
    let selected_candidate_ids = compile_selected_candidate_ids(&candidates, selection_policy);
    let estimated_total_bytes = candidates
        .iter()
        .try_fold(0u64, |total, c| {
            total
                .checked_add(c.entry.estimated_bytes)
                .filter(|&n| n <= 9_007_199_254_740_991)
        })
        .ok_or_else(|| EngineError::ResourceLimit {
            message: "byte counter overflow; scan is incomplete".to_owned(),
        })?;
    let risk_counts = count_risk_tiers(&candidates);
    let candidate_count =
        u32::try_from(candidates.len()).map_err(|_| EngineError::ResourceLimit {
            message: "candidate counter overflow".to_owned(),
        })?;
    let selected_count =
        u32::try_from(selected_candidate_ids.len()).map_err(|_| EngineError::ResourceLimit {
            message: "selection counter overflow".to_owned(),
        })?;
    // `exact` advertises byte-accurate totals; a partial subtree silently
    // undercounts, so unknown candidates demote the claim.
    let exact = exact
        && candidates
            .iter()
            .all(|c| c.entry.bytes_known != Some(false));

    Ok(ScanPlan {
        target_identity,
        protocol_version: PROTOCOL_VERSION.to_owned(),
        target_dir: target_dir.to_owned(),
        selection_policy: selection_policy.clone(),
        candidates,
        summary: ScanPlanSummary {
            candidate_count,
            estimated_total_bytes,
            unique_total_bytes,
            unique_bytes_partial,
            scanned_dirs,
            skipped_dirs,
            exact,
            selected_count,
            risk_counts,
        },
        selected_candidate_ids,
        created_at: iso_timestamp_now(),
    })
}

fn iso_timestamp_now() -> String {
    let since_epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    iso_timestamp(since_epoch.as_millis())
}

/// RFC 3339 UTC with millisecond precision (`2026-11-17T09:30:00.123Z`), the
/// same shape JavaScript's `Date#toISOString` writes. Kept in std so the
/// engine carries no date-time crate for one string.
fn iso_timestamp(epoch_millis: u128) -> String {
    let millis = (epoch_millis % 1000) as u32;
    let secs = (epoch_millis / 1000) as u64;
    let (days, secs_of_day) = (secs / 86_400, secs % 86_400);
    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        secs_of_day / 3600,
        secs_of_day % 3600 / 60,
        secs_of_day % 60,
    )
}

/// Days since 1970-01-01 to a proleptic Gregorian (year, month, day).
/// Howard Hinnant's `civil_from_days`.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// Match JavaScript string.length units even for non-ASCII fields. Paths use
/// UTF-8 byte length separately in both implementations.
fn candidate_field_chars(candidate: &ScanCandidate) -> usize {
    let chars = |s: &str| s.encode_utf16().count();
    chars(&candidate.id)
        + chars(&candidate.entry.name)
        + chars(&candidate.kind)
        + candidate.entry.identity.as_ref().map_or(0, |id| {
            chars(&id.platform) + chars(&id.device) + chars(&id.inode)
        })
        + candidate.reasons.iter().map(|r| chars(r)).sum::<usize>()
}

fn to_candidate(entry: &WalkEntry, size: sweep_fs::SubtreeSize, sized: bool) -> ScanCandidate {
    let path = entry.path.as_str().to_owned();
    let id = format!("cand_{}", hash_string(&format!("{}:{}", path, entry.name)));
    let kind = candidate_kind_from_name(&entry.name);
    let (risk_tier, reasons) = classify::classify(entry);
    let selected_by_default = risk_tier == RiskTier::Safe;

    ScanCandidate {
        entry: sweep_types::ScanEntry {
            identity: entry.identity.clone(),
            path,
            name: entry.name.clone(),
            estimated_bytes: size.bytes,
            unique_bytes: sized.then_some(size.unique_bytes),
            bytes_known: Some(size.complete),
            modified_ms: entry.modified_ms,
            is_symlink: entry.is_symlink,
            entry_type: match entry.entry_type {
                sweep_fs::WalkEntryType::File => EntryType::File,
                sweep_fs::WalkEntryType::Directory => EntryType::Directory,
                sweep_fs::WalkEntryType::Symlink => EntryType::Symlink,
            },
        },
        id,
        kind,
        risk_tier,
        reasons,
        selected_by_default,
        project_active_ms: None,
        project_root: None,
        worktree_of: None,
        worktree_state: None,
    }
}

fn compile_selected_candidate_ids(
    candidates: &[ScanCandidate],
    selection_policy: &SelectionPolicy,
) -> Vec<String> {
    candidates
        .iter()
        .filter(|candidate| should_select_candidate(candidate, selection_policy))
        .map(|candidate| candidate.id.clone())
        .collect()
}

fn should_select_candidate(candidate: &ScanCandidate, selection_policy: &SelectionPolicy) -> bool {
    if candidate.risk_tier == RiskTier::Blocked {
        return false;
    }
    if candidate.risk_tier == RiskTier::Dangerous && !selection_policy.include_dangerous {
        return false;
    }

    match selection_policy.mode {
        SelectionMode::None => false,
        SelectionMode::Safe => candidate.risk_tier == RiskTier::Safe,
        SelectionMode::All => true,
        SelectionMode::Default => candidate.selected_by_default,
    }
}

fn count_risk_tiers(candidates: &[ScanCandidate]) -> sweep_types::RiskCounts {
    let mut counts = sweep_types::RiskCounts::default();
    for candidate in candidates {
        match candidate.risk_tier {
            RiskTier::Safe => counts.safe += 1,
            RiskTier::Caution => counts.caution += 1,
            RiskTier::Dangerous => counts.dangerous += 1,
            RiskTier::Blocked => counts.blocked += 1,
        }
    }
    counts
}

fn candidate_kind_from_name(name: &str) -> String {
    match name {
        "node_modules" | "dist" | "build" | "out" | ".next" | ".nuxt" | ".svelte-kit"
        | ".turbo" | ".vite" | ".parcel-cache" | "target" | "coverage" | ".nyc_output" => {
            name.to_owned()
        }
        _ if name.ends_with(".tsbuildinfo") => "tsbuildinfo".to_owned(),
        _ => "custom".to_owned(),
    }
}

/// SHA-256 hash aligned with the JS reference (`planner.ts` `hashString`).
fn hash_string(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    // sha2 0.11 returns hybrid_array::Array, which dropped LowerHex; encode the
    // eight bytes the 16-char prefix actually uses.
    digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_scan_root_is_a_failure() {
        let dir = tempfile::tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        let path = dir.path().join("missing");
        let root = Utf8Path::from_path(&path).unwrap_or_else(|| panic!("fixture path not UTF-8"));
        assert!(scan_to_plan(root).is_err());
    }

    #[test]
    fn a_discovery_panic_closes_the_progressive_sizing_channel() {
        let dir = tempfile::tempdir().unwrap_or_else(|err| panic!("tempdir failed: {err}"));
        std::fs::create_dir(dir.path().join("node_modules"))
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));
        let root =
            Utf8Path::from_path(dir.path()).unwrap_or_else(|| panic!("fixture path not UTF-8"));
        let on_entry = |_: ScanCandidate| panic!("injected discovery failure");
        let on_sized = |_: ScanCandidate| {};
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = scan_to_plan_with_config(
                root,
                &WalkConfig::default(),
                &SelectionPolicy::default(),
                ScanOptions {
                    exact: false,
                    hooks: ScanHooks {
                        on_entry: Some(&on_entry),
                        on_entry_sized: Some(&on_sized),
                        on_progress: None,
                    },
                    ..ScanOptions::default()
                },
            );
        }));
        assert!(result.is_err());
    }
    use sweep_errors::GuardrailError;
    use tempfile::tempdir;

    #[test]
    fn hash_string_matches_js_reference_for_ascii_path() {
        let sample = "/tmp/project/node_modules:node_modules";
        assert_eq!(hash_string(sample), "6b664301bddbfa84");
    }

    #[test]
    fn scan_to_plan_finds_node_modules_directory() {
        let dir = tempdir().unwrap_or_else(|err| panic!("failed to create tempdir: {err}"));
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| {
            panic!("tempdir path is not valid UTF-8");
        });
        let nm_path = root.join("node_modules");
        std::fs::create_dir_all(nm_path.as_std_path())
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let plan = scan_to_plan(root).unwrap_or_else(|err| panic!("scan failed: {err}"));
        assert_eq!(plan.protocol_version, PROTOCOL_VERSION);
        assert_eq!(plan.candidates.len(), 1);
        assert_eq!(plan.candidates[0].entry.name, "node_modules");
        assert_ne!(plan.created_at, "1970-01-01T00:00:00.000Z");

        let expected_id = format!(
            "cand_{}",
            hash_string(&format!("{}:node_modules", nm_path.as_str()))
        );
        assert_eq!(plan.candidates[0].id, expected_id);
    }

    /// A subtree the sizer cannot fully read keeps partial bytes but must
    /// admit it: `bytes_known` flips false and `summary.exact` demotes, so the
    /// host never presents an undercount as a byte-accurate total.
    #[test]
    #[cfg(unix)]
    fn plan_marks_unreadable_subtree_size_unknown() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap_or_else(|err| panic!("failed to create tempdir: {err}"));
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| {
            panic!("tempdir path is not valid UTF-8");
        });
        let nm = root.join("node_modules");
        let locked = nm.join("locked");
        std::fs::create_dir_all(locked.as_std_path())
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));
        std::fs::write(locked.join("hidden.bin").as_std_path(), vec![0u8; 32])
            .unwrap_or_else(|err| panic!("write failed: {err}"));
        std::fs::set_permissions(locked.as_std_path(), std::fs::Permissions::from_mode(0o000))
            .unwrap_or_else(|err| panic!("chmod failed: {err}"));

        // Root / ACL-less platforms ignore the lock - nothing to assert then.
        if std::fs::read_dir(locked.as_std_path()).is_err() {
            let options = ScanOptions {
                exact: true,
                ..ScanOptions::default()
            };
            let plan = scan_to_plan_with_config(
                root,
                &WalkConfig::default(),
                &SelectionPolicy::default(),
                options,
            )
            .unwrap_or_else(|err| panic!("scan failed: {err}"));
            std::fs::set_permissions(locked.as_std_path(), std::fs::Permissions::from_mode(0o700))
                .unwrap_or_else(|err| panic!("restore chmod failed: {err}"));

            assert_eq!(plan.candidates.len(), 1);
            assert_eq!(
                plan.candidates[0].entry.bytes_known,
                Some(false),
                "partial subtree must report bytes_known=false"
            );
            assert!(
                !plan.summary.exact,
                "exact must demote when any candidate size is unknown"
            );
        } else {
            std::fs::set_permissions(locked.as_std_path(), std::fs::Permissions::from_mode(0o700))
                .unwrap_or_else(|err| panic!("restore chmod failed: {err}"));
        }
    }

    #[test]
    fn opt_in_catalog_names_are_dangerous_never_preselected() {
        // A curated name like `dist` can hold authored files - that is exactly
        // why it ships disabled. Enabling the pattern consents to scanning for
        // it, not to selecting it (JS `inferRiskTier` parity).
        for name in ["dist", "build", "out", "coverage", "pkg.egg-info"] {
            let (tier, reasons) = classify_dir("/tmp/proj/x", name);
            assert_eq!(tier, RiskTier::Dangerous, "{name} should be dangerous");
            assert!(
                reasons.iter().any(|reason| reason == "opt-in-pattern"),
                "{name} should carry opt-in-pattern reason, got {reasons:?}"
            );
        }
    }

    fn classify_dir(path: &str, name: &str) -> (RiskTier, Vec<String>) {
        classify::classify_with_home(
            &classify::ClassifyInput {
                path,
                name,
                is_symlink: false,
                entry_type: sweep_fs::WalkEntryType::Directory,
                has_project_marker: true,
            },
            None,
        )
    }

    #[test]
    fn default_catalog_name_keeps_safe_tier_regardless_of_match_source() {
        let (tier, reasons) = classify_dir("/tmp/proj/x", "node_modules");
        assert_eq!(tier, RiskTier::Safe);
        assert!(reasons.iter().any(|reason| reason == "default-pattern"));
    }

    #[test]
    fn unknown_names_stay_dangerous_with_custom_reason() {
        let (tier, reasons) = classify_dir("/tmp/proj/x", "my-cache");
        assert_eq!(tier, RiskTier::Dangerous);
        assert!(reasons.iter().any(|reason| reason == "custom-pattern"));
    }

    #[test]
    fn scan_to_plan_rejects_shallow_target() {
        match scan_to_plan(Utf8Path::new("/tmp")) {
            Err(EngineError::Guardrail(_)) => {}
            other => panic!("expected guardrail error, got {other:?}"),
        }
    }

    #[test]
    fn progressive_hooks_fire_before_sizing_completes() {
        let dir = tempdir().unwrap_or_else(|err| panic!("failed to create tempdir: {err}"));
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| {
            panic!("tempdir path is not valid UTF-8");
        });
        std::fs::create_dir_all(root.join("node_modules").as_std_path())
            .unwrap_or_else(|err| panic!("mkdir failed: {err}"));

        let order = std::sync::Mutex::new(Vec::<&'static str>::new());
        let on_entry = |_candidate: ScanCandidate| {
            if let Ok(mut steps) = order.lock() {
                steps.push("entry");
            }
        };
        let on_entry_sized = |_candidate: ScanCandidate| {
            if let Ok(mut steps) = order.lock() {
                steps.push("sized");
            }
        };

        let hooks = ScanHooks {
            on_entry: Some(&on_entry),
            on_entry_sized: Some(&on_entry_sized),
            on_progress: None,
        };

        scan_to_plan_with_config(
            root,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions {
                exact: false,
                hooks,
                ..ScanOptions::default()
            },
        )
        .unwrap_or_else(|err| panic!("scan failed: {err}"));

        let order = order.into_inner().unwrap_or_else(|err| err.into_inner());
        assert!(order.contains(&"entry"));
        assert!(order.contains(&"sized"));
        assert!(
            order.iter().position(|&step| step == "entry")
                < order.iter().position(|&step| step == "sized")
        );
    }

    /// Regression: sized events must interleave with discoveries, not burst at
    /// the end. Under the old post-walk sizing phase every `sized` landed after
    /// the last `entry`. Timing alone can't pin this (a fast walk can finish
    /// before a size job resolves), so the walk-side callback blocks once at
    /// entry 30 until the sizer has emitted at least one update - if the old
    /// behavior returns, no update can fire while the walk is stalled and the
    /// timeout fails the test. `exact` mode keeps sizing work tiny so the
    /// interleave doesn't depend on filesystem latency.
    #[test]
    fn sized_events_interleave_with_discoveries() {
        use std::sync::{Condvar, Mutex as StdMutex};
        use std::time::{Duration, Instant};

        let dir = tempdir().unwrap_or_else(|err| panic!("failed to create tempdir: {err}"));
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| {
            panic!("tempdir path is not valid UTF-8");
        });
        const COUNT: usize = 100;
        for index in 0..COUNT {
            let path = root.join(format!("pkg-{index:03}/node_modules"));
            std::fs::create_dir_all(path.as_std_path())
                .unwrap_or_else(|err| panic!("mkdir failed: {err}"));
            std::fs::write(path.join("dep.js").as_std_path(), b"x")
                .unwrap_or_else(|err| panic!("write failed: {err}"));
        }

        let order = StdMutex::new(Vec::<&'static str>::new());
        let sized_gate = StdMutex::new(false);
        let sized_ready = Condvar::new();
        let entry_count = std::sync::atomic::AtomicUsize::new(0);

        let on_entry = |_candidate: ScanCandidate| {
            if let Ok(mut steps) = order.lock() {
                steps.push("entry");
            }
            // Once 30 discoveries are queued the sizer has work; park every
            // producer (all rayon walk threads run this callback) until the
            // sizer proves it is live. Gating a single thread lets sibling
            // workers finish the walk anyway, which is exactly the regression
            // this test exists to catch.
            if entry_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1 >= 30 {
                let gate = sized_gate
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut gate = gate;
                while !*gate {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let (guard, _) = sized_ready
                        .wait_timeout(gate, remaining)
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    gate = guard;
                }
            }
        };
        let on_entry_sized = |_candidate: ScanCandidate| {
            if let Ok(mut steps) = order.lock() {
                steps.push("sized");
            }
            if let Ok(mut gate) = sized_gate.lock() {
                *gate = true;
            }
            sized_ready.notify_all();
        };
        let hooks = ScanHooks {
            on_entry: Some(&on_entry),
            on_entry_sized: Some(&on_entry_sized),
            on_progress: None,
        };

        let plan = scan_to_plan_with_config(
            root,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions {
                exact: true,
                hooks,
                ..ScanOptions::default()
            },
        )
        .unwrap_or_else(|err| panic!("scan failed: {err}"));

        let order = order.into_inner().unwrap_or_else(|err| err.into_inner());
        let entries = order.iter().filter(|&&s| s == "entry").count();
        let sized = order.iter().filter(|&&s| s == "sized").count();
        let first_sized = order.iter().position(|&s| s == "sized");
        let last_entry = order.iter().rposition(|&s| s == "entry");

        assert_eq!(entries, COUNT);
        // Every candidate gets exactly one size update - no stub left at 0.
        assert_eq!(sized, COUNT);
        assert!(plan.candidates.iter().all(|c| c.entry.estimated_bytes > 0));
        // Interleave proof: sizing started while discovery was still running.
        assert!(
            first_sized < last_entry,
            "sized events arrived only after the walk finished (first sized at \
             {first_sized:?}, last entry at {last_entry:?})"
        );
    }

    #[test]
    fn resource_failures_reject_both_streaming_and_final_scans() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("fixture: {e}"));
        for name in ["node_modules", "target"] {
            std::fs::create_dir(dir.path().join(name)).unwrap_or_else(|e| panic!("fixture: {e}"));
        }
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| panic!("encoding"));
        let sized = |_: ScanCandidate| {};
        for progressive in [false, true] {
            let result = scan_to_plan_with_config(
                root,
                &WalkConfig::default(),
                &SelectionPolicy::default(),
                ScanOptions {
                    limits: sweep_types::ScanLimits {
                        max_candidates: 1,
                        ..sweep_types::ScanLimits::default()
                    },
                    hooks: ScanHooks {
                        on_entry_sized: progressive.then_some(&sized),
                        ..ScanHooks::default()
                    },
                    ..ScanOptions::default()
                },
            );
            assert!(result.is_err_and(|e| e.to_string().contains("maxCandidates")));
        }
    }

    #[test]
    fn candidate_metadata_is_charged_before_publication() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("fixture: {e}"));
        let path = dir.path().join("node_modules");
        std::fs::create_dir(&path).unwrap_or_else(|e| panic!("fixture: {e}"));
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| panic!("encoding"));
        let path_only = 128 + root.as_str().len() * 4 + 128 + 1024 + path.as_os_str().len() * 4;
        let revealed = std::sync::atomic::AtomicU32::new(0);
        let on_entry = |_: ScanCandidate| {
            revealed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        };
        let result = scan_to_plan_with_config(
            root,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions {
                limits: sweep_types::ScanLimits {
                    max_retained_bytes: (path_only + 16) as u32,
                    ..sweep_types::ScanLimits::default()
                },
                hooks: ScanHooks {
                    on_entry: Some(&on_entry),
                    ..ScanHooks::default()
                },
                ..ScanOptions::default()
            },
        );
        assert!(result.is_err_and(|e| e.to_string().contains("maxRetainedBytes")));
        assert_eq!(revealed.load(std::sync::atomic::Ordering::Relaxed), 0);
    }

    #[test]
    fn candidate_fields_use_host_utf16_lengths() {
        let candidate = ScanCandidate {
            entry: sweep_types::ScanEntry {
                identity: None,
                path: "/root/🦊".to_owned(),
                name: "🦊".to_owned(),
                estimated_bytes: 0,
                unique_bytes: None,
                bytes_known: Some(false),
                modified_ms: None,
                is_symlink: false,
                entry_type: EntryType::File,
            },
            id: "cand_123".to_owned(),
            kind: "other".to_owned(),
            risk_tier: RiskTier::Caution,
            reasons: vec!["日本語".to_owned()],
            selected_by_default: false,
            project_active_ms: None,
            project_root: None,
            worktree_of: None,
            worktree_state: None,
        };
        assert_eq!(candidate_field_chars(&candidate), 8 + 2 + 5 + 3);
    }

    #[test]
    fn sizing_does_not_charge_the_walk_admission_budget() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("fixture: {e}"));
        std::fs::create_dir_all(dir.path().join("node_modules/nested"))
            .unwrap_or_else(|e| panic!("fixture: {e}"));
        let root = Utf8Path::from_path(dir.path()).unwrap_or_else(|| panic!("encoding"));
        for exact in [false, true] {
            // A candidate's subtree was already admitted when it matched -
            // sizing re-walks it under per-job caps, not cumulative counters.
            let result = scan_to_plan_with_config(
                root,
                &WalkConfig::default(),
                &SelectionPolicy::default(),
                ScanOptions {
                    exact,
                    limits: sweep_types::ScanLimits {
                        max_directories: 2,
                        ..sweep_types::ScanLimits::default()
                    },
                    ..ScanOptions::default()
                },
            );
            assert!(result.is_ok());
        }
    }

    #[test]
    fn apply_plan_rejects_unsupported_protocol_version() {
        let mut plan = ScanPlan::empty("/tmp", "1970-01-01T00:00:00.000Z");
        plan.protocol_version = "99".to_owned();

        match apply_plan(&plan) {
            Err(EngineError::Guardrail(GuardrailError::UnsupportedProtocolVersion { .. })) => {}
            other => panic!("expected unsupported protocol version, got {other:?}"),
        }
    }

    #[test]
    fn iso_timestamp_matches_known_instants() {
        assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_709_164_800_123), "2024-02-29T00:00:00.123Z");
        assert_eq!(iso_timestamp(4_102_444_799_999), "2099-12-31T23:59:59.999Z");
        assert_eq!(iso_timestamp(4_107_542_400_000), "2100-03-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_795_001_234_567), "2026-11-18T11:27:14.567Z");
    }

    #[test]
    fn iso_timestamp_now_has_the_javascript_shape() {
        let now = iso_timestamp_now();
        assert_eq!(now.len(), 24, "{now}");
        assert!(now.ends_with('Z') && now.as_bytes()[10] == b'T' && now.as_bytes()[19] == b'.');
    }

    #[test]
    fn scan_marks_unique_bytes_partial_when_hardlink_cap_is_hit() {
        let root_dir = tempfile::tempdir().unwrap_or_else(|e| panic!("fixture: {e}"));
        let store = root_dir.path().join("store");
        let work = root_dir.path().join("work");
        let nm = work.join("app").join("node_modules");
        std::fs::create_dir_all(&store).unwrap_or_else(|e| panic!("store: {e}"));
        std::fs::create_dir_all(&nm).unwrap_or_else(|e| panic!("nm: {e}"));

        // 60 hardlinks * 128 B = 7680 B > 6 KiB retained cap (48 identities max),
        // while discovery of 2 dirs + 1 candidate fits comfortably inside 6 KiB.
        for i in 0..60 {
            let src = store.join(format!("pkg-{i}.js"));
            std::fs::write(&src, vec![b'x'; 256]).unwrap_or_else(|e| panic!("write: {e}"));
            std::fs::hard_link(&src, nm.join(format!("pkg-{i}.js")))
                .unwrap_or_else(|e| panic!("hard_link: {e}"));
        }
        std::fs::write(nm.join("own.js"), vec![b'o'; 128]).unwrap_or_else(|e| panic!("write: {e}"));

        let work_utf8 = Utf8Path::from_path(&work).unwrap_or_else(|| panic!("utf8"));

        // Tight max_identities caps the hardlink tracker -> unique_bytes_partial: Some(true).
        let capped = scan_to_plan_with_config(
            work_utf8,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions {
                limits: sweep_types::ScanLimits {
                    max_identities: 6,
                    ..sweep_types::ScanLimits::default()
                },
                ..ScanOptions::default()
            },
        )
        .unwrap_or_else(|e| panic!("capped scan: {e}"));
        assert_eq!(capped.summary.unique_bytes_partial, Some(true));
        assert_eq!(capped.summary.unique_total_bytes, Some(128));

        // Low-memory-style tight max_retained_bytes saturating sizing reservations also marks partial.
        let low_mem_capped = scan_to_plan_with_config(
            work_utf8,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions {
                limits: sweep_types::ScanLimits {
                    max_retained_bytes: 1024 * 6,
                    max_combined_bytes: 1024 * 12,
                    ..sweep_types::ScanLimits::default()
                },
                ..ScanOptions::default()
            },
        )
        .unwrap_or_else(|e| panic!("low-mem scan: {e}"));
        assert_eq!(low_mem_capped.summary.unique_bytes_partial, Some(true));

        // Default profile fits all 12 hardlinks -> unique_bytes_partial omitted (None).
        let uncapped = scan_to_plan_with_config(
            work_utf8,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions::default(),
        )
        .unwrap_or_else(|e| panic!("uncapped scan: {e}"));
        assert_eq!(uncapped.summary.unique_bytes_partial, None);
        assert_eq!(uncapped.summary.unique_total_bytes, Some(128));
    }

    #[test]
    fn scan_with_git_tracked_blocks_tracked_and_flags_gitignored_nested_repo() {
        let git_ok = std::process::Command::new("git")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !git_ok {
            return;
        }
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("tempdir: {e}"));
        let root = dir.path().join("workspace").join("repo");
        std::fs::create_dir_all(root.join(".turbo")).unwrap_or_else(|e| panic!("mkdir: {e}"));
        std::fs::create_dir_all(root.join("target")).unwrap_or_else(|e| panic!("mkdir: {e}"));
        std::fs::create_dir_all(root.join("node_modules").join("nested-pkg").join(".git"))
            .unwrap_or_else(|e| panic!("mkdir: {e}"));
        std::fs::write(root.join(".gitignore"), b"node_modules\ntarget\n")
            .unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::write(root.join("package.json"), b"{}\n").unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::write(
            root.join("Cargo.toml"),
            b"[package]\nname=\"x\"\nversion=\"0.1.0\"\n",
        )
        .unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::write(root.join(".turbo").join("app.js"), b"tracked\n")
            .unwrap_or_else(|e| panic!("write: {e}"));
        std::fs::write(root.join("target").join("app.bin"), b"build\n")
            .unwrap_or_else(|e| panic!("write: {e}"));

        let git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .env_remove("GIT_INDEX_FILE")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap_or_else(|e| panic!("git {args:?}: {e}"));
            assert!(status.success(), "git {args:?} failed");
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "t"]);
        git(&["config", "commit.gpgsign", "false"]);
        git(&["add", ".gitignore", "package.json", "Cargo.toml"]);
        git(&["add", "-f", ".turbo/app.js"]);
        git(&["commit", "-qm", "init"]);

        let root_utf8 = Utf8Path::from_path(&root).unwrap_or_else(|| panic!("utf8"));
        let plan = scan_to_plan_with_config(
            root_utf8,
            &WalkConfig::default(),
            &SelectionPolicy::default(),
            ScanOptions {
                git_tracked: true,
                ..ScanOptions::default()
            },
        )
        .unwrap_or_else(|e| panic!("scan with git_tracked: {e}"));

        let by_name: HashMap<&str, &ScanCandidate> = plan
            .candidates
            .iter()
            .map(|c| (c.entry.name.as_str(), c))
            .collect();
        let turbo = by_name
            .get(".turbo")
            .unwrap_or_else(|| panic!("missing .turbo candidate"));
        assert_eq!(turbo.risk_tier, RiskTier::Blocked);
        assert!(turbo.reasons.iter().any(|r| r == "git-tracked"));
        assert!(!turbo.selected_by_default);

        // Gitignored node_modules with a nested .git MUST still be flagged dangerous.
        let nm = by_name
            .get("node_modules")
            .unwrap_or_else(|| panic!("missing node_modules candidate"));
        assert_eq!(nm.risk_tier, RiskTier::Dangerous);
        assert!(nm.reasons.iter().any(|r| r == "contains-git-repository"));
        assert!(!nm.selected_by_default);

        let target = by_name
            .get("target")
            .unwrap_or_else(|| panic!("missing target candidate"));
        assert_eq!(target.risk_tier, RiskTier::Safe);
        assert!(target.selected_by_default);
    }
}
