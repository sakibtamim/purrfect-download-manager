use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tauri_plugin_shell::ShellExt;

use crate::bridge::{ensure_file_mode_0600, write_secure_file_0600};

const ARIA2_RESTART_MAX_ATTEMPTS: usize = 3;
const ARIA2_RESTART_WINDOW: Duration = Duration::from_secs(60);
const ARIA2_RESTART_BACKOFF_SECS: [u64; ARIA2_RESTART_MAX_ATTEMPTS] = [1, 2, 4];
const ARIA2_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(unix)]
const TRUSTED_SYSTEM_ARIA2_PATHS: &[&str] = &["/usr/bin/aria2c", "/usr/local/bin/aria2c"];

#[derive(Default)]
struct Aria2LifecycleInner {
    shutdown: bool,
    child: Option<tauri_plugin_shell::process::CommandChild>,
    session_path: Option<PathBuf>,
}

#[derive(Clone, Default)]
pub(crate) struct Aria2Lifecycle(Arc<std::sync::Mutex<Aria2LifecycleInner>>);

impl Aria2Lifecycle {
    pub(crate) fn is_shutdown(&self) -> bool {
        self.0.lock().map(|g| g.shutdown).unwrap_or(true)
    }

    pub(crate) fn set_session_path(&self, path: PathBuf) {
        let mut guard = match self.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.session_path = Some(path);
    }

    pub(crate) fn shutdown_and_kill(&self) {
        let (child, session_path) = match self.0.lock() {
            Ok(mut guard) => {
                guard.shutdown = true;
                (guard.child.take(), guard.session_path.clone())
            }
            Err(poisoned) => {
                let mut guard = poisoned.into_inner();
                guard.shutdown = true;
                (guard.child.take(), guard.session_path.clone())
            }
        };
        if let Some(child) = child {
            let _ = child.kill();
        }
        if let Some(session_path) = session_path {
            ensure_file_mode_0600(&session_path);
        }
    }

    fn spawn_if_not_shutdown<F>(
        &self,
        spawn_fn: F,
    ) -> Result<
        Option<tauri::async_runtime::Receiver<tauri_plugin_shell::process::CommandEvent>>,
        tauri_plugin_shell::Error,
    >
    where
        F: FnOnce() -> Result<
            (
                tauri::async_runtime::Receiver<tauri_plugin_shell::process::CommandEvent>,
                tauri_plugin_shell::process::CommandChild,
            ),
            tauri_plugin_shell::Error,
        >,
    {
        let mut guard = match self.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.shutdown {
            return Ok(None);
        }
        let (rx, child) = spawn_fn()?;
        if let Some(prev) = guard.child.replace(child) {
            let _ = prev.kill();
        }
        Ok(Some(rx))
    }

    fn clear_child(&self) {
        if let Ok(mut guard) = self.0.lock() {
            guard.child = None;
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Aria2BinaryChoice {
    Sidecar,
    System(PathBuf),
    Missing,
}

pub(crate) fn parse_aria2_version(stdout: &str) -> Option<(u32, u32, u32)> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        let Some(idx) = trimmed.to_ascii_lowercase().find("aria2 version ") else {
            continue;
        };
        let rest = trimmed[idx + "aria2 version ".len()..].trim();
        let Some(ver_token) = rest.split_whitespace().next() else {
            continue;
        };
        let mut parts = ver_token.split('.');
        let Some(major_raw) = parts.next() else {
            continue;
        };
        let Ok(major) = major_raw.parse::<u32>() else {
            continue;
        };
        let Some(minor_raw) = parts.next() else {
            continue;
        };
        let Ok(minor) = minor_raw.parse::<u32>() else {
            continue;
        };
        let Some(patch_raw) = parts.next() else {
            continue;
        };
        let patch_digits_end = patch_raw
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(patch_raw.len());
        if patch_digits_end == 0 {
            continue;
        }
        let Ok(patch) = patch_raw[..patch_digits_end].parse::<u32>() else {
            continue;
        };
        return Some((major, minor, patch));
    }
    None
}

fn should_prefer_system_aria2(
    sidecar_version: Option<(u32, u32, u32)>,
    system_version: Option<(u32, u32, u32)>,
) -> bool {
    matches!((sidecar_version, system_version), (Some(side), Some(sys)) if sys > side)
}

#[cfg(unix)]
pub(crate) fn validate_trusted_system_binary(path: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    if !path.is_absolute() {
        return None;
    }
    let _link_meta = fs::symlink_metadata(path).ok()?;
    let canon = fs::canonicalize(path).ok()?;
    let meta = fs::metadata(&canon).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let mode = meta.permissions().mode();
    let euid = unsafe { libc::geteuid() };
    let owner_ok = meta.uid() == 0 || meta.uid() == euid;
    if !owner_ok || (mode & 0o111) == 0 || (mode & 0o022) != 0 {
        return None;
    }
    let parent = canon.parent()?;
    let parent_meta = fs::metadata(parent).ok()?;
    let parent_mode = parent_meta.permissions().mode();
    let parent_owner_ok = parent_meta.uid() == 0 || parent_meta.uid() == euid;
    if !parent_meta.is_dir() || !parent_owner_ok || (parent_mode & 0o022) != 0 {
        return None;
    }
    Some(canon)
}

#[cfg(unix)]
fn resolve_trusted_system_aria2_path() -> Option<PathBuf> {
    TRUSTED_SYSTEM_ARIA2_PATHS
        .iter()
        .find_map(|candidate| validate_trusted_system_binary(Path::new(candidate)))
}

#[cfg(not(unix))]
fn resolve_trusted_system_aria2_path() -> Option<PathBuf> {
    None
}

fn probe_aria2_binary_version(program: &std::ffi::OsStr) -> Option<(u32, u32, u32)> {
    use std::io::Read;
    let mut cmd = std::process::Command::new(program);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut stdout_pipe).take(4096).read_to_end(&mut buf);
        let _ = tx.send(buf);
        // Drain remaining output so verbose children cannot block on a full pipe before exiting.
        let mut sink = [0u8; 4096];
        while let Ok(n) = stdout_pipe.read(&mut sink) {
            if n == 0 {
                break;
            }
        }
    });

    let deadline = Instant::now() + ARIA2_VERSION_PROBE_TIMEOUT;
    let status = loop {
        match child.try_wait().ok()? {
            Some(st) => break st,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    };
    if !status.success() {
        return None;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    let stdout_buf = rx.recv_timeout(remaining).ok()?;
    let stdout = String::from_utf8_lossy(&stdout_buf);
    parse_aria2_version(&stdout)
}

pub(crate) fn select_aria2_binary_from(
    sidecar_path: Option<&Path>,
    trusted_system: Option<&Path>,
    probe_version: impl Fn(&std::ffi::OsStr) -> Option<(u32, u32, u32)>,
) -> Aria2BinaryChoice {
    let Some(sidecar_path) = sidecar_path.filter(|p| crate::sidecars::is_usable_sidecar_binary(p))
    else {
        if let Some(sys_path) = trusted_system {
            log::info!(
                "Bundled pdm-aria2c sidecar is empty/missing; using trusted system aria2c at '{}'",
                sys_path.display()
            );
            return Aria2BinaryChoice::System(sys_path.to_path_buf());
        }
        log::info!(
            "Bundled pdm-aria2c sidecar is empty/missing and no trusted system aria2c was found"
        );
        return Aria2BinaryChoice::Missing;
    };

    let sidecar_ver = probe_version(sidecar_path.as_os_str());
    let Some(side_ver) = sidecar_ver else {
        log::warn!("Failed to parse bundled pdm-aria2c version; failing closed to bundled sidecar");
        return Aria2BinaryChoice::Sidecar;
    };
    let Some(sys_path) = trusted_system else {
        return Aria2BinaryChoice::Sidecar;
    };
    let sys_ver = probe_version(sys_path.as_os_str());
    if should_prefer_system_aria2(Some(side_ver), sys_ver) {
        log::info!(
            "Using newer trusted system aria2c ({:?}) at '{}' over bundled ({:?})",
            sys_ver,
            sys_path.display(),
            side_ver
        );
        Aria2BinaryChoice::System(sys_path.to_path_buf())
    } else {
        Aria2BinaryChoice::Sidecar
    }
}

pub(crate) fn select_aria2_binary() -> Aria2BinaryChoice {
    let trusted_system = resolve_trusted_system_aria2_path();
    let sidecar_path = crate::sidecars::resolve_sidecar_binary_path("pdm-aria2c");
    select_aria2_binary_from(
        sidecar_path.as_deref(),
        trusted_system.as_deref(),
        probe_aria2_binary_version,
    )
}

struct RestartBudget {
    timestamps: VecDeque<Instant>,
    max_restarts: usize,
    window: Duration,
}

impl RestartBudget {
    fn new(max_restarts: usize, window: Duration) -> Self {
        Self {
            timestamps: VecDeque::new(),
            max_restarts,
            window,
        }
    }

    fn prune(&mut self, now: Instant) {
        while let Some(&front) = self.timestamps.front() {
            if now.saturating_duration_since(front) >= self.window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
    }

    fn try_acquire(&mut self, now: Instant) -> Option<(usize, Duration)> {
        self.prune(now);
        if self.timestamps.len() >= self.max_restarts {
            return None;
        }
        let attempt = self.timestamps.len() + 1;
        self.timestamps.push_back(now);
        let backoff_secs = ARIA2_RESTART_BACKOFF_SECS
            .get(attempt - 1)
            .copied()
            .unwrap_or_else(|| *ARIA2_RESTART_BACKOFF_SECS.last().unwrap_or(&4));
        Some((attempt, Duration::from_secs(backoff_secs)))
    }
}

#[cfg(unix)]
fn format_signal_name(sig: i32) -> Option<&'static str> {
    match sig {
        libc::SIGHUP => Some("SIGHUP"),
        libc::SIGINT => Some("SIGINT"),
        libc::SIGQUIT => Some("SIGQUIT"),
        libc::SIGILL => Some("SIGILL"),
        libc::SIGTRAP => Some("SIGTRAP"),
        libc::SIGABRT => Some("SIGABRT"),
        libc::SIGBUS => Some("SIGBUS"),
        libc::SIGFPE => Some("SIGFPE"),
        libc::SIGKILL => Some("SIGKILL"),
        libc::SIGSEGV => Some("SIGSEGV"),
        libc::SIGPIPE => Some("SIGPIPE"),
        libc::SIGTERM => Some("SIGTERM"),
        _ => None,
    }
}

#[cfg(not(unix))]
fn format_signal_name(_sig: i32) -> Option<&'static str> {
    None
}

