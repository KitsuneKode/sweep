//! Bounded per-project human-activity timestamps.
//!
//! JS parity: `ProjectActivityIndex` in `packages/core/src/project-activity.ts`.
//! Signals (newest wins):
//! - git activity: `index`, `logs/HEAD`, `HEAD`, `FETCH_HEAD`, `MERGE_HEAD`,
//!   `ORIG_HEAD`, `COMMIT_EDITMSG`;
//! - a bounded non-symlink-following walk of the project's own non-generated
//!   files and folders (excluding candidate artifact paths and generated dirs).
//!
//! Owner decision D4 (fail-closed): if activity cannot be proven (a bounded
//! check hits its depth, directory, entry, or time cap, hits an unreadable
//! directory or entry, encounters a symlinked directory it will not follow,
//! drops a future-dated signal beyond clock-skew tolerance, hits an unreadable
//! `.git` pointer/file, or finds no readable signal), `active_ms` is `None`
//! (`unknown`) and is never treated as idle.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{File, Metadata};
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sweep_types::ScanCandidate;

use crate::guardrails;

/// Files whose presence makes a folder a project root.
const PROJECT_MARKERS: &[&str] = &[
    "package.json",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "setup.py",
    "requirements.txt",
    "Gemfile",
    "composer.json",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "pubspec.yaml",
    "mix.exs",
    "deno.json",
    "Package.swift",
    "CMakeLists.txt",
    "Makefile",
    ".git",
];

/// Generated or vendored: their mtimes say nothing about a person working.
const IGNORED_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".vite",
    ".cache",
    ".parcel-cache",
    ".nyc_output",
    "coverage",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".gradle",
    ".pytest_cache",
    ".mypy_cache",
    ".DS_Store",
];

const GIT_ACTIVITY_FILES: &[&str] = &[
    "index",
    "logs/HEAD",
    "HEAD",
    "FETCH_HEAD",
    "MERGE_HEAD",
    "ORIG_HEAD",
    "COMMIT_EDITMSG",
];

pub const DEFAULT_MAX_SOURCE_DEPTH: usize = 8;
pub const DEFAULT_MAX_SOURCE_DIRS: usize = 512;
pub const DEFAULT_MAX_SOURCE_ENTRIES: usize = 4096;
pub const DEFAULT_TIME_BUDGET_MS: u64 = 100;
/// Clock skew tolerated before an mtime counts as future-dated.
pub const FUTURE_TOLERANCE_MS: i128 = 60_000;
const MAX_GITDIR_POINTER_BYTES: u64 = 4096;
const MAX_PROJECT_ROOT_UTF16_UNITS: usize = 4096;
const MAX_WORKERS: usize = 16;

#[derive(Debug, Clone)]
pub struct ProjectActivityOptions {
    pub max_depth: usize,
    pub max_dirs: usize,
    pub max_entries: usize,
    pub time_budget: Duration,
    pub now_ms: i128,
    pub home_dir: Option<PathBuf>,
}

