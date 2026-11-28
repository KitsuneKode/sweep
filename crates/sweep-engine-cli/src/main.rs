//! `sweep-engine` CLI: JSON stdin/stdout bridge for scan and apply.

use camino::Utf8Path;
use serde::Deserialize;
use serde::Serialize;
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use sweep_engine::{
    apply_plan_controlled_with_activity, apply_plan_controlled_with_limit,
    scan_to_plan_with_sweep_config, ScanHooks, ScanOptions,
};
use sweep_errors::EngineError;
use sweep_types::{ApplyReport, ScanCandidate, ScanPlan, SelectionPolicy, SweepConfig};

/// Exit codes mirror the JS CLI taxonomy (apps/cli/src/errors.ts): the JS
/// wrapper reads the engine's code and re-throws the matching error class, so
/// `sweep apply --engine rust` exits 2 for a guardrail trip just like `--engine js`.
const EXIT_ABORTED: i32 = 1;
const EXIT_GUARDRAIL: i32 = 2;
const EXIT_INVALID_INPUT: i32 = 3;
const EXIT_FAILURE: i32 = 4;

struct CliFailure {
    code: i32,
    message: String,
}

impl CliFailure {
    /// Bad argv or unparseable stdin - the caller's input is wrong.
    fn invalid_input(message: impl Into<String>) -> Self {
        Self {
            code: EXIT_INVALID_INPUT,
            message: message.into(),
        }
    }

    /// Everything else - IO, serialization, engine-internal failures.
    fn failure(message: impl Into<String>) -> Self {
        Self {
            code: EXIT_FAILURE,
            message: message.into(),
        }
    }
}

impl From<EngineError> for CliFailure {
    fn from(err: EngineError) -> Self {
        match err {
            EngineError::Guardrail(_) => Self {
                code: EXIT_GUARDRAIL,
                message: err.to_string(),
            },
            EngineError::InvalidPlan { .. } => Self {
                code: EXIT_INVALID_INPUT,
                message: err.to_string(),
            },
            EngineError::ResourceLimit { .. } => Self {
                code: EXIT_GUARDRAIL,
                message: err.to_string(),
            },
            EngineError::Filesystem { .. } => Self::failure(err.to_string()),
        }
    }
}