fn format_exit_log_detail(code: Option<i32>, signal: Option<i32>) -> String {
    if let Some(sig) = signal {
        if let Some(name) = format_signal_name(sig) {
            format!("exit code: {:?}, signal: Some({}) ({})", code, sig, name)
        } else {
            format!("exit code: {:?}, signal: Some({})", code, sig)
        }
    } else {
        format!("exit code: {:?}", code)
    }
}

fn format_exit_short_reason(code: Option<i32>, signal: Option<i32>) -> String {
    if let Some(sig) = signal {
        if let Some(name) = format_signal_name(sig) {
            name.to_string()
        } else {
            format!("signal {}", sig)
        }
    } else if let Some(c) = code {
        format!("exit code {}", c)
    } else {
        "unknown exit".to_string()
    }
}

fn set_aria2_error(error_state: &Aria2ErrorState, msg: Option<String>) {
    if let Ok(mut guard) = error_state.0.lock() {
        *guard = msg;
    }
}

async fn sleep_with_shutdown(duration: Duration, lifecycle: &Aria2Lifecycle) -> bool {
    let lifecycle_clone = lifecycle.clone();
    let step = Duration::from_millis(50);
    let finished = tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + duration;
        loop {
            if lifecycle_clone.is_shutdown() {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return true;
            }
            std::thread::sleep((deadline - now).min(step));
        }
    })
    .await;
    matches!(finished, Ok(true))
}

const ARIA2_CLEARED_PROXY_ENV: &[(&str, &str)] = &[
    ("NO_PROXY", ""),
    ("no_proxy", ""),
    ("HTTP_PROXY", ""),
    ("http_proxy", ""),
    ("HTTPS_PROXY", ""),
    ("https_proxy", ""),
    ("ALL_PROXY", ""),
    ("all_proxy", ""),
];

fn spawn_aria2_process(
    app: &tauri::AppHandle,
    args: &[String],
    binary_choice: &Aria2BinaryChoice,
) -> Result<
    (
        tauri::async_runtime::Receiver<tauri_plugin_shell::process::CommandEvent>,
        tauri_plugin_shell::process::CommandChild,
    ),
    tauri_plugin_shell::Error,
> {
    match binary_choice {
        Aria2BinaryChoice::Sidecar => {
            let sidecar_spawn = app.shell().sidecar("pdm-aria2c").and_then(|cmd| {
                cmd.args(args.iter().map(String::as_str))
                    .envs(ARIA2_CLEARED_PROXY_ENV.iter().copied())
                    .spawn()
            });
            match sidecar_spawn {
                Ok(child) => Ok(child),
                Err(err) => {
                    if let Some(sys_path) = resolve_trusted_system_aria2_path() {
                        log::warn!(
                            "Bundled pdm-aria2c sidecar spawn failed ({}), falling back to trusted system aria2c at '{}'...",
                            err,
                            sys_path.display()
                        );
                        app.shell()
                            .command(sys_path)
                            .args(args.iter().map(String::as_str))
                            .envs(ARIA2_CLEARED_PROXY_ENV.iter().copied())
                            .spawn()
                    } else {
                        Err(err)
                    }
                }
            }
        }
        Aria2BinaryChoice::System(path) => app
            .shell()
            .command(path)
            .args(args.iter().map(String::as_str))
            .envs(ARIA2_CLEARED_PROXY_ENV.iter().copied())
            .spawn(),
        Aria2BinaryChoice::Missing => Err(tauri_plugin_shell::Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "aria2c binary not found (no bundled sidecar or trusted system binary)",
        ))),
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct Aria2Config {
    pub port: u16,
    pub secret: String,
}

#[derive(Clone, Default)]
pub struct Aria2ErrorState(pub std::sync::Arc<std::sync::Mutex<Option<String>>>);

#[tauri::command]
pub fn get_aria2_config(
    state: tauri::State<Aria2Config>,
    error_state: tauri::State<Aria2ErrorState>,
) -> Result<Aria2Config, String> {
    if let Ok(guard) = error_state.0.lock() {
        if let Some(ref err) = *guard {
            return Err(err.clone());
        }
    }
    if state.port == 0 {
        return Err(
            "Failed to find available port for aria2: all ports in range 6800-6820 are occupied"
                .to_string(),
        );
    }
    Ok(state.inner().clone())
}

#[tauri::command]
pub fn get_aria2_secret(state: tauri::State<Aria2Config>) -> String {
    state.secret.clone()
}

#[tauri::command]
pub fn get_aria2_error(state: tauri::State<Aria2ErrorState>) -> Option<String> {
    state.0.lock().ok().and_then(|guard| guard.clone())
}

const MAX_GUARDED_REDIRECTS: usize = 10;
const ALLOWED_GUARDED_OPTION_KEYS: &[&str] = &[
    "split",
    "max-connection-per-server",
    "min-split-size",
    "stream-piece-selector",
    "max-download-limit",
    "continue",
    "auto-file-renaming",
    "allow-overwrite",
];
const SENSITIVE_SESSION_HEADER_NAMES: &[&str] = &[
    "cookie:",
    "authorization:",
    "proxy-authorization:",
    "x-api-key:",
    "x-auth-token:",
];

fn validate_aria2_checksum(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid checksum format".to_string());
    }
    let Some((algo_raw, digest_raw)) = trimmed.split_once('=') else {
        return Err("Invalid checksum format: expected algo=hex".to_string());
    };
    let algo = algo_raw.trim().to_ascii_lowercase();
    let expected_len = match algo.as_str() {
        "md5" => 32,
        "sha-1" => 40,
        "sha-224" => 56,
        "sha-256" => 64,
        "sha-384" => 96,
        "sha-512" => 128,
        _ => return Err(format!("Unsupported checksum algorithm '{}'", algo_raw)),
    };
    let digest = digest_raw.trim();
    if digest.len() != expected_len || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid checksum digest length or characters".to_string());
    }
    Ok(format!("{}={}", algo, digest.to_ascii_lowercase()))
}

fn validate_size_or_limit_value(raw: &str, key: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("Invalid value for option '{}'", key));
    }
    let bytes = trimmed.as_bytes();
    let last = *bytes.last().unwrap();
    let digits = if matches!(last, b'K' | b'M' | b'G' | b'k' | b'm' | b'g') {
        &bytes[..bytes.len() - 1]
    } else {
        bytes
    };
    if digits.is_empty() || !digits.iter().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid size/limit value for option '{}'", key));
    }
    Ok(trimmed.to_string())
}

fn validate_guarded_extra_option(key: &str, val: &str) -> Result<String, String> {
    if !ALLOWED_GUARDED_OPTION_KEYS.contains(&key) {
        return Err(format!("Disallowed aria2 option '{}'", key));
    }
    if val.chars().any(|c| c.is_control()) {
        return Err(format!("Control characters disallowed in option '{}'", key));
    }
    let trimmed = val.trim();
    match key {
        "split" | "max-connection-per-server" => {
            let n: u32 = trimmed
                .parse()
                .map_err(|_| format!("Invalid integer value for option '{}'", key))?;
            if !(1..=64).contains(&n) {
                return Err(format!("Option '{}' must be between 1 and 64", key));
            }
            Ok(n.to_string())
        }
        "min-split-size" | "max-download-limit" => validate_size_or_limit_value(trimmed, key),
        "stream-piece-selector" => {
            let lower = trimmed.to_ascii_lowercase();
            if matches!(lower.as_str(), "default" | "inorder" | "random" | "geom") {
                Ok(lower)
            } else {
                Err(format!(
                    "Invalid value '{}' for option 'stream-piece-selector'",
                    trimmed
                ))
            }
        }
        "continue" | "auto-file-renaming" | "allow-overwrite" => {
            if matches!(trimmed, "true" | "false") {
                Ok(trimmed.to_string())
            } else {
                Err(format!("Option '{}' must be 'true' or 'false'", key))
            }
        }
        _ => Err(format!("Disallowed aria2 option '{}'", key)),
    }
}