impl Default for ProjectActivityOptions {
    fn default() -> Self {
        let now_ms = system_time_to_ms(SystemTime::now()).unwrap_or(0);
        Self {
            max_depth: DEFAULT_MAX_SOURCE_DEPTH,
            max_dirs: DEFAULT_MAX_SOURCE_DIRS,
            max_entries: DEFAULT_MAX_SOURCE_ENTRIES,
            time_budget: Duration::from_millis(DEFAULT_TIME_BUDGET_MS),
            now_ms,
            home_dir: guardrails::home_dir(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectActivityResult {
    pub root: PathBuf,
    pub active_ms: Option<u64>,
}

fn is_ignored_name(name: &str) -> bool {
    name.starts_with(".sweep-trash-") || IGNORED_NAMES.contains(&name)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized
}

fn normalize_for_compare(path: &Path) -> String {
    let resolved = normalize_lexical(path);
    let text = resolved.to_string_lossy();
    if cfg!(any(target_os = "macos", windows)) {
        text.to_lowercase()
    } else {
        text.into_owned()
    }
}

fn is_same_dir(dir: &Path, normalized_home: Option<&str>) -> bool {
    let Some(home) = normalized_home else {
        return false;
    };
    normalize_for_compare(dir) == home
}

fn has_entry(dir: &Path, name: &str) -> bool {
    std::fs::symlink_metadata(dir.join(name)).is_ok()
}

fn is_missing_error(err: &std::io::Error) -> bool {
    if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) {
        return true;
    }
    #[cfg(unix)]
    if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR)) {
        return true;
    }
    false
}

fn is_missing_or_eloop(err: &std::io::Error) -> bool {
    if is_missing_error(err) {
        return true;
    }
    #[cfg(unix)]
    if err.raw_os_error() == Some(libc::ELOOP) {
        return true;
    }
    #[cfg(windows)]
    if err.raw_os_error() == Some(1921) {
        return true;
    }
    false
}

fn system_time_to_ms(time: SystemTime) -> Option<i128> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(dur) => Some(dur.as_millis() as i128),
        Err(err) => {
            let dur = err.duration();
            let secs = dur.as_secs() as i128;
            let nanos = dur.subsec_nanos() as i128;
            let total_ms = secs * 1_000 + nanos / 1_000_000;
            let rem_ns = nanos % 1_000_000;
            // Floor toward negative infinity to match Math.floor(mtimeMs).
            Some(if rem_ns > 0 { -total_ms - 1 } else { -total_ms })
        }
    }
}

fn metadata_mtime_ms(meta: &Metadata) -> Option<i128> {
    let modified = meta.modified().ok()?;
    system_time_to_ms(modified)
}

enum GitDirLookup {
    Found(PathBuf),
    Missing,
    Unreadable,
}

fn read_git_dir(root: &Path) -> GitDirLookup {
    let dot_git = root.join(".git");
    let meta = match std::fs::symlink_metadata(&dot_git) {
        Ok(m) => m,
        Err(err) => {
            return if is_missing_error(&err) {
                GitDirLookup::Missing
            } else {
                GitDirLookup::Unreadable
            };
        }
    };
    if meta.is_dir() {
        return GitDirLookup::Found(dot_git);
    }
    if !meta.is_file() || meta.len() > MAX_GITDIR_POINTER_BYTES {
        return GitDirLookup::Unreadable;
    }
    let mut open = File::options();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A racing replacement with a FIFO must not hang an activity scan.
        open.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let Ok(file) = open.open(&dot_git) else {
        return GitDirLookup::Unreadable;
    };
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return GitDirLookup::Unreadable;
    };
    let mut bytes = Vec::new();
    if file
        .take(MAX_GITDIR_POINTER_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_GITDIR_POINTER_BYTES
    {
        return GitDirLookup::Unreadable;
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return GitDirLookup::Unreadable;
    };
    let line = text.split('\n').next().unwrap_or("");
    let Some(raw_target) = line.strip_prefix("gitdir:") else {
        return GitDirLookup::Unreadable;
    };
    let target = raw_target.trim();
    if target.is_empty() {
        return GitDirLookup::Unreadable;
    }
    let target_path = Path::new(target);
    let resolved = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        normalize_lexical(&root.join(target_path))
    };
    GitDirLookup::Found(resolved)
}

struct RootResolver {
    trees: HashMap<PathBuf, Option<PathBuf>>,
    roots: HashMap<PathBuf, Option<PathBuf>>,
    normalized_home: Option<String>,
}

impl RootResolver {
    fn new(home_dir: Option<&Path>) -> Self {
        Self {
            trees: HashMap::new(),
            roots: HashMap::new(),
            normalized_home: home_dir.map(normalize_for_compare),
        }
    }

    fn resolve_for_artifact(&mut self, artifact_path: &Path) -> PathBuf {
        let start = artifact_path.parent().unwrap_or(artifact_path);
        if let Some(tree) = self.work_tree(start) {
            return tree;
        }
        if let Some(root) = self.project_root(start) {
            return root;
        }
        start.to_path_buf()
    }