/// Error messages can include arbitrary filesystem names. Escape terminal
/// controls and bidi overrides before direct engine invocation prints them.
fn terminal_safe(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    for character in text.chars() {
        if character.is_control()
            || matches!(character,
                '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' |
                '\u{2060}'..='\u{2069}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
        {
            output.extend(character.escape_default());
        } else {
            output.push(character);
        }
    }
    output
}

#[cfg(feature = "fault-injection")]
fn fault_injection_pause_after_deleted(deleted_count: u64) {
    let after = std::env::var("SWEEP_TEST_PAUSE_AFTER_DELETED")
        .ok()
        .and_then(|value| value.parse::<u64>().ok());
    let pause_ms = std::env::var("SWEEP_TEST_PAUSE_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok());
    if after == Some(deleted_count) {
        if let Some(pause_ms) = pause_ms.filter(|ms| *ms > 0 && *ms <= 30_000) {
            std::thread::sleep(std::time::Duration::from_millis(pause_ms));
        }
    }
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
fn fault_injection_pause_after_deleted(_deleted_count: u64) {}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {}", terminal_safe(&err.message));
        std::process::exit(err.code);
    }
}

/// `std::env::args()` panics on non-UTF-8 argv - a hostile or mangled
/// argument must produce an invalid_input error, not an abort.
fn arg(n: usize) -> Result<Option<String>, CliFailure> {
    match std::env::args_os().nth(n) {
        Some(os) => match os.to_str() {
            Some(s) => Ok(Some(s.to_owned())),
            None => Err(CliFailure::invalid_input(format!(
                "argument {n} is not valid UTF-8"
            ))),
        },
        None => Ok(None),
    }
}

fn run() -> Result<(), CliFailure> {
    match arg(1)?.as_deref() {
        Some("scan") => run_scan(),
        Some("apply") => run_apply(),
        Some("index") => run_index(),
        Some("tracked") => run_tracked(),
        Some("--capabilities") => write_json_stdout(
            &serde_json::json!({"applyControl": true, "planIdentity": true, "applyPreparation": true, "applyActivity": true, "hostLiveness": true}),
        ),
        Some("--version" | "-V") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => {
            eprintln!(
                "usage: sweep-engine scan <target-dir>  # optional ScanOptions JSON on stdin"
            );
            eprintln!("       sweep-engine apply               # reads ScanPlan JSON from stdin");
            eprintln!(
                "       sweep-engine tracked             # NUL-separated paths in, git-tracked ones out"
            );
            Err(CliFailure {
                code: EXIT_GUARDRAIL,
                message: "missing or unknown subcommand".to_owned(),
            })
        }
    }
}

/// Which of the NUL-separated absolute paths on stdin are, or contain,
/// git-tracked files or nested git repositories. With `--status`, emits
/// `SWEEP_TRACKED_V4\0` followed by `T\t<path>\0` for tracked paths,
/// `U\t<path>\0` for repository paths whose tracked status could not be
/// checked, and `R\t<path>\0` for directory candidates containing `.git`.
fn run_tracked() -> Result<(), CliFailure> {
    use std::io::{Read, Write};
    let status_mode = match arg(2)?.as_deref() {
        None => false,
        Some("--status") => true,
        Some(other) => {
            return Err(CliFailure::invalid_input(format!(
                "unknown tracked option: {other}"
            )));
        }
    };
    const MAX_INPUT: u64 = 256 * 1024 * 1024;
    let mut input = Vec::new();
    std::io::stdin()
        .lock()
        .take(MAX_INPUT + 1)
        .read_to_end(&mut input)
        .map_err(|err| CliFailure::invalid_input(format!("failed to read stdin: {err}")))?;
    if input.len() as u64 > MAX_INPUT {
        return Err(CliFailure::invalid_input("tracked input exceeds 256 MiB"));
    }
    let mut paths = Vec::new();
    for raw in input.split(|&byte| byte == 0).filter(|raw| !raw.is_empty()) {
        let text = std::str::from_utf8(raw)
            .map_err(|_| CliFailure::invalid_input("tracked paths must be UTF-8"))?;
        let path = std::path::PathBuf::from(text);
        if !path.is_absolute() {
            return Err(CliFailure::invalid_input("tracked paths must be absolute"));
        }
        paths.push(path);
    }
    let result = sweep_engine::git_index::tracked_paths(&paths);
    let mut out = Vec::new();
    if status_mode {
        out.extend_from_slice(b"SWEEP_TRACKED_V4\0");
        for path in &paths {
            let text = path
                .to_str()
                .ok_or_else(|| CliFailure::failure("tracked path is not valid UTF-8"))?;
            if result.tracked.contains(path) {
                out.extend_from_slice(b"T\t");
                out.extend_from_slice(text.as_bytes());
                out.push(0);
            } else if result.unknown.contains(path) {
                out.extend_from_slice(b"U\t");
                out.extend_from_slice(text.as_bytes());
                out.push(0);
            }
            if result.contains_git_repo.contains(path) {
                out.extend_from_slice(b"R\t");
                out.extend_from_slice(text.as_bytes());
                out.push(0);
            }
        }
    } else {
        if !result.unknown.is_empty() {
            return Err(CliFailure::failure(
                "tracked status could not be verified for one or more repository paths",
            ));
        }
        for path in &paths {
            if result.tracked.contains(path) {
                let text = path
                    .to_str()
                    .ok_or_else(|| CliFailure::failure("tracked path is not valid UTF-8"))?;
                out.extend_from_slice(text.as_bytes());
                out.push(0);
            }
        }
    }
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(&out)
        .and_then(|()| stdout.flush())
        .map_err(|err| CliFailure {
            code: EXIT_FAILURE,
            message: format!("failed to write tracked paths: {err}"),
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IndexInit {
    generation: String,
    plan: ScanPlan,
}

// Unlike a defaulted Option field, this requires an explicit null (all scopes)
// or key. A missing scope must never silently turn into a global bulk action.
fn required_index_scope<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum IndexRequest {
    Query {
        #[serde(rename = "requestId")]
        request_id: u32,
        query: sweep_engine::discovery::Query,
    },
    Select {
        #[serde(rename = "requestId")]
        request_id: u32,
        generation: String,
        revision: u64,
        #[serde(rename = "candidateIds")]
        candidate_ids: Vec<String>,
        selected: bool,
    },
    Retire {
        #[serde(rename = "requestId")]
        request_id: u32,
        generation: String,
        revision: u64,
        #[serde(rename = "candidateIds")]
        candidate_ids: Vec<String>,
    },
    Scope {
        #[serde(rename = "requestId")]
        request_id: u32,
        generation: String,
        revision: u64,
        #[serde(deserialize_with = "required_index_scope")]
        scope: Option<String>,
    },
    SelectScope {
        #[serde(rename = "requestId")]
        request_id: u32,
        generation: String,
        revision: u64,
        #[serde(deserialize_with = "required_index_scope")]
        scope: Option<String>,
        selected: bool,
        #[serde(rename = "includeDangerous")]
        include_dangerous: bool,
    },
    Folders {
        #[serde(rename = "requestId")]
        request_id: u32,
        generation: String,
        revision: u64,
        #[serde(deserialize_with = "required_index_scope")]
        scope: Option<String>,
        offset: usize,
        limit: usize,
    },
    Close {
        #[serde(rename = "requestId")]
        request_id: u32,
    },
}

fn read_index_line(reader: &mut impl BufRead, cap: usize) -> Result<Option<String>, CliFailure> {
    let mut bytes = Vec::new();
    reader
        .take((cap + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .map_err(|e| CliFailure::failure(format!("index input failed: {e}")))?;
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.len() > cap {
        return Err(CliFailure::invalid_input("index input byte limit exceeded"));
    }
    if bytes.last() != Some(&b'\n') {
        return Err(CliFailure::invalid_input("incomplete index input line"));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| CliFailure::invalid_input("index input is not UTF-8"))
}

/// Internal read-only paging experiment. It accepts a review snapshot, never an
/// apply command. One synchronous query runs at a time; EOF releases the index.
fn run_index() -> Result<(), CliFailure> {
    let mut input = BufReader::new(io::stdin().lock());
    let first = read_index_line(&mut input, 64 * 1024 * 1024)?
        .ok_or_else(|| CliFailure::invalid_input("index requires a review snapshot"))?;
    let init: IndexInit = serde_json::from_str(&first)
        .map_err(|_| CliFailure::invalid_input("invalid index snapshot"))?;
    drop(first);
    let mut index = sweep_engine::discovery::DiscoveryIndex::new(
        init.plan,
        init.generation,
        sweep_engine::discovery::MAX_INDEX_BYTES,
    )
    .map_err(|error| CliFailure::failure(error.to_string()))?;
    write_json_line(&serde_json::json!({"type":"index_ready","summary":index.summary()}))
        .map_err(CliFailure::failure)?;
    while let Some(line) = read_index_line(&mut input, 64 * 1024)? {
        let request: IndexRequest = serde_json::from_str(&line)
            .map_err(|_| CliFailure::invalid_input("invalid index request"))?;
        let (request_id, result) = match request {
            IndexRequest::Close { request_id } => {
                write_json_line(&serde_json::json!({"type":"index_closed","requestId":request_id})).map_err(CliFailure::failure)?;
                return Ok(());
            },
            IndexRequest::Query { request_id, query } => (request_id, index.query(&query, &AtomicBool::new(false)).map(|page| serde_json::json!({"type":"page","requestId":request_id,"page":page}))),
            IndexRequest::Select { request_id, generation, revision, candidate_ids, selected } => (request_id, index.select(&generation, revision, &candidate_ids, selected).map(|summary| serde_json::json!({"type":"selection","requestId":request_id,"summary":summary}))),
            IndexRequest::Retire { request_id, generation, revision, candidate_ids } => (request_id, index.retire(&generation, revision, &candidate_ids).map(|summary| serde_json::json!({"type":"retired","requestId":request_id,"summary":summary}))),
            IndexRequest::Scope { request_id, generation, revision, scope } => (request_id, index.scope_summary(&generation, revision, scope.as_deref()).map(|totals| serde_json::json!({"type":"scope","requestId":request_id,"totals":totals,"summary":index.summary()}))),
            IndexRequest::SelectScope { request_id, generation, revision, scope, selected, include_dangerous } => (request_id, index.select_scope(&generation, revision, scope.as_deref(), selected, include_dangerous).map(|summary| serde_json::json!({"type":"selection","requestId":request_id,"summary":summary}))),
            IndexRequest::Folders { request_id, generation, revision, scope, offset, limit } => (request_id, index.folders(&generation, revision, scope.as_deref(), offset, limit).map(|page| serde_json::json!({"type":"folders","requestId":request_id,"page":page}))),
        };
        let value = result.unwrap_or_else(|error| serde_json::json!({"type":"index_error","requestId":request_id,"code":"discovery_refused","message":error.to_string()}));
        write_json_line(&value).map_err(CliFailure::failure)?;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScanStdinOptions {
    config: SweepConfig,
    selection_policy: SelectionPolicy,
    #[serde(default)]
    exact: bool,
    #[serde(default)]
    json_stream: bool,
    #[serde(default)]
    limits: sweep_types::ScanLimits,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type")]
enum ScanStreamEvent {
    #[serde(rename = "scan_started")]
    ScanStarted {
        #[serde(rename = "targetIdentity", skip_serializing_if = "Option::is_none")]
        target_identity: Option<sweep_types::FilesystemIdentity>,
        #[serde(rename = "targetDir")]
        target_dir: String,
    },
    /// Candidates stream out in batches: the emitter accumulates events and
    /// flushes on a ~16ms cadence, so a busy scan costs a few dozen writes
    /// (and reader-side parses) instead of one per candidate.
    #[serde(rename = "candidates_found")]
    CandidatesFound { candidates: Vec<ScanCandidate> },
    #[serde(rename = "candidates_updated")]
    CandidatesUpdated { candidates: Vec<ScanCandidate> },
    #[serde(rename = "scan_progress")]
    ScanProgress {
        #[serde(rename = "scannedDirs")]
        scanned_dirs: u32,
        found: u32,
        #[serde(rename = "skippedDirs")]
        skipped_dirs: u32,
        /// Candidates whose size resolved so far - powers a real progress
        /// meter on the host instead of a queue-coverage bar.
        #[serde(rename = "sizedCount")]
        sized_count: u32,
        #[serde(rename = "currentDir", skip_serializing_if = "Option::is_none")]
        current_dir: Option<String>,
    },
    #[serde(rename = "scan_completed")]
    ScanCompleted { summary: ScanCompletedSummary },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanCompletedSummary {
    candidate_count: u32,
    estimated_total_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    unique_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unique_bytes_partial: Option<bool>,
    scanned_dirs: u32,
    skipped_dirs: u32,
    exact: bool,
    elapsed_ms: u64,
}

fn run_scan() -> Result<(), CliFailure> {
    let target_dir = arg(2)?
        .ok_or_else(|| CliFailure::invalid_input("scan requires a target directory argument"))?;

    let (config, selection_policy, exact, json_stream, limits) = match read_stdin_if_present()? {
        Some(input) => {
            let options: ScanStdinOptions = serde_json::from_str(&input).map_err(|err| {
                CliFailure::invalid_input(format!(
                    "failed to parse scan options JSON from stdin: {err}"
                ))
            })?;
            (
                options.config,
                options.selection_policy,
                options.exact,
                options.json_stream,
                options.limits,
            )
        }
        None => (
            default_sweep_config(),
            SelectionPolicy::default(),
            false,
            false,
            sweep_types::ScanLimits::default(),
        ),
    };

    // The JS side rejects patterns past this length at config load; the engine
    // re-checks because stdin JSON is itself an untrusted boundary - nothing
    // stops a caller from feeding a megabyte glob straight to the walk.
    const MAX_PATTERN_LENGTH: usize = 128;
    for pattern in config.patterns.iter().chain(config.ignore.iter()) {
        if pattern.chars().count() > MAX_PATTERN_LENGTH {
            return Err(CliFailure {
                code: EXIT_GUARDRAIL,
                message: format!(
                    "pattern exceeds {MAX_PATTERN_LENGTH} characters: {:?}…",
                    pattern.chars().take(64).collect::<String>()
                ),
            });
        }
    }

    let target_utf8 = Utf8Path::new(&target_dir);

    if json_stream {
        let target_identity = std::fs::symlink_metadata(&target_dir)
            .ok()
            .and_then(|meta| {
                sweep_fs::file_identity(std::path::Path::new(&target_dir), &meta)
                    .ok()
                    .flatten()
            })
            .map(sweep_fs::FileIdentity::snapshot);
        write_json_line(&ScanStreamEvent::ScanStarted {
            target_identity,
            target_dir: target_dir.clone(),
        })
        .map_err(CliFailure::failure)?;

        let emitter = StreamEmitter::default();
        let sized = AtomicUsize::new(0);
        // Last walk snapshot. Sizing outlives the walk, so sized completions
        // re-emit it with a fresh count; otherwise the meter would freeze at
        // the last walk value until the terminal flush.
        let last_walk = std::sync::Mutex::new(None::<(u32, u32, u32, Option<String>)>);
        let on_entry = |candidate: ScanCandidate| emitter.emit_found(candidate);
        let on_entry_sized = |candidate: ScanCandidate| {
            let count = sized.fetch_add(1, Ordering::Relaxed) + 1;
            if let Some((dirs, found, skipped, dir)) =
                last_walk.lock().unwrap_or_else(|p| p.into_inner()).clone()
            {
                emitter.emit_progress(dirs, found, skipped, dir, count as u32);
            }
            emitter.emit_updated(candidate);
        };
        let on_progress = |scanned_dirs: u32, found: u32, skipped_dirs: u32, dir: &Utf8Path| {
            // Report the dir relative to the scan root ("." for the root
            // itself) so consumers show "scanning x/" not an absolute path.
            let current_dir = dir
                .strip_prefix(target_utf8)
                .ok()
                .map(|rel| {
                    if rel.as_str().is_empty() {
                        "."
                    } else {
                        rel.as_str()
                    }
                })
                .map(str::to_owned);
            *last_walk.lock().unwrap_or_else(|p| p.into_inner()) =
                Some((scanned_dirs, found, skipped_dirs, current_dir.clone()));
            emitter.emit_progress(
                scanned_dirs,
                found,
                skipped_dirs,
                current_dir,
                sized.load(Ordering::Relaxed) as u32,
            );
        };

        let hooks = ScanHooks {
            on_entry: Some(&on_entry),
            on_entry_sized: Some(&on_entry_sized),
            on_progress: Some(&on_progress),
        };

        let scan_started_at = std::time::Instant::now();
        let plan = std::thread::scope(|scope| {
            let (stop, receiver) = std::sync::mpsc::channel::<()>();
            let emitter_ref = &emitter;
            scope.spawn(move || {
                while matches!(
                    receiver.recv_timeout(EMIT_FLUSH_INTERVAL),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                ) {
                    emitter_ref.flush_if_due();
                }
            });
            let plan = scan_to_plan_with_sweep_config(
                target_utf8,
                &config,
                &selection_policy,
                ScanOptions {
                    exact,
                    hooks,
                    limits,
                },
            );
            // Drop wakes the timer immediately on success or failure. A
            // pending sparse update does not require another discovery or
            // completed size job to reach stdout.
            drop(stop);
            plan
        })
        .map_err(CliFailure::from)?;

        // Drain pending candidates before the terminal event so completed
        // stays last on the wire.
        emitter.finish();
        if let Some(err) = emitter.into_error() {
            return Err(CliFailure::failure(err));
        }

        write_json_line(&ScanStreamEvent::ScanCompleted {
            summary: ScanCompletedSummary {
                elapsed_ms: scan_started_at.elapsed().as_millis() as u64,
                candidate_count: plan.summary.candidate_count,
                estimated_total_bytes: plan.summary.estimated_total_bytes,
                unique_total_bytes: plan.summary.unique_total_bytes,
                unique_bytes_partial: plan.summary.unique_bytes_partial,
                scanned_dirs: plan.summary.scanned_dirs,
                skipped_dirs: plan.summary.skipped_dirs,
                exact: plan.summary.exact,
            },
        })
        .map_err(CliFailure::failure)?;

        return Ok(());
    }

    let plan = scan_to_plan_with_sweep_config(
        target_utf8,
        &config,
        &selection_policy,
        ScanOptions {
            exact,
            hooks: ScanHooks::default(),
            limits,
        },
    )
    .map_err(CliFailure::from)?;
    write_json_stdout(&plan)
}

struct StreamEmitter<W: Write = io::Stdout> {
    error: Mutex<Option<String>>,
    state: Mutex<EmitterState<W>>,
}

/// Pending stream output. Found and updated candidates accumulate into
/// batches; progress events coalesce to the latest. A flush writes the batch
/// lines then flushes the `BufWriter`, so each flush is one syscall burst.
struct EmitterState<W: Write> {
    out: io::BufWriter<W>,
    found: Vec<ScanCandidate>,
    updated: Vec<ScanCandidate>,
    progress: Option<(u32, u32, u32, Option<String>, u32)>,
    /// Estimated serialized bytes of the pending found+updated batches.
    pending_bytes: usize,
    last_flush: std::time::Instant,
    flushed_once: bool,
}

/// Flush once this many candidates are pending - bounds latency when the
/// walk outpaces the progress heartbeat.
const EMIT_BATCH_AT: usize = 64;
/// The host caps one event line at 4 MB (`MAX_EVENT_LINE`). 64 candidates
/// with near-maximal paths could exceed that and get the engine killed
/// mid-scan, so batches also flush on a byte budget well under the cap.
const EMIT_BATCH_BYTES: usize = 1024 * 1024;

/// Exact serialized size of one candidate. An estimate that counts raw
/// string lengths undercounts escape-heavy names (a `"` costs 2 wire bytes,
/// a C0 control 6) and a full batch could sail past the host's per-line cap
/// while the estimate stayed green. The extra serialize per candidate is
/// microseconds against a flush that syscalls anyway.
fn candidate_wire_bytes(candidate: &ScanCandidate) -> usize {
    serde_json::to_string(candidate)
        .map(|s| s.len() + 1)
        .unwrap_or_else(|_| {
            // Serialization can't fail in practice; fall back to a safe upper
            // bound (8x escaping) rather than zero if it ever does.
            8 * (candidate.id.len()
                + candidate.entry.path.len()
                + candidate.entry.name.len()
                + candidate.kind.len()
                + candidate.reasons.iter().map(|r| r.len()).sum::<usize>())
                + 256
        })
}
/// Flush at most this often on progress heartbeats. The TUI coalesces into
/// 60ms windows, so a faster cadence only buys syscalls, not freshness.
const EMIT_FLUSH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(16);

impl Default for StreamEmitter {
    fn default() -> Self {
        Self::new(io::BufWriter::with_capacity(64 * 1024, io::stdout()))
    }
}

impl<W: Write> StreamEmitter<W> {
    fn new(out: io::BufWriter<W>) -> Self {
        Self {
            error: Mutex::new(None),
            state: Mutex::new(EmitterState {
                out,
                found: Vec::new(),
                updated: Vec::new(),
                progress: None,
                pending_bytes: 0,
                last_flush: std::time::Instant::now(),
                flushed_once: false,
            }),
        }
    }

    fn emit_found(&self, candidate: ScanCandidate) {
        let bytes = candidate_wire_bytes(&candidate);
        self.push(|state| {
            state.pending_bytes += bytes;
            state.found.push(candidate);
        });
    }

    fn emit_updated(&self, candidate: ScanCandidate) {
        let bytes = candidate_wire_bytes(&candidate);
        self.push(|state| {
            state.pending_bytes += bytes;
            state.updated.push(candidate);
        });
    }

    fn flush_if_due(&self) {
        if self.has_error() {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.last_flush.elapsed() >= EMIT_FLUSH_INTERVAL
            && (!state.found.is_empty() || !state.updated.is_empty() || state.progress.is_some())
        {
            self.flush_locked(&mut state);
        }
    }

    /// Progress is the heartbeat: store the latest snapshot and flush if the
    /// cadence window elapsed, so pending candidates ride each flush "time to
    /// time" without a syscall per directory.
    fn emit_progress(
        &self,
        scanned_dirs: u32,
        found: u32,
        skipped_dirs: u32,
        current_dir: Option<String>,
        sized_count: u32,
    ) {
        if self.has_error() {
            return;
        }
        let mut state = match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.progress = Some((scanned_dirs, found, skipped_dirs, current_dir, sized_count));
        if state.last_flush.elapsed() >= EMIT_FLUSH_INTERVAL {
            self.flush_locked(&mut state);
        }
    }

    fn push(&self, f: impl FnOnce(&mut EmitterState<W>)) {
        if self.has_error() {
            return;
        }
        let mut state = match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        f(&mut state);
        // The very first candidates flush immediately so time-to-first-row is
        // instant; afterwards batches accumulate to the size/cadence bounds.
        // The cadence check also lives here (not only on progress heartbeats):
        // once the walk ends, sizing tails produce no progress events, and
        // without this a sparse tail would sit buffered until 64 pending or
        // scan end (plan A09).
        if !state.flushed_once
            || state.found.len() + state.updated.len() >= EMIT_BATCH_AT
            || state.pending_bytes >= EMIT_BATCH_BYTES
            || state.last_flush.elapsed() >= EMIT_FLUSH_INTERVAL
        {
            self.flush_locked(&mut state);
        }
    }

    /// Write pending events and flush the buffer before the caller emits the
    /// terminal `scan_completed` line.
    fn finish(&self) {
        if self.has_error() {
            return;
        }
        let mut state = match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        self.flush_locked(&mut state);
    }

    /// Found batches always precede updated batches within a flush: a
    /// candidate's found event is enqueued before its own update can be, so
    /// stream order preserves the found-then-updated invariant.
    fn flush_locked(&self, state: &mut EmitterState<W>) {
        let result = (|| -> Result<(), String> {
            state.pending_bytes = 0;
            if !state.found.is_empty() {
                let event = ScanStreamEvent::CandidatesFound {
                    candidates: std::mem::take(&mut state.found),
                };
                write_json_line_to(&event, &mut state.out)?;
            }
            if !state.updated.is_empty() {
                let event = ScanStreamEvent::CandidatesUpdated {
                    candidates: std::mem::take(&mut state.updated),
                };
                write_json_line_to(&event, &mut state.out)?;
            }
            if let Some((scanned_dirs, found, skipped_dirs, current_dir, sized_count)) =
                state.progress.take()
            {
                write_json_line_to(
                    &ScanStreamEvent::ScanProgress {
                        scanned_dirs,
                        found,
                        skipped_dirs,
                        sized_count,
                        current_dir,
                    },
                    &mut state.out,
                )?;
            }
            state
                .out
                .flush()
                .map_err(|err| format!("failed to flush stdout: {err}"))?;
            Ok(())
        })();
        if let Err(err) = result {
            self.set_error(err);
        }
        state.last_flush = std::time::Instant::now();
        state.flushed_once = true;
    }

    fn has_error(&self) -> bool {
        self.error
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(true)
    }

    fn set_error(&self, err: String) {
        if let Ok(mut guard) = self.error.lock() {
            *guard = Some(err);
        }
    }

    fn into_error(self) -> Option<String> {
        self.error
            .into_inner()
            .unwrap_or_else(|err| err.into_inner())
    }
}

fn default_sweep_config() -> SweepConfig {
    SweepConfig {
        patterns: sweep_fs::default_patterns(),
        disabled_patterns: Vec::new(),
        // Parity with DEFAULT_CONFIG.ignore in config.ts: sweep's own trash
        // dirs must never surface as candidates on a bare engine scan.
        ignore: vec![".sweep-trash-*".to_owned()],
        max_size_gb: None,
        depth: -1,
    }
}

/// Same bound as the JS plan-file cap (64 MB) - far past any legitimate
/// ScanPlan, and a runaway writer can't pin the engine in an unbounded read.
/// +1 byte is the oversize probe: read_to_end alone can't tell a truncated
/// stream from one exactly at the cap.
const MAX_STDIN_BYTES: u64 = 64 * 1024 * 1024;

/// Ok(None) means no stdin was piped; errors propagate - a failed or oversized
/// read must not silently fall back to default options (user `ignore` patterns
/// would be dropped, scanning things the config excluded).
fn read_stdin_if_present() -> Result<Option<String>, CliFailure> {
    if io::stdin().is_terminal() {
        return Ok(None);
    }

    let mut buf = Vec::new();
    io::stdin()
        .take(MAX_STDIN_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|err| CliFailure::failure(format!("failed to read stdin: {err}")))?;

    if buf.is_empty() {
        return Ok(None);
    }
    if buf.len() as u64 > MAX_STDIN_BYTES {
        return Err(CliFailure::invalid_input(format!(
            "stdin exceeds the {MAX_STDIN_BYTES}-byte limit"
        )));
    }
    let input = String::from_utf8(buf).map_err(|err| {
        CliFailure::invalid_input(format!("stdin is not valid UTF-8 JSON input: {err}"))
    })?;
    if input.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(input))
}

fn run_apply() -> Result<(), CliFailure> {
    // arg(), not env::args(): args() panics on non-UTF-8 argv - a mangled
    // argument must produce an invalid_input error, not an abort.
    let mode = arg(2)?;
    let hosted_control = matches!(
        mode.as_deref(),
        Some("--json-control") | Some("--json-control-worker")
    ) && std::env::var("SWEEP_HOST_LIVENESS_REQUIRED")
        .ok()
        .as_deref()
        == Some("1");
    install_apply_control(hosted_control)?;
    if mode.as_deref() == Some("--json-control") {
        return run_apply_controlled();
    }
    if mode.as_deref() == Some("--json-control-worker") {
        return run_apply_controlled_inner();
    }

    let input = read_stdin_if_present()?.ok_or_else(|| {
        CliFailure::invalid_input("apply requires a ScanPlan JSON document on stdin")
    })?;

    let plan: ScanPlan = serde_json::from_str(&input).map_err(|err| {
        CliFailure::invalid_input(format!("failed to parse ScanPlan JSON: {err}"))
    })?;

    let report: ApplyReport =
        apply_plan_controlled_with_limit(&plan, &APPLY_CANCELLED, &mut |_| {}, &mut |_| {}, None)
            .map_err(CliFailure::from)?;
    write_json_stdout(&report)?;
    if report.interrupted == Some(true) {
        return Err(CliFailure {
            code: EXIT_ABORTED,
            message: "apply interrupted; see outcome report".to_owned(),
        });
    }
    Ok(())
}

/// One-shot process: the detached stdin reader lives until main exits. Never
/// join a reader waiting for an open host pipe after the final report.
// One controlled apply per CLI process. Static lifetime also lets the Windows
// console callback signal cancellation without pointers, allocation or locks.
static APPLY_CANCELLED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn unix_apply_signal(_signal: libc::c_int) {
    APPLY_CANCELLED.store(true, Ordering::Release);
}

fn install_apply_control(hosted_control: bool) -> Result<(), CliFailure> {
    #[cfg(unix)]
    {
        // SAFETY: zero is a valid initial sigaction representation on the
        // supported Unix targets. Its mask is initialized by sigemptyset.
        let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
        action.sa_sigaction = unix_apply_signal as *const () as usize;
        action.sa_flags = libc::SA_RESTART;
        // SAFETY: callback has the signal ABI and static lifetime; it only
        // stores a lock-free boolean. Pointers reference live initialized
        // storage. No borrowed pointers, allocation, locks or unwinding.
        let mut failed = unsafe {
            libc::sigemptyset(&mut action.sa_mask) != 0
                || libc::sigaction(libc::SIGINT, &action, std::ptr::null_mut()) != 0
        };
        if !hosted_control {
            // Non-hosted controlled apply and direct apply still use SIGTERM
            // as cooperative cancellation.
            failed = failed
                || unsafe { libc::sigaction(libc::SIGTERM, &action, std::ptr::null_mut()) != 0 };
        } else {
            // Hosted controlled apply uses the NDJSON channel for graceful
            // cancellation. Restore SIGTERM's default explicitly because an
            // ignored disposition would otherwise survive exec. SIGTERM must
            // remain a fatal hard stop alongside parent death or pipe loss.
            // SAFETY: SIG_DFL is a valid constant disposition for SIGTERM and
            // affects only this controlled apply process.
            failed =
                failed || unsafe { libc::signal(libc::SIGTERM, libc::SIG_DFL) } == libc::SIG_ERR;
        }
        if failed {
            return Err(CliFailure::failure(format!(
                "cannot install apply cancellation: {}",
                io::Error::last_os_error()
            )));
        }
    }
    #[cfg(windows)]
    {
        let _ = hosted_control;
        install_console_control()?;
    }
    Ok(())
}

#[cfg(windows)]
unsafe extern "system" fn console_control(event: u32) -> windows_sys::core::BOOL {
    use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_C_EVENT};
    if event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT {
        APPLY_CANCELLED.store(true, Ordering::Release);
        return 1;
    }
    0
}

#[cfg(windows)]
fn install_console_control() -> Result<(), CliFailure> {
    use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;
    // SAFETY: callback has the documented ABI and static lifetime. It touches
    // only a static atomic, never unwinds, and retains no borrowed data.
    if unsafe { SetConsoleCtrlHandler(Some(console_control), 1) } != 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // Headless processes have no console and cannot receive console events.
    if error.raw_os_error() == Some(6) {
        return Ok(());
    }
    Err(CliFailure::failure(format!(
        "cannot install console cancellation: {error}"
    )))
}

#[cfg(unix)]
fn install_hosted_terminal_signal_dispositions() -> Result<(), CliFailure> {
    if std::env::var("SWEEP_HOST_LIVENESS_REQUIRED")
        .ok()
        .as_deref()
        != Some("1")
    {
        return Ok(());
    }
    // Hosted controlled apply shares the host's terminal process group so
    // Ctrl+Z stops host and engine atomically. Terminal-generated keyboard
    // interrupts must still not kill the engine before the host can send the
    // explicit cancel and consume the authoritative report. The host-bound
    // liveness guard remains the fail-stop backstop if the host itself dies.
    for signal in [libc::SIGINT, libc::SIGQUIT, libc::SIGHUP] {
        // SAFETY: SIG_IGN is a valid constant disposition for these catchable
        // signals and applies only to this controlled apply process.
        if unsafe { libc::signal(signal, libc::SIG_IGN) } == libc::SIG_ERR {
            return Err(CliFailure::failure(format!(
                "cannot install controlled-apply terminal signal disposition: {}",
                io::Error::last_os_error()
            )));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn host_liveness_exit() -> ! {
    // The host that owns consent is gone. Do not flush, destruct, or finish
    // the current removal; the journal's missing terminal receipt is the
    // correct unknown outcome for this apply.
    unsafe { libc::_exit(70) }
}

#[cfg(target_os = "linux")]
fn install_parent_death_signal() -> Result<(), CliFailure> {
    let expected_parent = std::env::var("SWEEP_HOST_PID")
        .ok()
        .and_then(|raw| raw.parse::<libc::pid_t>().ok())
        .unwrap_or_else(|| unsafe { libc::getppid() });
    // SAFETY: PR_SET_PDEATHSIG only changes this process's parent-death
    // signal. SIGKILL is intentional: a dead host cannot consume a graceful
    // report, and deletion must not continue merely to finish a large tree.
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) } != 0 {
        return Err(CliFailure::failure(format!(
            "cannot install parent-death containment: {}",
            io::Error::last_os_error()
        )));
    }
    // Close the fork/exec race explicitly. The pipe guard is the fallback for
    // reparenting edge cases, but in the hosted protocol the original parent
    // pid is known and must still be this process's parent here.
    if unsafe { libc::getppid() } != expected_parent {
        host_liveness_exit();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn install_parent_exit_monitor() -> Result<(), CliFailure> {
    // kqueue gives prompt parent-exit notification on macOS, which has no
    // PR_SET_PDEATHSIG. The liveness pipe below remains authoritative if this
    // monitor cannot be installed by a future sandbox; installation failure
    // itself is fail-closed for hosted apply. Like the Linux parent-death
    // setup, compare against the authorizing host before registering: if that
    // host already exited, getppid() is only the replacement parent.
    let expected_parent = std::env::var("SWEEP_HOST_PID")
        .ok()
        .and_then(|raw| raw.parse::<libc::pid_t>().ok())
        .unwrap_or_else(|| unsafe { libc::getppid() });
    if unsafe { libc::getppid() } != expected_parent {
        host_liveness_exit();
    }
    let parent = expected_parent as libc::uintptr_t;
    let queue = unsafe { libc::kqueue() };
    if queue < 0 {
        return Err(CliFailure::failure(format!(
            "cannot create parent-death monitor: {}",
            io::Error::last_os_error()
        )));
    }
    // SAFETY: zero is a valid kevent representation; every field used by
    // EVFILT_PROC registration is overwritten below.
    let mut change: libc::kevent = unsafe { std::mem::zeroed() };
    change.ident = parent;
    change.filter = libc::EVFILT_PROC;
    change.flags = libc::EV_ADD | libc::EV_ONESHOT;
    change.fflags = libc::NOTE_EXIT;
    // SAFETY: change points to one initialized kevent and no event list is
    // supplied because nevents is zero.
    if unsafe { libc::kevent(queue, &change, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
        let error = io::Error::last_os_error();
        unsafe { libc::close(queue) };
        if error.raw_os_error() == Some(libc::ESRCH) {
            host_liveness_exit();
        }
        return Err(CliFailure::failure(format!(
            "cannot register parent-death monitor: {error}"
        )));
    }
    std::thread::Builder::new()
        .name("sweep-parent-exit".to_owned())
        .spawn(move || {
            // SAFETY: zero is a valid output kevent; kevent initializes it
            // before reporting one event.
            let mut event: libc::kevent = unsafe { std::mem::zeroed() };
            loop {
                // SAFETY: queue is owned by this monitor and event points to
                // one writable kevent. A null timeout waits indefinitely.
                let count = unsafe {
                    libc::kevent(queue, std::ptr::null(), 0, &mut event, 1, std::ptr::null())
                };
                if count > 0 {
                    host_liveness_exit();
                }
                if count < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                    host_liveness_exit();
                }
            }
        })
        .map_err(|error| {
            unsafe { libc::close(queue) };
            CliFailure::failure(format!("cannot start parent-death monitor: {error}"))
        })?;
    Ok(())
}

#[cfg(unix)]
fn install_host_liveness_guard() -> Result<(), CliFailure> {
    #[cfg(target_os = "linux")]
    install_parent_death_signal()?;
    #[cfg(target_os = "macos")]
    install_parent_exit_monitor()?;

    let required = std::env::var("SWEEP_HOST_LIVENESS_REQUIRED")
        .ok()
        .as_deref()
        == Some("1");
    let raw = std::env::var("SWEEP_HOST_LIVENESS_FD").ok();
    let Some(raw) = raw else {
        if required {
            return Err(CliFailure::failure(
                "hosted apply requires a host-liveness pipe",
            ));
        }
        return Ok(());
    };
    let fd = raw
        .parse::<libc::c_int>()
        .ok()
        .filter(|fd| (0..=1024).contains(fd));
    let Some(fd) = fd else {
        return Err(CliFailure::failure(
            "hosted apply host-liveness fd is invalid",
        ));
    };
    // SAFETY: F_GETFD only inspects the descriptor number. EBADF means the
    // host protocol was not established and deletion must not begin.
    if unsafe { libc::fcntl(fd, libc::F_GETFD) } < 0 {
        return Err(CliFailure::failure(format!(
            "hosted apply host-liveness fd {fd} is not open: {}",
            io::Error::last_os_error()
        )));
    }
    std::thread::Builder::new()
        .name("sweep-host-liveness".to_owned())
        .spawn(move || {
            let mut byte = 0u8;
            loop {
                // SAFETY: byte is writable for one byte and fd was validated
                // before spawning. The host never writes: EOF, data, or a
                // persistent read error all mean the silence contract is gone.
                let n = unsafe { libc::read(fd, &mut byte as *mut u8 as *mut libc::c_void, 1) };
                if n == 1 || n == 0 {
                    host_liveness_exit();
                }
                if n < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                    host_liveness_exit();
                }
            }
        })
        .map_err(|error| {
            CliFailure::failure(format!("cannot start host-liveness monitor: {error}"))
        })?;
    Ok(())
}

fn run_apply_controlled() -> Result<(), CliFailure> {
    #[cfg(unix)]
    {
        install_hosted_terminal_signal_dispositions()?;
        install_host_liveness_guard()?;
        run_apply_controlled_inner()
    }
    #[cfg(windows)]
    {
        run_apply_controlled_supervisor()
    }
}

#[cfg(windows)]
fn run_apply_controlled_supervisor() -> Result<(), CliFailure> {
    use std::process::{Command, Stdio};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE,
    };

    // Windows has no parent-death signal. The destructive worker is assigned
    // to a kill-on-close job owned by this direct child supervisor: supervisor
    // death closes the job, and host stdin loss makes the supervisor terminate
    // it explicitly. Neither path lets deletion continue detached.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(CliFailure::failure(format!(
            "cannot create apply containment job: {}",
            io::Error::last_os_error()
        )));
    }
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: job is a live job handle; limits points at a correctly sized
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION for the extended class.
    if unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        let error = io::Error::last_os_error();
        unsafe { CloseHandle(job) };
        return Err(CliFailure::failure(format!(
            "cannot configure apply containment job: {error}"
        )));
    }

    let exe = std::env::current_exe()
        .map_err(|error| CliFailure::failure(format!("cannot locate apply worker: {error}")))?;
    let mut worker = Command::new(exe)
        .args(["apply", "--json-control-worker"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            unsafe { CloseHandle(job) };
            CliFailure::failure(format!("cannot start apply worker: {error}"))
        })?;
    let worker_handle = unsafe {
        OpenProcess(
            PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            worker.id(),
        )
    };
    if worker_handle.is_null() {
        let error = io::Error::last_os_error();
        let _ = worker.kill();
        unsafe { CloseHandle(job) };
        return Err(CliFailure::failure(format!(
            "cannot inspect apply worker: {error}"
        )));
    }
    // SAFETY: both handles are live. Input is not forwarded until assignment
    // succeeds, so the worker cannot cross the destructive boundary first.
    if unsafe { AssignProcessToJobObject(job, worker_handle) } == 0 {
        let error = io::Error::last_os_error();
        let _ = worker.kill();
        unsafe {
            CloseHandle(worker_handle);
            CloseHandle(job);
        }
        return Err(CliFailure::failure(format!(
            "cannot contain apply worker in a kill-on-close job: {error}"
        )));
    }

    let mut worker_stdin = worker
        .stdin
        .take()
        .ok_or_else(|| CliFailure::failure("apply worker stdin was unavailable"))?;
    let mut worker_stdout = worker
        .stdout
        .take()
        .ok_or_else(|| CliFailure::failure("apply worker stdout was unavailable"))?;
    let mut worker_stderr = worker
        .stderr
        .take()
        .ok_or_else(|| CliFailure::failure("apply worker stderr was unavailable"))?;

    std::thread::spawn(move || {
        let mut stderr = io::stderr().lock();
        let mut buffer = [0u8; 8192];
        loop {
            match worker_stderr.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if stderr.write_all(&buffer[..n]).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let host_lost = std::sync::Arc::new(AtomicBool::new(false));
    let input_host_lost = std::sync::Arc::clone(&host_lost);
    let job_address = job as usize;
    std::thread::spawn(move || {
        let required = std::env::var("SWEEP_HOST_LIVENESS_REQUIRED")
            .ok()
            .as_deref()
            == Some("1");
        let lose_host = || {
            input_host_lost.store(required, Ordering::Release);
            if required {
                // The stdout copy may be blocked while a large candidate is
                // being removed. The input watcher itself must terminate the
                // job; host death cannot wait for the worker's next event.
                // SAFETY: job_address is the live job owned by this process;
                // terminating it repeatedly is safe while the handle is open.
                unsafe {
                    TerminateJobObject(job_address as windows_sys::Win32::Foundation::HANDLE, 70)
                };
            }
        };
        let mut input = BufReader::new(io::stdin());
        let mut line = Vec::new();
        for fixed in 0..2 {
            line.clear();
            let limit = if fixed == 0 {
                MAX_STDIN_BYTES + 1
            } else {
                1025
            };
            let read = input.by_ref().take(limit).read_until(b'\n', &mut line);
            if !matches!(read, Ok(n) if n > 0)
                || line.len() as u64 > MAX_STDIN_BYTES
                || (fixed == 1 && line.len() > 1024)
                || worker_stdin.write_all(&line).is_err()
            {
                lose_host();
                return;
            }
        }
        let mut forwarded_cancel = false;
        loop {
            line.clear();
            match input.by_ref().take(1025).read_until(b'\n', &mut line) {
                Ok(0) => {
                    // Legacy direct control treated EOF as cancel. Hosted apply
                    // never does: the hosted host keeps stdin open even after
                    // cancel, so EOF is always host death or control loss.
                    lose_host();
                    return;
                }
                Ok(_) => {
                    if line.len() > 1024
                        || line.last() != Some(&b'\n')
                        || line
                            != br#"{"type":"cancel"}
"# {
                        lose_host();
                        return;
                    }
                    if !forwarded_cancel {
                        forwarded_cancel = true;
                        // A broken worker pipe means the worker already exited
                        // or crashed; it is not evidence that the host died.
                        // Never discard a completed worker report because a
                        // late cancel could not be written to that pipe.
                        let _ = worker_stdin.write_all(&line);
                    }
                    if !required {
                        // Direct legacy control may close stdin after cancel.
                        // Dropping the forwarding pipe preserves that graceful
                        // cancellation EOF for the worker.
                        return;
                    }
                    // Hosted cancellation is not the end of host liveness
                    // monitoring. Keep reading until the worker exits: a host
                    // killed while in-flight cancellation cleanup runs still
                    // closes this control pipe and must terminate the job.
                }
                Err(_) => {
                    lose_host();
                    return;
                }
            }
        }
    });

    let mut output = io::stdout().lock();
    let mut copy_failed = false;
    let mut buffer = [0u8; 16384];
    loop {
        if host_lost.load(Ordering::Acquire) {
            unsafe { TerminateJobObject(job, 70) };
            copy_failed = true;
            break;
        }
        match worker_stdout.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => {
                if output.write_all(&buffer[..n]).is_err() || output.flush().is_err() {
                    unsafe { TerminateJobObject(job, 70) };
                    copy_failed = true;
                    break;
                }
            }
            Err(_) => {
                unsafe { TerminateJobObject(job, 70) };
                copy_failed = true;
                break;
            }
        }
    }
    if copy_failed {
        let _ = worker.kill();
        let _ = worker.wait();
        unsafe {
            CloseHandle(worker_handle);
            CloseHandle(job);
        }
        std::process::exit(70);
    }
    let status = worker
        .wait()
        .map_err(|error| CliFailure::failure(format!("cannot wait for apply worker: {error}")))?;
    unsafe {
        CloseHandle(worker_handle);
        CloseHandle(job);
    }
    std::process::exit(status.code().unwrap_or(70));
}

fn run_apply_controlled_inner() -> Result<(), CliFailure> {
    let mut reader = BufReader::new(io::stdin());
    let mut line = Vec::new();
    reader
        .by_ref()
        .take(MAX_STDIN_BYTES + 1)
        .read_until(b'\n', &mut line)
        .map_err(|e| CliFailure::invalid_input(e.to_string()))?;
    if line.len() as u64 > MAX_STDIN_BYTES || line.last() != Some(&b'\n') {
        return Err(CliFailure::invalid_input(
            "apply control requires a bounded plan line",
        ));
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Request {
        plan: ScanPlan,
        max_size_bytes: Option<u64>,
        #[serde(default)]
        preflight_progress: bool,
        #[serde(default)]
        removal_progress: bool,
    }
    let request: Request = serde_json::from_slice(&line)
        .map_err(|e| CliFailure::invalid_input(format!("invalid plan: {e}")))?;
    // Establish the control stream explicitly. A closed/malformed initial
    // channel must fail before any filesystem operation can start.
    let mut start = Vec::new();
    reader
        .by_ref()
        .take(1025)
        .read_until(b'\n', &mut start)
        .map_err(|e| CliFailure::invalid_input(e.to_string()))?;
    if start.len() > 1024
        || start.last() != Some(&b'\n')
        || serde_json::from_slice::<serde_json::Value>(&start).ok()
            != Some(serde_json::json!({"type":"start"}))
    {
        return Err(CliFailure::invalid_input(
            "apply control requires a start message",
        ));
    }
    let cancelled = &APPLY_CANCELLED;
    let control = cancelled;
    std::thread::spawn(move || {
        let mut request = Vec::new();
        // EOF, invalid control, or cancellation all stop further scheduling.
        let _ = reader.take(1025).read_until(b'\n', &mut request);
        control.store(true, Ordering::Release);
    });
    let mut last_activity_at = std::time::Instant::now();
    let mut deleted_candidates = 0u64;
    let report = apply_plan_controlled_with_activity(
        &request.plan,
        cancelled,
        &mut |id| {
            if write_json_line(&serde_json::json!({"type":"apply_begin", "candidateId":id}))
                .is_err()
            {
                cancelled.store(true, Ordering::Release);
            }
        },
        &mut |id| {
            if write_json_line(&serde_json::json!({"type":"apply_deleted", "candidateId":id}))
                .is_err()
            {
                cancelled.store(true, Ordering::Release);
            }
            deleted_candidates = deleted_candidates.saturating_add(1);
            fault_injection_pause_after_deleted(deleted_candidates);
        },
        request.max_size_bytes,
        &mut |id, completed, total| {
            if request.preflight_progress && write_json_line(&serde_json::json!({"type":"apply_preparing", "candidateId": id, "completed": completed, "total": total})).is_err() {
                cancelled.store(true, Ordering::Release);
            }
        },
        &mut |id, removed_entries| {
            if request.removal_progress
                && (removed_entries == 1
                    || last_activity_at.elapsed() >= std::time::Duration::from_millis(100))
            {
                last_activity_at = std::time::Instant::now();
                if write_json_line(&serde_json::json!({"type":"apply_activity", "candidateId":id, "removedEntries":removed_entries})).is_err() {
                    cancelled.store(true, Ordering::Release);
                }
            }
        },
    );
    let report = match report {
        Ok(report) => report,
        Err(error) => {
            // These errors are returned only by fresh-size preflight, before
            // any apply_begin or removal. This explicit refusal is not a
            // substitute for a final report after an interrupted mutation.
            let code = match &error {
                EngineError::Guardrail(sweep_errors::GuardrailError::SizeLimitExceeded {
                    ..
                }) => Some("size_limit_exceeded"),
                EngineError::Guardrail(sweep_errors::GuardrailError::CurrentSizeUnavailable {
                    ..
                }) => Some("current_size_unavailable"),
                _ => None,
            };
            if let Some(code) = code {
                write_json_line(&serde_json::json!({
                    "type": "apply_refused", "code": code, "message": error.to_string(),
                }))
                .map_err(CliFailure::failure)?;
            }
            return Err(CliFailure::from(error));
        }
    };
    write_json_line(&serde_json::json!({"type":"apply_completed", "report": report}))
        .map_err(CliFailure::failure)
}

fn write_json_stdout<T: Serialize>(value: &T) -> Result<(), CliFailure> {
    let json = serde_json::to_string_pretty(value)
        .map_err(|err| CliFailure::failure(format!("failed to serialize JSON: {err}")))?;
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(json.as_bytes())
        .map_err(|err| CliFailure::failure(format!("failed to write stdout: {err}")))?;
    stdout
        .write_all(b"\n")
        .map_err(|err| CliFailure::failure(format!("failed to write stdout newline: {err}")))?;
    Ok(())
}

fn write_json_line<T: Serialize>(value: &T) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    write_json_line_to(value, &mut stdout)
}

fn write_json_line_to<T: Serialize, W: Write>(value: &T, writer: &mut W) -> Result<(), String> {
    let json =
        serde_json::to_string(value).map_err(|err| format!("failed to serialize JSON: {err}"))?;
    writer
        .write_all(json.as_bytes())
        .map_err(|err| format!("failed to write stdout: {err}"))?;
    writer
        .write_all(b"\n")
        .map_err(|err| format!("failed to write stdout newline: {err}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn scope_actions_require_explicit_scope_and_policy() -> Result<(), serde_json::Error> {
        let mut input = serde_json::json!({
            "type":"select_scope", "requestId":1, "generation":"g", "revision":0,
            "selected":true, "includeDangerous":false
        });
        assert!(serde_json::from_value::<super::IndexRequest>(input.clone()).is_err());
        input["scope"] = serde_json::Value::Null;
        let _: super::IndexRequest = serde_json::from_value(input.clone())?;
        input["scope"] = serde_json::json!("");
        let _: super::IndexRequest = serde_json::from_value(input.clone())?;
        input
            .as_object_mut()
            .ok_or_else(|| serde::de::Error::custom("fixture must be an object"))?
            .remove("includeDangerous");
        assert!(serde_json::from_value::<super::IndexRequest>(input).is_err());
        Ok(())
    }

    #[test]
    fn misspelled_scan_limits_are_rejected() -> Result<(), serde_json::Error> {
        let input = serde_json::json!({
            "config": super::default_sweep_config(),
            "selectionPolicy": sweep_types::SelectionPolicy::default(),
            "limts": {"maxCandidates": 1}
        });
        assert!(serde_json::from_value::<super::ScanStdinOptions>(input.clone()).is_err());
        let mut valid = input;
        let fields = valid.as_object_mut().unwrap_or_else(|| panic!("object"));
        let limits = fields.remove("limts").unwrap_or_else(|| panic!("limits"));
        fields.insert("limits".to_owned(), limits);
        let options: super::ScanStdinOptions = serde_json::from_value(valid)?;
        assert_eq!(options.limits.max_candidates, 1);
        Ok(())
    }
    use super::*;
    use sweep_types::{EntryType, RiskTier, ScanEntry};

    fn candidate(name: &str) -> ScanCandidate {
        ScanCandidate {
            entry: ScanEntry {
                identity: None,
                path: format!("/tmp/sweep-emitter/{name}"),
                name: name.to_owned(),
                estimated_bytes: 1,
                unique_bytes: None,
                bytes_known: Some(true),
                modified_ms: None,
                is_symlink: false,
                entry_type: EntryType::Directory,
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

    fn emitter_lines(emitter: &StreamEmitter<Vec<u8>>) -> Vec<String> {
        let state = emitter.state.lock().unwrap_or_else(|p| p.into_inner());
        String::from_utf8_lossy(state.out.get_ref())
            .lines()
            .map(str::to_owned)
            .collect()
    }

    /// Plan A09: once the walk ends there are no progress heartbeats left to
    /// carry a flush, so a sparse sizing tail must still drain updates on the
    /// cadence check inside `push` - not at 64 pending or scan end.
    #[test]
    fn sparse_sizing_tail_flushes_on_cadence_without_progress() {
        let emitter = StreamEmitter::new(io::BufWriter::new(Vec::new()));

        emitter.emit_found(candidate("node_modules"));
        // First batch bypasses buffering for instant time-to-first-row.
        assert_eq!(emitter_lines(&emitter).len(), 1);

        emitter.emit_updated(candidate("node_modules"));
        assert_eq!(
            emitter_lines(&emitter).len(),
            1,
            "update inside the cadence window stays buffered"
        );

        std::thread::sleep(EMIT_FLUSH_INTERVAL + std::time::Duration::from_millis(10));
        emitter.emit_updated(candidate("dist"));
        let lines = emitter_lines(&emitter);
        assert_eq!(
            lines.len(),
            2,
            "cadence-elapsed push must flush without a progress heartbeat, got {lines:?}"
        );
        assert!(lines[1].contains("candidates_updated"));
    }

    #[test]
    fn timer_flushes_an_idle_pending_size_without_another_event() {
        let emitter = StreamEmitter::new(io::BufWriter::new(Vec::new()));
        emitter.emit_found(candidate("node_modules"));
        emitter.emit_updated(candidate("node_modules"));
        assert_eq!(emitter_lines(&emitter).len(), 1);
        {
            let mut state = emitter.state.lock().unwrap_or_else(|p| p.into_inner());
            state.last_flush -= EMIT_FLUSH_INTERVAL;
        }
        emitter.flush_if_due();
        let lines = emitter_lines(&emitter);
        assert_eq!(lines.len(), 2);
        assert!(lines[1].contains("candidates_updated"));
        emitter.flush_if_due();
        assert_eq!(emitter_lines(&emitter).len(), 2);
    }

    /// The wire-byte estimate must measure the escaped form - a raw-len
    /// estimate undercounts quote/backslash/control-heavy names by ~2x.
    #[test]
    fn candidate_wire_bytes_counts_escaped_size_not_raw_len() {
        let hostile = "a\"b\\c\nd".repeat(64);
        let mut escaped = candidate(&hostile);
        escaped.id = hostile.clone();
        escaped.entry.path = format!("/t/{hostile}");
        let exact = serde_json::to_string(&escaped)
            .map(|s| s.len())
            .unwrap_or(0);
        assert!(exact > hostile.len() * 2);
        assert!(candidate_wire_bytes(&escaped) > exact);
    }

    /// The progress event carries `sizedCount` so hosts can draw an honest
    /// sizing meter; without it the only number available was queue coverage,
    /// which reads 100% while work is still in flight.
    #[test]
    fn progress_event_includes_sized_count() {
        let emitter = StreamEmitter::new(io::BufWriter::new(Vec::new()));
        emitter.emit_progress(10, 3, 0, Some("a/b".to_owned()), 1);
        {
            let mut state = emitter.state.lock().unwrap_or_else(|p| p.into_inner());
            state.last_flush -= EMIT_FLUSH_INTERVAL;
        }
        emitter.flush_if_due();
        let lines = emitter_lines(&emitter);
        assert_eq!(lines.len(), 1);
        let event: serde_json::Value = match serde_json::from_str(&lines[0]) {
            Ok(event) => event,
            Err(err) => panic!("emitted line is not valid JSON: {err}"),
        };
        assert_eq!(event["type"], "scan_progress");
        assert_eq!(event["sizedCount"], 1);
        assert_eq!(event["scannedDirs"], 10);
    }
}