const SCRUBBED_SESSION_PROXY_PREFIXES: &[&str] = &[
    "all-proxy=",
    "all-proxy-user=",
    "all-proxy-passwd=",
    "http-proxy=",
    "http-proxy-user=",
    "http-proxy-passwd=",
    "https-proxy=",
    "https-proxy-user=",
    "https-proxy-passwd=",
    "ftp-proxy=",
    "no-proxy=",
];

fn is_sensitive_session_header_line(line: &str) -> bool {
    let lower = line.trim_start().to_ascii_lowercase();
    if SCRUBBED_SESSION_PROXY_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return true;
    }
    let Some(rest) = lower.strip_prefix("header=") else {
        return false;
    };
    let header_part = rest.trim_start();
    SENSITIVE_SESSION_HEADER_NAMES
        .iter()
        .any(|prefix| header_part.starts_with(prefix))
}

/// Scrubs persisted sensitive auth/cookie header lines from aria2's `session.txt` and enforces
/// `0600` permissions on the file.
/// Note: aria2c 1.37 does not support excluding `header` options from `--save-session`, and we
/// intentionally avoid `umask(0o077)` on aria2c so normal downloaded files keep `0644` permissions;
/// `0600` is enforced on startup (including unchanged sessions), daemon exit, and shutdown.
pub(crate) fn scrub_session_auth_headers(session_path: &Path) {
    use std::io::Read;
    let Ok(link_meta) = fs::symlink_metadata(session_path) else {
        return;
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        log::warn!(
            "Refusing to scrub non-regular file or symlink aria2 session '{}'",
            session_path.display()
        );
        return;
    }
    let mut open_opts = fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let Ok(mut file) = open_opts.open(session_path) else {
        return;
    };
    let Ok(fd_meta) = file.metadata() else {
        return;
    };
    if !fd_meta.is_file() {
        return;
    }
    // Enforce 0600 on the opened O_NOFOLLOW fd so unchanged or non-UTF-8 session files cannot
    // stay 0644 after aria2c rewrites them under the default umask.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = file.set_permissions(fs::Permissions::from_mode(0o600)) {
            log::warn!(
                "Failed to enforce 0600 permissions on aria2 session file '{}': {}",
                session_path.display(),
                err
            );
        }
    }
    let mut raw = String::new();
    if file.read_to_string(&mut raw).is_err() {
        return;
    }
    let mut changed = false;
    let mut kept = Vec::new();
    for line in raw.lines() {
        if is_sensitive_session_header_line(line) {
            changed = true;
            continue;
        }
        kept.push(line);
    }
    if !changed {
        return;
    }
    let mut output = kept.join("\n");
    if !output.is_empty() {
        output.push('\n');
    }
    if let Err(err) = write_secure_file_0600(session_path, output.as_bytes()) {
        log::warn!(
            "Failed to scrub sensitive header lines from aria2 session file '{}': {}",
            session_path.display(),
            err
        );
    }
}

fn apply_range_proxy_override(rpc_opts: &mut serde_json::Map<String, serde_json::Value>) {
    // Override the global `all-proxy` from `aria2-rpc-<pid>.conf` so PDM's own
    // authenticated local `range_proxy` stream is reached directly.
    rpc_opts.insert(
        "all-proxy".to_string(),
        serde_json::Value::String(String::new()),
    );
}

fn format_aria2_rpc_conf(secret_token: &str, egress_proxy: Option<(&str, &str)>) -> String {
    let mut conf = format!("rpc-secret={}\n", secret_token);
    if let Some((proxy_url, token)) = egress_proxy {
        conf.push_str(&format!("all-proxy={}\n", proxy_url));
        conf.push_str("all-proxy-user=pdm\n");
        conf.push_str(&format!("all-proxy-passwd={}\n", token));
    }
    conf
}

fn is_registered_range_proxy_url(
    raw_url: &str,
    range_proxy: &crate::range_proxy::RangeProxyState,
) -> bool {
    let Ok(parsed) = tauri_plugin_http::reqwest::Url::parse(raw_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || parsed.port() != Some(range_proxy.port())
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return false;
    }
    let Some(token) = parsed.path().strip_prefix("/stream/") else {
        return false;
    };
    !token.is_empty() && !token.contains('/') && range_proxy.has_target(token)
}

fn derive_guarded_out_filename(
    out_hint: Option<&str>,
    final_url: &tauri_plugin_http::reqwest::Url,
) -> String {
    if let Some(hint) = out_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(safe) = crate::bridge::sanitize_canonical_filename(hint) {
            return safe;
        }
    }
    if let Some(seg) = final_url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|s| !s.is_empty())
    {
        if let Ok(safe) = crate::bridge::sanitize_canonical_filename(seg) {
            return safe;
        }
    }
    "download".to_string()
}

fn parse_sanitized_header_pairs(raw_headers: &[String]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in raw_headers {
        if line.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            continue;
        };
        let n = name.trim();
        let v = val.trim();
        if n.is_empty() || v.is_empty() {
            continue;
        }
        out.push((n.to_string(), v.to_string()));
    }
    out
}

fn is_cross_origin_url(
    a: &tauri_plugin_http::reqwest::Url,
    b: &tauri_plugin_http::reqwest::Url,
) -> bool {
    a.scheme() != b.scheme()
        || !a
            .host_str()
            .zip(b.host_str())
            .is_some_and(|(ha, hb)| ha.eq_ignore_ascii_case(hb))
        || a.port_or_known_default() != b.port_or_known_default()
}

fn sanitize_headers_on_cross_origin_redirect(
    headers: Vec<(String, String)>,
    origin_url: &tauri_plugin_http::reqwest::Url,
    target_url: &tauri_plugin_http::reqwest::Url,
) -> Vec<(String, String)> {
    let mut out = Vec::with_capacity(headers.len());
    for (name, val) in headers {
        let lower = name.to_ascii_lowercase();
        if crate::net_security::should_strip_auth_header_on_redirect(&lower, origin_url, target_url)
        {
            continue;
        }
        if lower == "referer" {
            if let Some(trimmed) = crate::net_security::trim_referer_for_cross_origin(&val) {
                out.push((name, trimmed));
            }
            continue;
        }
        out.push((name, val));
    }
    out
}

pub(crate) fn shared_aria2_rpc_client() -> Result<tauri_plugin_http::reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<tauri_plugin_http::reqwest::Client> =
        std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = tauri_plugin_http::reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to build local aria2 RPC client: {}", e))?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}

pub(crate) fn send_global_control_rpc(port: u16, secret: String, method: &'static str) {
    tauri::async_runtime::spawn(async move {
        let Ok(client) = shared_aria2_rpc_client() else {
            return;
        };
        let url = format!("http://127.0.0.1:{}/jsonrpc", port);
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": "pdm-tray",
            "method": method,
            "params": [format!("token:{}", secret)]
        });
        if let Err(err) = client
            .post(url)
            .header(
                tauri_plugin_http::reqwest::header::CONTENT_TYPE,
                "application/json",
            )
            .body(body.to_string())
            .send()
            .await
        {
            log::warn!("Tray aria2 RPC {} failed: {}", method, err);
        }
    });
}

fn shared_direct_redirect_client() -> Result<tauri_plugin_http::reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<tauri_plugin_http::reqwest::Client> =
        std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client =
        crate::net_security::build_reqwest_client_with_proxy(Duration::from_secs(8), 0, None)?;
    let _ = CLIENT.set(client.clone());
    Ok(client)
}

#[derive(PartialEq, Eq)]
struct RedirectProxyKey {
    id: String,
    protocol: crate::proxy::ProxyProtocol,
    host: String,
    port: u16,
    username: Option<String>,
    password: Option<String>,
    allow_local_proxy: bool,
}

impl RedirectProxyKey {
    fn from_proxy(proxy: &crate::proxy::ResolvedProxy) -> Self {
        Self {
            id: proxy.id.clone(),
            protocol: proxy.protocol,
            host: proxy.host.clone(),
            port: proxy.port,
            username: proxy.username.clone(),
            password: proxy.password.clone(),
            allow_local_proxy: proxy.allow_local_proxy,
        }
    }
}