    fn work_tree(&mut self, start: &Path) -> Option<PathBuf> {
        let mut visited = Vec::new();
        let mut dir = start.to_path_buf();
        let mut found = None;
        loop {
            if let Some(cached) = self.trees.get(&dir) {
                found = cached.clone();
                break;
            }
            visited.push(dir.clone());
            let Some(parent) = dir.parent() else {
                break;
            };
            if parent == dir || is_same_dir(&dir, self.normalized_home.as_deref()) {
                break;
            }
            if has_entry(&dir, ".git") {
                found = Some(dir);
                break;
            }
            dir = parent.to_path_buf();
        }
        for seen in visited {
            self.trees.insert(seen, found.clone());
        }
        found
    }

    fn project_root(&mut self, start: &Path) -> Option<PathBuf> {
        let mut visited = Vec::new();
        let mut dir = start.to_path_buf();
        let mut found = None;
        loop {
            if let Some(cached) = self.roots.get(&dir) {
                found = cached.clone();
                break;
            }
            visited.push(dir.clone());
            let Some(parent) = dir.parent() else {
                break;
            };
            if parent == dir || is_same_dir(&dir, self.normalized_home.as_deref()) {
                break;
            }
            if PROJECT_MARKERS.iter().any(|marker| has_entry(&dir, marker)) {
                found = Some(dir);
                break;
            }
            dir = parent.to_path_buf();
        }
        for seen in visited {
            self.roots.insert(seen, found.clone());
        }
        found
    }
}

fn measure_git_activity(root: &Path, normalized_home: Option<&str>) -> (Option<i128>, bool) {
    let mut dir = root.to_path_buf();
    loop {
        let Some(parent) = dir.parent() else {
            return (None, false);
        };
        if parent == dir || is_same_dir(&dir, normalized_home) {
            return (None, false);
        }
        match read_git_dir(&dir) {
            GitDirLookup::Unreadable => return (None, true),
            GitDirLookup::Found(git_path) => {
                let mut newest: Option<i128> = None;
                let mut unreadable = false;
                for rel in GIT_ACTIVITY_FILES {
                    let target = git_path.join(rel);
                    match std::fs::metadata(&target) {
                        Ok(meta) => match metadata_mtime_ms(&meta) {
                            Some(val) => {
                                if newest.is_none_or(|cur| val > cur) {
                                    newest = Some(val);
                                }
                            }
                            None => unreadable = true,
                        },
                        Err(err) => {
                            if !is_missing_error(&err) {
                                unreadable = true;
                            }
                        }
                    }
                }
                return (newest, unreadable);
            }
            GitDirLookup::Missing => {
                dir = parent.to_path_buf();
            }
        }
    }
}

fn consider_mtime(
    value: Option<i128>,
    future_cutoff: i128,
    newest: &mut Option<i128>,
    complete: &mut bool,
) {
    let Some(val) = value else {
        return;
    };
    if val > future_cutoff {
        *complete = false;
        return;
    }
    if newest.is_none_or(|cur| val > cur) {
        *newest = Some(val);
    }
}