async fn preresolve_guarded_redirects(
    initial_url: tauri_plugin_http::reqwest::Url,
    initial_headers: Vec<(String, String)>,
    proxy_state: &Arc<crate::proxy::ProxyRouterState>,
) -> Result<(tauri_plugin_http::reqwest::Url, Vec<(String, String)>), String> {
    use tauri_plugin_http::reqwest;

    let mut current_url = initial_url;
    let mut current_headers = initial_headers;
    let mut previous_urls: Vec<reqwest::Url> = Vec::new();
    let mut cached_proxy_client: Option<(RedirectProxyKey, reqwest::Client)> = None;
    let mut resolved = false;

    for _ in 0..MAX_GUARDED_REDIRECTS {
        let proxy = proxy_state.resolve_for_url(current_url.as_str())?;
        if crate::net_security::should_validate_url_dns(proxy.as_ref()) {
            let dns_url = current_url.clone();
            tauri::async_runtime::spawn_blocking(move || {
                crate::net_security::validate_public_url_dns(&dns_url)
            })
            .await
            .map_err(|e| format!("DNS validation task failed: {}", e))??;
        }
        let client = match proxy.as_ref() {
            None => shared_direct_redirect_client()?,
            Some(resolved_proxy) => {
                let key = RedirectProxyKey::from_proxy(resolved_proxy);
                if let Some((ref existing_key, ref existing_client)) = cached_proxy_client {
                    if *existing_key == key {
                        existing_client.clone()
                    } else {
                        let built = crate::net_security::build_reqwest_client_with_proxy(
                            Duration::from_secs(8),
                            0,
                            Some(resolved_proxy),
                        )?;
                        cached_proxy_client = Some((key, built.clone()));
                        built
                    }
                } else {
                    let built = crate::net_security::build_reqwest_client_with_proxy(
                        Duration::from_secs(8),
                        0,
                        Some(resolved_proxy),
                    )?;
                    cached_proxy_client = Some((key, built.clone()));
                    built
                }
            }
        };
        let mut req = client.head(current_url.clone());
        for (name, val) in &current_headers {
            if let (Ok(hn), Ok(hv)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                reqwest::header::HeaderValue::from_str(val),
            ) {
                req = req.header(hn, hv);
            }
        }
        let Ok(resp) = req.send().await else {
            resolved = true;
            break;
        };
        if !matches!(
            resp.status(),
            reqwest::StatusCode::MOVED_PERMANENTLY
                | reqwest::StatusCode::FOUND
                | reqwest::StatusCode::SEE_OTHER
                | reqwest::StatusCode::TEMPORARY_REDIRECT
                | reqwest::StatusCode::PERMANENT_REDIRECT
        ) {
            resolved = true;
            break;
        }
        let Some(loc) = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
        else {
            resolved = true;
            break;
        };
        let next_url = current_url
            .join(loc)
            .map_err(|e| format!("Invalid redirect Location URL: {}", e))?;
        let next_url = crate::net_security::validate_public_url_syntax(next_url.as_str())?;
        previous_urls.push(current_url.clone());
        if crate::net_security::is_redirect_scheme_downgrade(&previous_urls, &next_url) {
            return Err("Blocked redirect scheme downgrade from https to http".to_string());
        }
        if is_cross_origin_url(&current_url, &next_url) {
            current_headers =
                sanitize_headers_on_cross_origin_redirect(current_headers, &current_url, &next_url);
        }
        current_url = next_url;
    }

    if !resolved {
        return Err("Too many redirects while resolving download URL".to_string());
    }

    Ok((current_url, current_headers))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn add_download_guarded(
    app: tauri::AppHandle,
    aria2_state: tauri::State<'_, Aria2Config>,
    error_state: tauri::State<'_, Aria2ErrorState>,
    proxy_state: tauri::State<'_, Arc<crate::proxy::ProxyRouterState>>,
    range_proxy_state: tauri::State<'_, Arc<crate::range_proxy::RangeProxyState>>,
    url: String,
    headers: Option<Vec<String>>,
    dir: Option<String>,
    out: Option<String>,
    checksum: Option<String>,
    extra_options: Option<std::collections::HashMap<String, String>>,
) -> Result<String, String> {
    if let Ok(guard) = error_state.0.lock() {
        if let Some(ref err) = *guard {
            return Err(err.clone());
        }
    }
    if aria2_state.port == 0 {
        return Err("Download engine is unavailable (no bound port).".to_string());
    }

    let trimmed_url = url.trim();
    let is_range_proxy = is_registered_range_proxy_url(trimmed_url, range_proxy_state.inner());
    let header_pairs = parse_sanitized_header_pairs(headers.as_deref().unwrap_or(&[]));

    let (final_url, final_headers) = if is_range_proxy {
        let parsed = tauri_plugin_http::reqwest::Url::parse(trimmed_url)
            .map_err(|e| format!("Invalid range proxy URL: {}", e))?;
        (parsed, header_pairs)
    } else {
        let syntax_ok = crate::net_security::validate_public_url_syntax(trimmed_url)?;
        preresolve_guarded_redirects(syntax_ok, header_pairs, proxy_state.inner()).await?
    };

    let safe_dir = match dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw_dir) => {
            let home_dir = app
                .path()
                .home_dir()
                .ok()
                .and_then(|h| h.canonicalize().ok());
            let app_dirs = crate::fs_ops::collect_app_data_dirs(&app);
            let raw_dir_owned = raw_dir.to_string();
            let validated = tauri::async_runtime::spawn_blocking(move || {
                crate::fs_ops::validate_download_folder_with_home(
                    &raw_dir_owned,
                    home_dir.as_deref(),
                    &app_dirs,
                )
            })
            .await
            .map_err(|e| format!("Folder validation task failed: {}", e))??;
            Some(validated)
        }
        None => None,
    };

    let safe_out = derive_guarded_out_filename(out.as_deref(), &final_url);

    let mut rpc_opts = serde_json::Map::new();
    rpc_opts.insert(
        "check-certificate".to_string(),
        serde_json::Value::String("true".to_string()),
    );
    rpc_opts.insert("out".to_string(), serde_json::Value::String(safe_out));
    if let Some(d) = safe_dir {
        rpc_opts.insert("dir".to_string(), serde_json::Value::String(d));
    }
    if let Some(cs) = checksum.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let valid_cs = validate_aria2_checksum(cs)?;
        rpc_opts.insert("checksum".to_string(), serde_json::Value::String(valid_cs));
    }
    if !final_headers.is_empty() {
        let header_vals: Vec<serde_json::Value> = final_headers
            .into_iter()
            .map(|(k, v)| serde_json::Value::String(format!("{}: {}", k, v)))
            .collect();
        rpc_opts.insert("header".to_string(), serde_json::Value::Array(header_vals));
    }
    if let Some(extras) = extra_options {
        for (k, v) in extras {
            let key = k.trim();
            let valid_val = validate_guarded_extra_option(key, &v)?;
            rpc_opts.insert(key.to_string(), serde_json::Value::String(valid_val));
        }
    }

    if is_range_proxy {
        apply_range_proxy_override(&mut rpc_opts);
    } else {
        let proxy_arc = Arc::clone(proxy_state.inner());
        let target_for_proxy = final_url.to_string();
        let proxy_opts = tauri::async_runtime::spawn_blocking(move || {
            let proxy = proxy_arc.resolve_for_url(&target_for_proxy)?;
            let (proxy_url, forwarder_token) =
                proxy_arc.ensure_aria2_egress_proxy(proxy.as_ref())?;
            Ok::<_, String>(vec![
                ("all-proxy".to_string(), proxy_url),
                ("all-proxy-user".to_string(), "pdm".to_string()),
                ("all-proxy-passwd".to_string(), forwarder_token),
                ("no-proxy".to_string(), String::new()),
            ])
        })
        .await
        .map_err(|e| format!("Proxy resolution task failed: {}", e))??;
        for (k, v) in proxy_opts {
            rpc_opts.insert(k, serde_json::Value::String(v));
        }
    }

    let payload = serde_json::json!({
        "jsonrpc": "2.0",
        "id": "pdm-guarded-add",
        "method": "aria2.addUri",
        "params": [
            format!("token:{}", aria2_state.secret),
            [final_url.as_str()],
            serde_json::Value::Object(rpc_opts)
        ]
    });

    let rpc_url = format!("http://127.0.0.1:{}/jsonrpc", aria2_state.port);
    let req_body = serde_json::to_vec(&payload)
        .map_err(|e| format!("Failed to serialize aria2 RPC request: {}", e))?;
    let client = shared_aria2_rpc_client()?;
    let resp = client
        .post(&rpc_url)
        .header(
            tauri_plugin_http::reqwest::header::CONTENT_TYPE,
            "application/json",
        )
        .body(req_body)
        .send()
        .await
        .map_err(|e| format!("Failed to reach download engine: {}", e))?;
    let resp_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read aria2 RPC response: {}", e))?;
    let body: serde_json::Value = serde_json::from_slice(&resp_bytes)
        .map_err(|e| format!("Invalid aria2 RPC response: {}", e))?;
    if let Some(err_msg) = body
        .get("error")
        .and_then(|e| e.get("message"))
        .and_then(|m| m.as_str())
    {
        return Err(err_msg.to_string());
    }
    body.get("result")
        .and_then(|r| r.as_str())
        .map(str::to_string)
        .ok_or_else(|| "aria2.addUri did not return a download GID".to_string())
}

fn find_available_port(start: u16, end: u16) -> Option<u16> {
    (start..=end).find(|&port| std::net::TcpListener::bind(("127.0.0.1", port)).is_ok())
}

const STALE_ARIA2_RPC_CONF_MAX_AGE: std::time::Duration =
    std::time::Duration::from_secs(24 * 60 * 60);

fn parse_aria2_rpc_conf_pid(file_name: &str) -> Option<u32> {
    let rest = file_name
        .strip_prefix("aria2-rpc-")?
        .strip_suffix(".conf")?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    rest.parse::<u32>().ok().filter(|&pid| pid > 0)
}

fn should_remove_stale_aria2_rpc_conf(
    file_pid: u32,
    current_pid: u32,
    age: Option<std::time::Duration>,
    is_alive: bool,
) -> bool {
    if file_pid == current_pid {
        return false;
    }
    if !is_alive {
        return true;
    }
    age.is_some_and(|a| a > STALE_ARIA2_RPC_CONF_MAX_AGE)
}

#[cfg(unix)]
fn is_process_alive_unix(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

fn cleanup_stale_aria2_rpc_confs(dir: &std::path::Path, current_pid: u32) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(file_pid) = parse_aria2_rpc_conf_pid(name_str) else {
            continue;
        };
        if file_pid == current_pid {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let age = meta.modified().ok().and_then(|m| m.elapsed().ok());
        #[cfg(unix)]
        let alive = is_process_alive_unix(file_pid);
        #[cfg(not(unix))]
        let alive = true;
        if should_remove_stale_aria2_rpc_conf(file_pid, current_pid, age, alive) {
            let _ = fs::remove_file(&path);
        }
    }
}

fn build_aria2_args(
    aria2_port: u16,
    current_pid: u32,
    session_file: &Path,
    rpc_conf_path: &Path,
    download_dir: Option<&Path>,
) -> Vec<String> {
    let mut aria2_args: Vec<String> = vec![
        "--enable-rpc".to_string(),
        "--rpc-listen-all=false".to_string(),
        format!("--rpc-listen-port={}", aria2_port),
        "--check-certificate=true".to_string(),
        "--follow-torrent=false".to_string(),
        "--follow-metalink=false".to_string(),
        "--no-proxy=".to_string(),
        // Avoid Btrfs COW/zstd extent flush bugs (aria2 errorCode 17 / SIGABRT on Pause)
        // by delegating allocation and write caching to the OS kernel page cache.
        "--file-allocation=none".to_string(),
        "--save-session-interval=30".to_string(),
        "--continue=true".to_string(),
        "--split=32".to_string(),
        "--max-connection-per-server=16".to_string(),
        "--min-split-size=1M".to_string(),
        "--disk-cache=0".to_string(),
        "--piece-length=1M".to_string(),
        "--stream-piece-selector=inorder".to_string(),
        format!("--stop-with-process={}", current_pid),
        format!("--save-session={}", session_file.to_string_lossy()),
        format!("--input-file={}", session_file.to_string_lossy()),
        format!("--conf-path={}", rpc_conf_path.to_string_lossy()),
        "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36".to_string(),
    ];
    if let Some(d) = download_dir {
        aria2_args.push(format!("--dir={}", d.to_string_lossy()));
    }
    aria2_args
}