fn measure_project_activity(
    root: &Path,
    exclude: &HashSet<PathBuf>,
    exclude_parents: &HashSet<PathBuf>,
    options: &ProjectActivityOptions,
    normalized_home: Option<&str>,
) -> Option<u64> {
    let mut newest: Option<i128> = None;
    let mut complete = true;
    let future_cutoff = options.now_ms.saturating_add(FUTURE_TOLERANCE_MS);

    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    queue.push_back((root.to_path_buf(), 0));
    let mut dirs_visited: usize = 0;
    let mut entries_visited: usize = 0;
    let deadline = Instant::now() + options.time_budget;

    'walk: while let Some((current_dir, depth)) = queue.pop_front() {
        if dirs_visited >= options.max_dirs {
            complete = false;
            break;
        }
        dirs_visited += 1;

        let dir_has_excluded = exclude_parents.contains(&current_dir);
        let Ok(read_dir) = std::fs::read_dir(&current_dir) else {
            complete = false;
            continue;
        };

        for entry_res in read_dir {
            if Instant::now() > deadline {
                complete = false;
                break 'walk;
            }
            let Ok(entry) = entry_res else {
                complete = false;
                break;
            };
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                // JS cannot reliably address this entry by its decoded name.
                complete = false;
                break 'walk;
            };
            if is_ignored_name(name) {
                continue;
            }
            let mut child_path_opt: Option<PathBuf> = None;
            if dir_has_excluded {
                let child_path = entry.path();
                if exclude.contains(&child_path) {
                    continue;
                }
                child_path_opt = Some(child_path);
            }

            entries_visited += 1;
            if entries_visited > options.max_entries {
                complete = false;
                break 'walk;
            }

            // `DirEntry::metadata()` does not follow symlinks (uses `fstatat`
            // on the open directory fd on Unix and cached `FindNextFile` data
            // on Windows), matching `lstatSync` with far less VFS overhead.
            let Ok(stat) = entry.metadata() else {
                complete = false;
                continue;
            };
            match metadata_mtime_ms(&stat) {
                Some(ms) => consider_mtime(Some(ms), future_cutoff, &mut newest, &mut complete),
                None => complete = false,
            }

            let file_type = stat.file_type();
            if file_type.is_symlink() {
                let child_path = child_path_opt.unwrap_or_else(|| entry.path());
                match std::fs::metadata(&child_path) {
                    Ok(target) => {
                        if target.is_dir() {
                            complete = false;
                        } else {
                            match metadata_mtime_ms(&target) {
                                Some(ms) => consider_mtime(
                                    Some(ms),
                                    future_cutoff,
                                    &mut newest,
                                    &mut complete,
                                ),
                                None => complete = false,
                            }
                        }
                    }
                    Err(err) => {
                        if !is_missing_or_eloop(&err) {
                            complete = false;
                        }
                    }
                }
            } else if file_type.is_dir() {
                if depth >= options.max_depth {
                    complete = false;
                } else {
                    let child_path = child_path_opt.unwrap_or_else(|| entry.path());
                    queue.push_back((child_path, depth + 1));
                }
            }
        }
    }

    // Check the final read too, including an empty last directory.
    if Instant::now() > deadline {
        return None;
    }
    let (git_ms, git_unreadable) = measure_git_activity(root, normalized_home);
    consider_mtime(git_ms, future_cutoff, &mut newest, &mut complete);
    if git_unreadable {
        complete = false;
    }

    if !complete {
        return None;
    }
    let ms = newest?;
    u64::try_from(ms).ok()
}

/// Compute `(project_root, active_ms)` for each candidate path in parallel
/// across unique project roots.
pub fn compute_project_activities(
    candidate_paths: &[PathBuf],
    options: &ProjectActivityOptions,
) -> Vec<ProjectActivityResult> {
    compute_project_activities_with_max_workers(candidate_paths, options, MAX_WORKERS)
}