fn ensure_dir_mode_0700(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut open_opts = fs::OpenOptions::new();
        open_opts
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY);
        let dir = match open_opts.open(path) {
            Ok(d) => d,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(err) if err.raw_os_error() == Some(libc::ELOOP) => {
                log::warn!(
                    "Refusing to enforce 0700 permissions on symlink directory '{}'",
                    path.display()
                );
                return;
            }
            Err(err) => {
                log::warn!(
                    "Failed to open directory '{}' to enforce 0700 permissions: {}",
                    path.display(),
                    err
                );
                return;
            }
        };
        let Ok(fd_meta) = dir.metadata() else {
            return;
        };
        if !fd_meta.is_dir() {
            log::warn!(
                "Refusing to enforce 0700 permissions on non-directory '{}'",
                path.display()
            );
            return;
        }
        if let Err(err) = dir.set_permissions(fs::Permissions::from_mode(0o700)) {
            log::warn!(
                "Failed to enforce 0700 permissions on directory '{}': {}",
                path.display(),
                err
            );
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub(crate) fn start_aria2_daemon(
    app: &tauri::AppHandle,
    error_state: &Aria2ErrorState,
    secret_token: &str,
    conf_cleanup: &Arc<std::sync::Mutex<Option<std::path::PathBuf>>>,
    lifecycle: &Aria2Lifecycle,
    scheduler_state: &crate::scheduler::BandwidthSchedulerState,
    proxy_router: &Arc<crate::proxy::ProxyRouterState>,
) -> std::io::Result<u16> {
    let aria2_port_opt = find_available_port(6800, 6820);
    let aria2_port = match aria2_port_opt {
        Some(port) => port,
        None => {
            let err_msg = "Failed to find available port for aria2: all ports in range 6800-6820 are occupied".to_string();
            log::error!("{}", err_msg);
            eprintln!("{}", err_msg);
            if let Ok(mut guard) = error_state.0.lock() {
                *guard = Some(err_msg.clone());
            }
            let _ = app.emit("aria2-error", err_msg);
            return Ok(0);
        }
    };

    let download_dir = app
        .path()
        .download_dir()
        .ok()
        .filter(|d| !d.as_os_str().is_empty());

    let app_local_data_dir = app.path().app_local_data_dir().map_err(|err| {
        log::error!("Failed to resolve app_local_data_dir: {}", err);
        std::io::Error::other(err.to_string())
    })?;
    if !app_local_data_dir.exists() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&app_local_data_dir).map_err(|err| {
            log::error!(
                "Failed to create app_local_data_dir '{}': {}",
                app_local_data_dir.display(),
                err
            );
            err
        })?;
    }
    // Keep app_local_data_dir owner-only so session.txt remains protected at runtime even if
    // aria2c --save-session rewrites it at 0644 under the default umask (without affecting ~/Downloads).
    ensure_dir_mode_0700(&app_local_data_dir);

    let session_file = app_local_data_dir.join("session.txt");
    if !session_file.exists() {
        write_secure_file_0600(&session_file, b"").map_err(|err| {
            log::error!(
                "Failed to create aria2 session file '{}': {}",
                session_file.display(),
                err
            );
            std::io::Error::other(err)
        })?;
    } else {
        scrub_session_auth_headers(&session_file);
    }
    lifecycle.set_session_path(session_file.clone());

    // Keep rpc-secret and global egress proxy credentials off process argv by writing them
    // to a 0600 temp conf file so resumed aria2c downloads also stay DNS-pinned.
    let current_pid = std::process::id();
    cleanup_stale_aria2_rpc_confs(&app_local_data_dir, current_pid);
    let rpc_conf_path = app_local_data_dir.join(format!("aria2-rpc-{}.conf", current_pid));
    let egress_pair = proxy_router.ensure_direct_egress_proxy().map_err(|err| {
        log::error!(
            "Failed to start global direct egress proxy for aria2c: {}",
            err
        );
        std::io::Error::other(err)
    })?;
    let conf_contents = format_aria2_rpc_conf(
        secret_token,
        Some((egress_pair.0.as_str(), egress_pair.1.as_str())),
    );
    write_secure_file_0600(&rpc_conf_path, conf_contents.as_bytes()).map_err(|err| {
        log::error!(
            "Failed to create aria2 RPC conf file '{}': {}",
            rpc_conf_path.display(),
            err
        );
        std::io::Error::other(err)
    })?;
    if let Ok(mut guard) = conf_cleanup.lock() {
        *guard = Some(rpc_conf_path.clone());
    }

    let aria2_args = build_aria2_args(
        aria2_port,
        current_pid,
        &session_file,
        &rpc_conf_path,
        download_dir.as_deref(),
    );

    let binary_choice = select_aria2_binary();
    if matches!(binary_choice, Aria2BinaryChoice::Missing) {
        let err_msg = "aria2 is not installed on this system. Install the aria2 package (e.g. apt install aria2, pacman -S aria2, or dnf install aria2) or run pnpm setup to bundle sidecars.".to_string();
        log::error!("{}", err_msg);
        eprintln!("{}", err_msg);
        if let Some(log_buf) = app.try_state::<crate::diagnostics::DiagnosticsLogBuffer>() {
            log_buf.push("error", "aria2", &err_msg);
        }
        set_aria2_error(error_state, Some(err_msg.clone()));
        let _ = app.emit("aria2-error", err_msg);
        return Ok(aria2_port);
    }
    if let Some(log_buf) = app.try_state::<crate::diagnostics::DiagnosticsLogBuffer>() {
        let src_label = match &binary_choice {
            Aria2BinaryChoice::Sidecar => "bundled sidecar",
            Aria2BinaryChoice::System(_) => "system binary",
            Aria2BinaryChoice::Missing => "missing",
        };
        log_buf.push(
            "info",
            "aria2",
            &format!(
                "Starting aria2 daemon ({}) on port {}",
                src_label, aria2_port
            ),
        );
    }
    let initial_spawn =
        lifecycle.spawn_if_not_shutdown(|| spawn_aria2_process(app, &aria2_args, &binary_choice));

    let app_handle_for_events = app.clone();
    let error_state_for_events = error_state.clone();
    let lifecycle_for_events = lifecycle.clone();
    let scheduler_state_for_events = scheduler_state.clone();
    let secret_for_events = secret_token.to_string();
    let session_file_for_events = session_file.clone();
    match initial_spawn {
        Ok(None) => {
            log::info!("Skipping aria2 daemon launch because shutdown is already in progress");
        }
        Ok(Some(initial_rx)) => {
            tauri::async_runtime::spawn(async move {
                let mut current_rx = Some(initial_rx);
                let mut budget =
                    RestartBudget::new(ARIA2_RESTART_MAX_ATTEMPTS, ARIA2_RESTART_WINDOW);

                while let Some(mut rx) = current_rx.take() {
                    let mut exit_code: Option<i32> = None;
                    let mut exit_signal: Option<i32> = None;
                    let mut saw_terminated = false;
                    let mut process_error: Option<String> = None;

                    while let Some(event) = rx.recv().await {
                        use tauri_plugin_shell::process::CommandEvent;
                        match event {
                            CommandEvent::Stderr(bytes) => {
                                let msg = String::from_utf8_lossy(&bytes);
                                if msg.contains("Failed to bind")
                                    || msg.contains("Exception")
                                    || msg.contains("errorCode=")
                                {
                                    log::error!("aria2 error: {}", msg);
                                    eprintln!("aria2 error: {}", msg);
                                    set_aria2_error(&error_state_for_events, Some(msg.to_string()));
                                    let _ =
                                        app_handle_for_events.emit("aria2-error", msg.to_string());
                                }
                            }
                            CommandEvent::Terminated(payload) => {
                                saw_terminated = true;
                                exit_code = payload.code;
                                exit_signal = payload.signal;
                            }
                            CommandEvent::Error(err) => {
                                log::error!("aria2 process error: {}", err);
                                eprintln!("aria2 process error: {}", err);
                                process_error = Some(err.clone());
                                set_aria2_error(&error_state_for_events, Some(err.clone()));
                                let _ = app_handle_for_events.emit("aria2-error", err);
                            }
                            _ => {}
                        }
                    }
                    lifecycle_for_events.clear_child();
                    ensure_file_mode_0600(&session_file_for_events);

                    if lifecycle_for_events.is_shutdown() {
                        break;
                    }

                    if saw_terminated && exit_code == Some(0) && exit_signal.is_none() {
                        break;
                    }

                    let detail = format_exit_log_detail(exit_code, exit_signal);
                    let short_reason = match process_error.as_deref() {
                        Some(_) if !saw_terminated => "process error".to_string(),
                        _ => format_exit_short_reason(exit_code, exit_signal),
                    };
                    let err_log = format!("aria2 daemon terminated unexpectedly ({})", detail);
                    log::error!("{}", err_log);
                    eprintln!("{}", err_log);

                    let Some((attempt, backoff)) = budget.try_acquire(Instant::now()) else {
                        let crashed_msg = format!(
                            "Download engine crashed repeatedly ({}). Restart PDM or update aria2c.",
                            short_reason
                        );
                        log::error!("{}", crashed_msg);
                        eprintln!("{}", crashed_msg);
                        set_aria2_error(&error_state_for_events, Some(crashed_msg.clone()));
                        let _ = app_handle_for_events.emit("aria2-crashed", crashed_msg);
                        break;
                    };

                    let restarting_msg = format!(
                        "Download engine crashed ({}) — restarting ({}/{})...",
                        short_reason, attempt, ARIA2_RESTART_MAX_ATTEMPTS
                    );
                    log::warn!("{}", restarting_msg);
                    set_aria2_error(&error_state_for_events, Some(restarting_msg.clone()));
                    let _ = app_handle_for_events.emit("aria2-error", restarting_msg);

                    if !sleep_with_shutdown(backoff, &lifecycle_for_events).await {
                        break;
                    }

                    match lifecycle_for_events.spawn_if_not_shutdown(|| {
                        spawn_aria2_process(&app_handle_for_events, &aria2_args, &binary_choice)
                    }) {
                        Ok(None) => break,
                        Ok(Some(next_rx)) => {
                            set_aria2_error(&error_state_for_events, None);
                            let _ = app_handle_for_events.emit("aria2-restarted", aria2_port);
                            let app_for_sched = app_handle_for_events.clone();
                            let sched_for_restart = scheduler_state_for_events.clone();
                            let secret_for_restart = secret_for_events.clone();
                            let lifecycle_for_restart = lifecycle_for_events.clone();
                            if let Err(err) = std::thread::Builder::new()
                                .name("pdm-aria2-resched".into())
                                .spawn(move || {
                                    const MAX_ATTEMPTS: usize = 5;
                                    const RETRY_DELAY: Duration = Duration::from_millis(400);
                                    let addr =
                                        std::net::SocketAddr::from(([127, 0, 0, 1], aria2_port));
                                    for attempt in 0..MAX_ATTEMPTS {
                                        if lifecycle_for_restart.is_shutdown() {
                                            return;
                                        }
                                        if std::net::TcpStream::connect_timeout(
                                            &addr,
                                            Duration::from_millis(150),
                                        )
                                        .is_ok()
                                        {
                                            break;
                                        }
                                        if attempt + 1 < MAX_ATTEMPTS {
                                            std::thread::sleep(RETRY_DELAY);
                                        }
                                    }
                                    if !lifecycle_for_restart.is_shutdown() {
                                        crate::scheduler::apply_schedule_now(
                                            &app_for_sched,
                                            aria2_port,
                                            &secret_for_restart,
                                            &sched_for_restart,
                                            true,
                                        );
                                    }
                                })
                            {
                                log::warn!("Failed to spawn pdm-aria2-resched thread: {}", err);
                            }
                            log::info!(
                                "aria2 daemon restarted successfully (attempt {}/{}) on port {}",
                                attempt,
                                ARIA2_RESTART_MAX_ATTEMPTS,
                                aria2_port
                            );
                            if let Some(log_buf) = app_handle_for_events
                                .try_state::<crate::diagnostics::DiagnosticsLogBuffer>(
                            ) {
                                log_buf.push(
                                    "info",
                                    "aria2",
                                    &format!(
                                        "Restarted aria2 daemon (attempt {}/{}) on port {}",
                                        attempt, ARIA2_RESTART_MAX_ATTEMPTS, aria2_port
                                    ),
                                );
                            }
                            current_rx = Some(next_rx);
                        }
                        Err(err) => {
                            let spawn_err = format!(
                                "Failed to restart aria2 daemon (attempt {}/{}): {}",
                                attempt, ARIA2_RESTART_MAX_ATTEMPTS, err
                            );
                            log::error!("{}", spawn_err);
                            eprintln!("{}", spawn_err);
                            set_aria2_error(&error_state_for_events, Some(spawn_err.clone()));
                            let _ = app_handle_for_events.emit("aria2-crashed", spawn_err);
                            break;
                        }
                    }
                }
            });
        }
        Err(err) => {
            let err_msg = format!(
                "Failed to spawn aria2 daemon: {}. Install the aria2 package (e.g. apt install aria2, pacman -S aria2, or dnf install aria2) or run pnpm setup to bundle sidecars.",
                err
            );
            log::error!("{}", err_msg);
            eprintln!("{}", err_msg);
            set_aria2_error(error_state, Some(err_msg.clone()));
            let _ = app.emit("aria2-error", err_msg);
        }
    }

    Ok(aria2_port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn test_find_available_port_success() {
        let port = find_available_port(6800, 6820);
        assert!(port.is_some());
        let p = port.unwrap();
        assert!((6800..=6820).contains(&p));
    }

    #[test]
    fn test_find_available_port_skips_occupied() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
            .expect("Failed to bind ephemeral test socket");
        let occupied_port = listener.local_addr().unwrap().port();

        // When probing a range containing only the occupied port, it must return None
        assert_eq!(find_available_port(occupied_port, occupied_port), None);

        // When probing a range where occupied_port is first, it must not return occupied_port
        let found = find_available_port(occupied_port, occupied_port.saturating_add(1));
        assert_ne!(found, Some(occupied_port));

        drop(listener);
        // After dropping the listener, the port becomes available again
        assert_eq!(
            find_available_port(occupied_port, occupied_port),
            Some(occupied_port)
        );
    }

    #[test]
    fn test_find_available_port_invalid_range_returns_none() {
        assert_eq!(find_available_port(6820, 6800), None);
    }

    #[test]
    fn test_aria2_config_serialization() {
        let config = Aria2Config {
            port: 6815,
            secret: "test_secret_abc".to_string(),
        };
        let serialized = serde_json::to_string(&config).unwrap();
        assert!(serialized.contains("\"port\":6815"));
        assert!(serialized.contains("\"secret\":\"test_secret_abc\""));

        let deserialized: Aria2Config = serde_json::from_str(&serialized).unwrap();
        assert_eq!(deserialized.port, 6815);
        assert_eq!(deserialized.secret, "test_secret_abc");
    }

    #[test]
    fn test_aria2_error_state_management() {
        let error_state = Aria2ErrorState::default();
        assert!(error_state.0.lock().unwrap().is_none());

        *error_state.0.lock().unwrap() = Some("Aria2 port collision".to_string());
        assert_eq!(
            error_state.0.lock().unwrap().as_deref(),
            Some("Aria2 port collision")
        );
    }

    #[test]
    fn test_cleanup_stale_aria2_rpc_confs() {
        assert_eq!(
            parse_aria2_rpc_conf_pid("aria2-rpc-12345.conf"),
            Some(12345)
        );
        assert_eq!(parse_aria2_rpc_conf_pid("aria2-rpc-0.conf"), None);
        assert_eq!(parse_aria2_rpc_conf_pid("aria2-rpc-abc.conf"), None);
        assert_eq!(parse_aria2_rpc_conf_pid("session.txt"), None);

        // Current PID is never removed
        assert!(!should_remove_stale_aria2_rpc_conf(
            100,
            100,
            Some(std::time::Duration::from_secs(999_999)),
            false
        ));
        // Dead PID is removed regardless of age
        assert!(should_remove_stale_aria2_rpc_conf(
            200,
            100,
            Some(std::time::Duration::from_secs(5)),
            false
        ));
        // Alive PID is kept when fresh and removed if older than 24h
        assert!(!should_remove_stale_aria2_rpc_conf(
            200,
            100,
            Some(std::time::Duration::from_secs(60)),
            true
        ));
        assert!(should_remove_stale_aria2_rpc_conf(
            200,
            100,
            Some(STALE_ARIA2_RPC_CONF_MAX_AGE + std::time::Duration::from_secs(1)),
            true
        ));

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_aria2_sweep_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let current_pid = std::process::id();
        let current_file = temp_dir.join(format!("aria2-rpc-{}.conf", current_pid));
        let other_file = temp_dir.join("session.txt");
        let dead_file = temp_dir.join(format!("aria2-rpc-{}.conf", i32::MAX));
        fs::write(&current_file, b"rpc-secret=a\n").unwrap();
        fs::write(&other_file, b"keep\n").unwrap();
        fs::write(&dead_file, b"rpc-secret=b\n").unwrap();

        cleanup_stale_aria2_rpc_confs(&temp_dir, current_pid);

        assert!(current_file.exists());
        assert!(other_file.exists());
        #[cfg(unix)]
        if !is_process_alive_unix(i32::MAX as u32) {
            assert!(!dead_file.exists());
        }

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_restart_budget_allows_three_in_window_then_blocks_and_resets() {
        let mut budget = RestartBudget::new(3, Duration::from_secs(60));
        let t0 = Instant::now();

        assert_eq!(budget.try_acquire(t0), Some((1, Duration::from_secs(1))));
        assert_eq!(
            budget.try_acquire(t0 + Duration::from_secs(5)),
            Some((2, Duration::from_secs(2)))
        );
        assert_eq!(
            budget.try_acquire(t0 + Duration::from_secs(10)),
            Some((3, Duration::from_secs(4)))
        );
        // 4th attempt inside 60s window must be rejected
        assert_eq!(budget.try_acquire(t0 + Duration::from_secs(15)), None);
        assert_eq!(budget.try_acquire(t0 + Duration::from_secs(59)), None);

        // Once earliest timestamp expires (>= 60s), one slot opens up
        assert_eq!(
            budget.try_acquire(t0 + Duration::from_secs(60)),
            Some((3, Duration::from_secs(4)))
        );
        assert_eq!(budget.try_acquire(t0 + Duration::from_secs(61)), None);

        // Once entire window elapses past all previous attempts, budget resets cleanly to attempt 1
        assert_eq!(
            budget.try_acquire(t0 + Duration::from_secs(121)),
            Some((1, Duration::from_secs(1)))
        );
    }

    #[test]
    fn test_exit_signal_formatting() {
        #[cfg(unix)]
        {
            assert_eq!(
                format_exit_log_detail(None, Some(libc::SIGABRT)),
                format!("exit code: None, signal: Some({}) (SIGABRT)", libc::SIGABRT)
            );
            assert_eq!(
                format_exit_short_reason(None, Some(libc::SIGABRT)),
                "SIGABRT"
            );
            assert_eq!(
                format_exit_short_reason(None, Some(libc::SIGSEGV)),
                "SIGSEGV"
            );
        }
        assert_eq!(format_exit_log_detail(Some(1), None), "exit code: Some(1)");
        assert_eq!(format_exit_short_reason(Some(1), None), "exit code 1");
        assert_eq!(format_exit_short_reason(None, Some(99)), "signal 99");
        assert_eq!(format_exit_short_reason(None, None), "unknown exit");
    }

    #[test]
    fn test_parse_aria2_version() {
        assert_eq!(
            parse_aria2_version(
                "aria2 version 1.37.0\nCopyright (C) 2006, 2019 Tatsuhiro Tsujikawa\n"
            ),
            Some((1, 37, 0))
        );
        assert_eq!(
            parse_aria2_version("aria2 version 1.36.0\nEnabled Features: Async DNS\n"),
            Some((1, 36, 0))
        );
        assert_eq!(parse_aria2_version("not aria2 output"), None);
        assert_eq!(parse_aria2_version(""), None);
        assert_eq!(parse_aria2_version("aria2 version abc.def.ghi"), None);
        // Continues past an unparseable token to find a valid version line later
        assert_eq!(
            parse_aria2_version("aria2 version invalid\naria2 version 1.37.0\n"),
            Some((1, 37, 0))
        );
    }

    #[test]
    fn test_should_prefer_system_aria2() {
        assert!(should_prefer_system_aria2(
            Some((1, 36, 0)),
            Some((1, 37, 0))
        ));
        assert!(!should_prefer_system_aria2(
            Some((1, 36, 0)),
            Some((1, 36, 0))
        ));
        assert!(!should_prefer_system_aria2(
            Some((1, 36, 0)),
            Some((1, 35, 0))
        ));
        assert!(!should_prefer_system_aria2(Some((1, 36, 0)), None));
        // Fail closed when sidecar version cannot be parsed
        assert!(!should_prefer_system_aria2(None, Some((1, 37, 0))));
        assert!(!should_prefer_system_aria2(None, None));
    }

    #[test]
    fn test_select_aria2_binary_handles_absent_bundled_sidecar() {
        let missing_sidecar = Path::new("/nonexistent/pdm-aria2c");
        let sys_path = Path::new("/usr/bin/aria2c");

        // Absent bundled sidecar + trusted system -> System immediately without probing
        assert_eq!(
            select_aria2_binary_from(Some(missing_sidecar), Some(sys_path), |_| {
                panic!("must not probe when bundled sidecar is absent")
            }),
            Aria2BinaryChoice::System(sys_path.to_path_buf())
        );
        assert_eq!(
            select_aria2_binary_from(None, Some(sys_path), |_| {
                panic!("must not probe when bundled sidecar is absent")
            }),
            Aria2BinaryChoice::System(sys_path.to_path_buf())
        );

        // Absent bundled sidecar + absent trusted system -> Missing (no misleading Sidecar)
        assert_eq!(
            select_aria2_binary_from(Some(missing_sidecar), None, |_| {
                panic!("must not probe when bundled sidecar is absent")
            }),
            Aria2BinaryChoice::Missing
        );
        assert_eq!(
            select_aria2_binary_from(None, None, |_| {
                panic!("must not probe when bundled sidecar is absent")
            }),
            Aria2BinaryChoice::Missing
        );
    }

    #[test]
    fn test_aria2_lifecycle_blocks_spawn_after_shutdown() {
        let lifecycle = Aria2Lifecycle::default();
        assert!(!lifecycle.is_shutdown());
        lifecycle.shutdown_and_kill();
        assert!(lifecycle.is_shutdown());
        let res = lifecycle.spawn_if_not_shutdown(|| panic!("must not spawn after shutdown"));
        assert!(res.unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn test_validate_trusted_system_binary_rejects_writable() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_aria2_trust_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        fs::set_permissions(&temp_dir, fs::Permissions::from_mode(0o755)).unwrap();

        let bin = temp_dir.join("aria2c");
        fs::write(&bin, b"#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(validate_trusted_system_binary(&bin).is_none());

        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(validate_trusted_system_binary(&bin).is_some());

        // World-writable parent dir must be rejected
        fs::set_permissions(&temp_dir, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(validate_trusted_system_binary(&bin).is_none());

        // Relative path must be rejected
        assert!(validate_trusted_system_binary(Path::new("aria2c")).is_none());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_probe_aria2_binary_version_drains_large_stdout_without_deadlock() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_aria2_probe_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let script = temp_dir.join("fake-aria2c.sh");
        // Emit valid header + >128 KiB trailing output (exceeds typical 64 KiB pipe buffer)
        fs::write(
            &script,
            b"#!/bin/sh\necho 'aria2 version 1.37.0'\nhead -c 131072 /dev/zero | tr '\\0' 'x'\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(
            probe_aria2_binary_version(script.as_os_str()),
            Some((1, 37, 0))
        );

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_build_aria2_args_disables_torrent_and_metalink_following() {
        let args = build_aria2_args(
            6801,
            1234,
            Path::new("/tmp/session.txt"),
            Path::new("/tmp/aria2-rpc-1234.conf"),
            Some(Path::new("/tmp/downloads")),
        );
        assert!(args.iter().any(|a| a == "--follow-torrent=false"));
        assert!(args.iter().any(|a| a == "--follow-metalink=false"));
        assert!(args.iter().any(|a| a == "--no-proxy="));
        assert!(args.iter().any(|a| a == "--check-certificate=true"));
        assert!(args.iter().any(|a| a == "--save-session-interval=30"));
        assert!(args.iter().any(|a| a == "--rpc-listen-all=false"));
        assert!(args.iter().any(|a| a == "--dir=/tmp/downloads"));
    }

    #[test]
    fn test_format_aria2_rpc_conf_and_range_proxy_override() {
        let conf = format_aria2_rpc_conf("rpc-sec", Some(("http://127.0.0.1:44444", "eg-tok")));
        assert!(conf.contains("rpc-secret=rpc-sec\n"));
        assert!(conf.contains("all-proxy=http://127.0.0.1:44444\n"));
        assert!(conf.contains("all-proxy-user=pdm\n"));
        assert!(conf.contains("all-proxy-passwd=eg-tok\n"));

        let mut opts = serde_json::Map::new();
        opts.insert(
            "all-proxy".to_string(),
            serde_json::Value::String("http://127.0.0.1:44444".to_string()),
        );
        apply_range_proxy_override(&mut opts);
        assert_eq!(opts.get("all-proxy").and_then(|v| v.as_str()), Some(""));
    }

    #[test]
    fn test_scrub_session_auth_headers_strips_sensitive_lines() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_session_scrub_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let session_path = temp_dir.join("session.txt");
        fs::write(
            &session_path,
            "https://example.com/file.zip\n  out=file.zip\n  header=Cookie: sid=secret\n  header=Authorization: Bearer tok\n  all-proxy=http://127.0.0.1:8080\n  all-proxy-user=pdm\n  all-proxy-passwd=ephemeral-token\n  http-proxy=http://1.2.3.4:80\n  http-proxy-user=u\n  http-proxy-passwd=p\n  https-proxy=http://1.2.3.4:443\n  https-proxy-user=u\n  https-proxy-passwd=p\n  ftp-proxy=http://1.2.3.4:21\n  no-proxy=localhost\n  header=User-Agent: PDM\n",
        )
        .unwrap();

        scrub_session_auth_headers(&session_path);
        let after = fs::read_to_string(&session_path).unwrap();
        for forbidden in [
            "sid=secret",
            "Bearer tok",
            "ephemeral-token",
            "all-proxy=",
            "all-proxy-user=",
            "all-proxy-passwd=",
            "http-proxy=",
            "http-proxy-user=",
            "http-proxy-passwd=",
            "https-proxy=",
            "https-proxy-user=",
            "https-proxy-passwd=",
            "ftp-proxy=",
            "no-proxy=",
        ] {
            assert!(
                !after.contains(forbidden),
                "expected '{}' scrubbed from session.txt, got:\n{}",
                forbidden,
                after
            );
        }
        assert!(after.contains("header=User-Agent: PDM"));
        assert!(after.contains("out=file.zip"));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_derive_guarded_out_filename_sanitizes_untrusted_inputs() {
        let url =
            tauri_plugin_http::reqwest::Url::parse("https://cdn.example.com/CON%20.txt").unwrap();
        assert_eq!(
            derive_guarded_out_filename(Some("report\u{202E}fdp.exe"), &url),
            "reportfdp.exe"
        );
        assert_eq!(derive_guarded_out_filename(Some("..foo"), &url), "foo");
        assert_eq!(derive_guarded_out_filename(Some("   "), &url), "CON%20.txt");
        let root_url = tauri_plugin_http::reqwest::Url::parse("https://cdn.example.com/").unwrap();
        assert_eq!(derive_guarded_out_filename(None, &root_url), "download");
    }

    #[test]
    fn test_validate_guarded_extra_option_and_checksum() {
        assert!(validate_guarded_extra_option("check-certificate", "false").is_err());
        assert!(validate_guarded_extra_option("on-download-complete", "/bin/sh").is_err());
        assert!(validate_guarded_extra_option("split", "16\nheader=Evil: 1").is_err());
        assert!(validate_guarded_extra_option("split", "65").is_err());
        assert!(validate_guarded_extra_option("split", "0").is_err());
        assert_eq!(validate_guarded_extra_option("split", "16").unwrap(), "16");
        assert_eq!(
            validate_guarded_extra_option("continue", "true").unwrap(),
            "true"
        );
        assert_eq!(
            validate_guarded_extra_option("auto-file-renaming", "false").unwrap(),
            "false"
        );
        assert_eq!(
            validate_guarded_extra_option("allow-overwrite", "false").unwrap(),
            "false"
        );
        assert!(validate_guarded_extra_option("continue", "yes").is_err());
        assert_eq!(
            validate_guarded_extra_option("min-split-size", "1M").unwrap(),
            "1M"
        );
        assert!(validate_guarded_extra_option("min-split-size", "1MB").is_err());
        assert_eq!(
            validate_guarded_extra_option("stream-piece-selector", "inorder").unwrap(),
            "inorder"
        );
        assert!(validate_guarded_extra_option("stream-piece-selector", "evil").is_err());

        let sha256 = format!("sha-256={}", "a".repeat(64));
        assert_eq!(validate_aria2_checksum(&sha256).unwrap(), sha256);
        assert!(validate_aria2_checksum("sha-256=deadbeef").is_err());
        assert!(validate_aria2_checksum(&format!("{}\n", "a".repeat(32))).is_err());
        assert!(validate_aria2_checksum("crc32=12345678").is_err());
    }

    #[test]
    fn test_cross_origin_redirect_trims_referer_and_strips_auth() {
        let origin =
            tauri_plugin_http::reqwest::Url::parse("https://origin.example.com/private/path")
                .unwrap();
        let target =
            tauri_plugin_http::reqwest::Url::parse("https://cdn.other.org/asset.bin").unwrap();
        let headers = vec![
            ("Cookie".to_string(), "sid=secret".to_string()),
            ("Authorization".to_string(), "Bearer tok".to_string()),
            (
                "Referer".to_string(),
                "https://origin.example.com/secret/page?token=123".to_string(),
            ),
            ("User-Agent".to_string(), "PDM/1.0".to_string()),
        ];
        let cleaned = sanitize_headers_on_cross_origin_redirect(headers, &origin, &target);
        assert_eq!(
            cleaned,
            vec![
                (
                    "Referer".to_string(),
                    "https://origin.example.com/".to_string()
                ),
                ("User-Agent".to_string(), "PDM/1.0".to_string()),
            ]
        );
    }

    #[test]
    fn test_scrub_session_auth_headers_handles_whitespace_and_symlinks() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_session_ws_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        let session_path = temp_dir.join("session.txt");
        fs::write(
            &session_path,
            "https://example.com/file.zip\n  header=  Cookie: sid=ws\n  header=X-Api-Key: k\n  header=Accept: */*\n",
        )
        .unwrap();
        scrub_session_auth_headers(&session_path);
        let after = fs::read_to_string(&session_path).unwrap();
        assert!(!after.contains("sid=ws"));
        assert!(!after.contains("X-Api-Key"));
        assert!(after.contains("header=Accept: */*"));

        #[cfg(unix)]
        {
            let target = temp_dir.join("real.txt");
            let link = temp_dir.join("sym-session.txt");
            fs::write(&target, "  header=Cookie: keepme\n").unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            scrub_session_auth_headers(&link);
            assert!(fs::read_to_string(&target).unwrap().contains("keepme"));
        }

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_scrub_session_auth_headers_enforces_0600_mode() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_session_mode_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        // Unchanged session (no sensitive headers) must still be chmodded from 0644 -> 0600
        let clean_path = temp_dir.join("clean-session.txt");
        fs::write(
            &clean_path,
            "https://example.com/file.zip\n  out=file.zip\n",
        )
        .unwrap();
        fs::set_permissions(&clean_path, fs::Permissions::from_mode(0o644)).unwrap();
        scrub_session_auth_headers(&clean_path);
        let clean_mode = fs::metadata(&clean_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(clean_mode, 0o600);

        // Changed session (sensitive header stripped) must also end up at 0600
        let dirty_path = temp_dir.join("dirty-session.txt");
        fs::write(
            &dirty_path,
            "https://example.com/file.zip\n  header=Cookie: sid=secret\n  out=file.zip\n",
        )
        .unwrap();
        fs::set_permissions(&dirty_path, fs::Permissions::from_mode(0o644)).unwrap();
        scrub_session_auth_headers(&dirty_path);
        let dirty_mode = fs::metadata(&dirty_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(dirty_mode, 0o600);
        assert!(!fs::read_to_string(&dirty_path)
            .unwrap()
            .contains("sid=secret"));

        // Lifecycle shutdown must re-enforce 0600 on the tracked session file
        fs::set_permissions(&clean_path, fs::Permissions::from_mode(0o644)).unwrap();
        let lifecycle = Aria2Lifecycle::default();
        lifecycle.set_session_path(clean_path.clone());
        lifecycle.shutdown_and_kill();
        let after_shutdown_mode = fs::metadata(&clean_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(after_shutdown_mode, 0o600);

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_ensure_dir_mode_0700_and_file_mode_0600_refuse_symlinks() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_mode_helpers_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let data_dir = temp_dir.join("app-data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o755)).unwrap();
        ensure_dir_mode_0700(&data_dir);
        assert_eq!(
            fs::metadata(&data_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let target_dir = temp_dir.join("target-dir");
        fs::create_dir_all(&target_dir).unwrap();
        fs::set_permissions(&target_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let dir_link = temp_dir.join("link-dir");
        std::os::unix::fs::symlink(&target_dir, &dir_link).unwrap();
        ensure_dir_mode_0700(&dir_link);
        assert_eq!(
            fs::metadata(&target_dir).unwrap().permissions().mode() & 0o777,
            0o755
        );

        let regular_file = temp_dir.join("session.txt");
        fs::write(&regular_file, b"ok\n").unwrap();
        fs::set_permissions(&regular_file, fs::Permissions::from_mode(0o644)).unwrap();
        ensure_file_mode_0600(&regular_file);
        assert_eq!(
            fs::metadata(&regular_file).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let target_file = temp_dir.join("target.txt");
        fs::write(&target_file, b"keep\n").unwrap();
        fs::set_permissions(&target_file, fs::Permissions::from_mode(0o644)).unwrap();
        let file_link = temp_dir.join("link-file");
        std::os::unix::fs::symlink(&target_file, &file_link).unwrap();
        ensure_file_mode_0600(&file_link);
        assert_eq!(
            fs::metadata(&target_file).unwrap().permissions().mode() & 0o777,
            0o644
        );

        let _ = fs::remove_dir_all(temp_dir);
    }
}