/// Compute `(project_root, active_ms)` with an explicit upper bound on worker
/// threads (used when overlapping with `apply_git_tracked_blocking`).
pub fn compute_project_activities_with_max_workers(
    candidate_paths: &[PathBuf],
    options: &ProjectActivityOptions,
    max_workers: usize,
) -> Vec<ProjectActivityResult> {
    if candidate_paths.is_empty() {
        return Vec::new();
    }

    let exclude: HashSet<PathBuf> = candidate_paths.iter().cloned().collect();
    let exclude_parents: HashSet<PathBuf> = candidate_paths
        .iter()
        .filter_map(|path| path.parent().map(Path::to_path_buf))
        .collect();
    let mut resolver = RootResolver::new(options.home_dir.as_deref());
    let mut root_indices: Vec<usize> = Vec::with_capacity(candidate_paths.len());
    let mut unique_roots: Vec<PathBuf> = Vec::new();
    let mut root_to_idx: HashMap<PathBuf, usize> = HashMap::new();

    for path in candidate_paths {
        let root = resolver.resolve_for_artifact(path);
        let idx = match root_to_idx.get(&root) {
            Some(&existing) => existing,
            None => {
                let next = unique_roots.len();
                unique_roots.push(root.clone());
                root_to_idx.insert(root, next);
                next
            }
        };
        root_indices.push(idx);
    }

    let normalized_home = options.home_dir.as_deref().map(normalize_for_compare);
    let worker_cap = max_workers.clamp(1, MAX_WORKERS);
    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, worker_cap)
        .min(unique_roots.len());

    let activities: Vec<Option<u64>> = if worker_count <= 1 {
        unique_roots
            .iter()
            .map(|root| {
                measure_project_activity(
                    root,
                    &exclude,
                    &exclude_parents,
                    options,
                    normalized_home.as_deref(),
                )
            })
            .collect()
    } else {
        let next_idx = AtomicUsize::new(0);
        let results: Vec<std::sync::Mutex<Option<u64>>> = (0..unique_roots.len())
            .map(|_| std::sync::Mutex::new(None))
            .collect();
        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                let next_idx = &next_idx;
                let unique_roots = &unique_roots;
                let exclude = &exclude;
                let exclude_parents = &exclude_parents;
                let results = &results;
                let normalized_home = normalized_home.as_deref();
                scope.spawn(move || loop {
                    let i = next_idx.fetch_add(1, Ordering::Relaxed);
                    if i >= unique_roots.len() {
                        break;
                    }
                    let active = measure_project_activity(
                        &unique_roots[i],
                        exclude,
                        exclude_parents,
                        options,
                        normalized_home,
                    );
                    *results[i].lock().unwrap_or_else(|p| p.into_inner()) = active;
                });
            }
        });
        results
            .into_iter()
            .map(|cell| *cell.lock().unwrap_or_else(|p| p.into_inner()))
            .collect()
    };

    root_indices
        .into_iter()
        .map(|idx| ProjectActivityResult {
            root: unique_roots[idx].clone(),
            active_ms: activities[idx],
        })
        .collect()
}

/// Stamp pre-computed `(project_root, active_ms)` results onto candidates.
pub fn stamp_project_activities(
    candidates: &mut [ScanCandidate],
    results: Vec<ProjectActivityResult>,
) {
    for (candidate, activity) in candidates.iter_mut().zip(results) {
        if let Some(root_str) = activity.root.to_str() {
            if !root_str.is_empty()
                && root_str.encode_utf16().count() <= MAX_PROJECT_ROOT_UTF16_UNITS
            {
                candidate.project_root = Some(root_str.to_owned());
                candidate.project_active_ms = activity.active_ms;
                continue;
            }
        }
        candidate.project_root = None;
        candidate.project_active_ms = None;
    }
}

/// Stamp `project_root` and `project_active_ms` onto every candidate.
pub fn apply_project_activity(candidates: &mut [ScanCandidate]) {
    if candidates.is_empty() {
        return;
    }
    let paths: Vec<PathBuf> = candidates
        .iter()
        .map(|c| PathBuf::from(&c.entry.path))
        .collect();
    let options = ProjectActivityOptions::default();
    let results = compute_project_activities(&paths, &options);
    stamp_project_activities(candidates, results);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, FileTimes};
    use tempfile::TempDir;

    const DAY_MS: i128 = 86_400_000;
    const FIXED_NOW_MS: i128 = 1_793_016_000_000; // 2026-10-26T12:00:00Z

    fn set_mtime_days_ago(path: &Path, days_ago: i64) -> std::io::Result<()> {
        let target_ms = (FIXED_NOW_MS - i128::from(days_ago) * DAY_MS) as u64;
        let when = UNIX_EPOCH + Duration::from_millis(target_ms);
        let mut open = File::options();
        open.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_WRITE_ATTRIBUTES and FILE_FLAG_BACKUP_SEMANTICS allow setting
            // directory mtimes without opening a directory for data writes.
            open.access_mode(0x100).custom_flags(0x0200_0000);
        }
        open.open(path)?
            .set_times(FileTimes::new().set_modified(when))
    }

    fn test_opts(home: &Path) -> ProjectActivityOptions {
        ProjectActivityOptions {
            max_depth: DEFAULT_MAX_SOURCE_DEPTH,
            max_dirs: DEFAULT_MAX_SOURCE_DIRS,
            max_entries: DEFAULT_MAX_SOURCE_ENTRIES,
            time_budget: Duration::from_millis(DEFAULT_TIME_BUDGET_MS),
            now_ms: FIXED_NOW_MS,
            home_dir: Some(home.to_path_buf()),
        }
    }

    #[test]
    fn rebuild_ignored_nested_edit_counts() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let proj = home.join("app");
        let deep = proj.join("src/components/forms");
        fs::create_dir_all(&deep)?;
        fs::create_dir_all(proj.join("node_modules"))?;
        fs::write(proj.join("package.json"), "{}")?;
        let edited = deep.join("Login.tsx");
        fs::write(&edited, "export const Login = () => null;")?;

        set_mtime_days_ago(&proj.join("package.json"), 90)?;
        set_mtime_days_ago(&proj.join("src"), 90)?;
        set_mtime_days_ago(&proj.join("src/components"), 90)?;
        set_mtime_days_ago(&deep, 90)?;
        set_mtime_days_ago(&edited, 2)?;
        set_mtime_days_ago(&proj.join("node_modules"), 0)?;

        let artifact = proj.join("node_modules");
        let res = compute_project_activities(&[artifact], &test_opts(&home));
        assert_eq!(res[0].root, proj);
        let Some(active) = res[0].active_ms else {
            panic!("activity should be proven");
        };
        assert_eq!((FIXED_NOW_MS - active as i128 + DAY_MS / 2) / DAY_MS, 2);
        Ok(())
    }

    #[test]
    fn stops_at_home_dir_and_never_adopts_dotfiles_git() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("fake-home");
        let scratch = home.join("scratch");
        let artifact = scratch.join("node_modules");
        fs::create_dir_all(home.join(".git"))?;
        fs::create_dir_all(&artifact)?;
        fs::write(home.join("package.json"), "{}")?;
        fs::write(home.join(".git/index"), "")?;
        fs::write(scratch.join("notes.txt"), "hi")?;
        set_mtime_days_ago(&home.join("package.json"), 1)?;
        set_mtime_days_ago(&home.join(".git/index"), 1)?;
        set_mtime_days_ago(&scratch.join("notes.txt"), 50)?;

        let res = compute_project_activities(&[artifact], &test_opts(&home));
        assert_eq!(res[0].root, scratch);
        let Some(active) = res[0].active_ms else {
            panic!("scratch activity should be proven");
        };
        assert_eq!((FIXED_NOW_MS - active as i128 + DAY_MS / 2) / DAY_MS, 50);
        Ok(())
    }

    #[test]
    fn exceeding_depth_dirs_entries_or_time_yields_unknown() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let proj = home.join("bounded");
        fs::create_dir_all(proj.join("src/a/b/c"))?;
        fs::create_dir_all(proj.join("node_modules"))?;
        fs::write(proj.join("package.json"), "{}")?;
        fs::write(proj.join("src/a/b/c/leaf.ts"), "export {};")?;
        for rel in [
            "package.json",
            "src",
            "src/a",
            "src/a/b",
            "src/a/b/c",
            "src/a/b/c/leaf.ts",
        ] {
            set_mtime_days_ago(&proj.join(rel), 90)?;
        }
        let artifact = proj.join("node_modules");

        let mut depth_opts = test_opts(&home);
        depth_opts.max_depth = 2;
        assert_eq!(
            compute_project_activities(std::slice::from_ref(&artifact), &depth_opts)[0].active_ms,
            None
        );

        let mut dir_opts = test_opts(&home);
        dir_opts.max_dirs = 2;
        assert_eq!(
            compute_project_activities(std::slice::from_ref(&artifact), &dir_opts)[0].active_ms,
            None
        );

        let mut entry_opts = test_opts(&home);
        entry_opts.max_entries = 2;
        assert_eq!(
            compute_project_activities(std::slice::from_ref(&artifact), &entry_opts)[0].active_ms,
            None
        );

        let mut zero_time = test_opts(&home);
        zero_time.time_budget = Duration::ZERO;
        assert_eq!(
            compute_project_activities(&[artifact], &zero_time)[0].active_ms,
            None
        );
        Ok(())
    }

    #[test]
    fn future_dated_edit_yields_unknown() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let proj = home.join("skewed");
        fs::create_dir_all(proj.join("src"))?;
        fs::create_dir_all(proj.join("node_modules"))?;
        fs::write(proj.join("package.json"), "{}")?;
        fs::write(proj.join("src/index.ts"), "export {};")?;
        set_mtime_days_ago(&proj.join("package.json"), 90)?;
        set_mtime_days_ago(&proj.join("src"), 90)?;
        set_mtime_days_ago(&proj.join("src/index.ts"), -1)?; // 1 day in the future

        let artifact = proj.join("node_modules");
        let res = compute_project_activities(&[artifact], &test_opts(&home));
        assert_eq!(res[0].root, proj);
        assert_eq!(res[0].active_ms, None);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn symlink_dir_is_unknown_and_symlink_file_counts_target() -> std::io::Result<()> {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");

        // Symlinked source dir -> unknown
        let shared = home.join("shared/src");
        fs::create_dir_all(&shared)?;
        fs::write(shared.join("lib.ts"), "export {};")?;
        set_mtime_days_ago(&shared.join("lib.ts"), 1)?;
        set_mtime_days_ago(&shared, 90)?;

        let proj_dir = home.join("linked");
        fs::create_dir_all(proj_dir.join("node_modules"))?;
        fs::write(proj_dir.join("package.json"), "{}")?;
        set_mtime_days_ago(&proj_dir.join("package.json"), 90)?;
        symlink(&shared, proj_dir.join("src"))?;

        let res_dir =
            compute_project_activities(&[proj_dir.join("node_modules")], &test_opts(&home));
        assert_eq!(res_dir[0].root, proj_dir);
        assert_eq!(res_dir[0].active_ms, None);

        // Symlinked file -> counts target mtime
        let dotfiles = home.join("dotfiles");
        fs::create_dir_all(&dotfiles)?;
        let real = dotfiles.join("tsconfig.json");
        fs::write(&real, "{}")?;
        set_mtime_days_ago(&real, 1)?;

        let proj_file = home.join("linked-file");
        fs::create_dir_all(proj_file.join("node_modules"))?;
        fs::write(proj_file.join("package.json"), "{}")?;
        set_mtime_days_ago(&proj_file.join("package.json"), 90)?;
        symlink(&real, proj_file.join("tsconfig.json"))?;
        // Move the target ahead of the link without mutating link metadata.
        let target_time = SystemTime::now() + Duration::from_secs(10);
        File::open(&real)?.set_times(FileTimes::new().set_modified(target_time))?;
        let expected = metadata_mtime_ms(&fs::metadata(&real)?)
            .ok_or_else(|| std::io::Error::other("missing target mtime"))?;
        let mut options = test_opts(&home);
        options.now_ms = expected;
        let res_file = compute_project_activities(&[proj_file.join("node_modules")], &options);
        assert_eq!(res_file[0].root, proj_file);
        assert_eq!(res_file[0].active_ms, Some(expected as u64));
        Ok(())
    }

    #[test]
    fn git_activity_counts_and_custom_artifact_is_excluded() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let proj = home.join("svc");
        fs::create_dir_all(proj.join(".git/logs"))?;
        fs::create_dir_all(proj.join(".output"))?;
        fs::write(proj.join("go.mod"), "module x")?;
        fs::write(proj.join(".git/index"), "")?;
        set_mtime_days_ago(&proj.join("go.mod"), 200)?;
        set_mtime_days_ago(&proj.join(".git/index"), 3)?;
        set_mtime_days_ago(&proj.join(".output"), 0)?;

        let artifact = proj.join(".output");
        let res = compute_project_activities(&[artifact], &test_opts(&home));
        assert_eq!(res[0].root, proj);
        let Some(active) = res[0].active_ms else {
            panic!("git activity should be proven");
        };
        assert_eq!((FIXED_NOW_MS - active as i128 + DAY_MS / 2) / DAY_MS, 3);
        Ok(())
    }

    #[test]
    fn relative_gitdir_worktree_counts_git_activity() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let main_git = home.join("repo/.git/worktrees/wt1");
        let wt = home.join("wt1");
        fs::create_dir_all(&main_git)?;
        fs::create_dir_all(wt.join("node_modules"))?;
        fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt1\n")?;
        fs::write(wt.join("package.json"), "{}")?;
        fs::write(main_git.join("index"), "")?;
        set_mtime_days_ago(&wt.join("package.json"), 120)?;
        set_mtime_days_ago(&main_git.join("index"), 4)?;

        let artifact = wt.join("node_modules");
        let res = compute_project_activities(&[artifact], &test_opts(&home));
        assert_eq!(res[0].root, wt);
        let Some(active) = res[0].active_ms else {
            panic!("worktree git activity should be proven");
        };
        assert_eq!((FIXED_NOW_MS - active as i128 + DAY_MS / 2) / DAY_MS, 4);
        Ok(())
    }

    #[test]
    fn ignored_only_directory_yields_unknown() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let proj = home.join("empty-proj");
        let artifact = proj.join("node_modules");
        fs::create_dir_all(&artifact)?;

        let res = compute_project_activities(&[artifact], &test_opts(&home));
        assert_eq!(res[0].root, proj);
        assert_eq!(res[0].active_ms, None);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_subdir_and_symlinked_dot_git_yield_unknown() -> std::io::Result<()> {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");

        // 1. Unreadable subdirectory -> unknown.
        let proj = home.join("unreadable");
        let secret = proj.join("src/secret");
        fs::create_dir_all(&secret)?;
        fs::create_dir_all(proj.join("node_modules"))?;
        fs::write(proj.join("package.json"), "{}")?;
        set_mtime_days_ago(&proj.join("package.json"), 90)?;
        set_mtime_days_ago(&proj.join("src"), 90)?;
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o000))?;
        let denied = fs::read_dir(&secret).is_err();
        let res = compute_project_activities(&[proj.join("node_modules")], &test_opts(&home));
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o755))?;
        assert_eq!(res[0].root, proj);
        if denied {
            assert_eq!(res[0].active_ms, None);
        }

        // 2. Symlinked .git -> unreadable git dir -> unknown.
        let real_git = home.join("real-git");
        fs::create_dir_all(&real_git)?;
        let sym_proj = home.join("sym-git-proj");
        fs::create_dir_all(sym_proj.join("node_modules"))?;
        fs::write(sym_proj.join("package.json"), "{}")?;
        set_mtime_days_ago(&sym_proj.join("package.json"), 90)?;
        symlink(&real_git, sym_proj.join(".git"))?;
        let res_sym =
            compute_project_activities(&[sym_proj.join("node_modules")], &test_opts(&home));
        assert_eq!(res_sym[0].root, sym_proj);
        assert_eq!(res_sym[0].active_ms, None);
        Ok(())
    }

    #[test]
    fn parallel_multi_root_matches_single_worker() -> std::io::Result<()> {
        let tmp = TempDir::new()?;
        let home = tmp.path().join("home");
        let mut artifacts = Vec::new();
        for i in 0..12 {
            let proj = home.join(format!("proj-{i:02}"));
            fs::create_dir_all(proj.join("src"))?;
            fs::create_dir_all(proj.join("node_modules"))?;
            fs::write(proj.join("package.json"), "{}")?;
            fs::write(proj.join("src/index.ts"), format!("export const v = {i};"))?;
            set_mtime_days_ago(&proj.join("package.json"), 90)?;
            set_mtime_days_ago(&proj.join("src"), 90)?;
            set_mtime_days_ago(&proj.join("src/index.ts"), 5 + i)?;
            artifacts.push(proj.join("node_modules"));
        }
        let opts = test_opts(&home);
        let single = compute_project_activities_with_max_workers(&artifacts, &opts, 1);
        let parallel = compute_project_activities_with_max_workers(&artifacts, &opts, 8);
        assert_eq!(single, parallel);
        assert!(parallel.iter().all(|r| r.active_ms.is_some()));
        Ok(())
    }
}
