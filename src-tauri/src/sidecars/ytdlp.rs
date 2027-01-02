use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

use super::registry::{
    kill_child_process_tree, wait_for_signal_or_deadline, RegistryCleanupGuard,
    SidecarProcessRegistry,
};
use super::{path_for_cli, SidecarExecOutput, SidecarProgressPayload};

pub(super) const MAX_SIDECAR_OUTPUT_BYTES: usize = 512 * 1024;
pub(super) const MAX_BUFFERED_STDOUT_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_BUFFERED_STDERR_BYTES: usize = 1024 * 1024;
pub(super) const BUFFERED_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const SIDECAR_IDLE_STALL_TIMEOUT: Duration = Duration::from_secs(120);
pub(super) const MAX_EXTRACT_HEADER_VALUE_BYTES: usize = 1024;
pub(super) const DEFAULT_PLAYLIST_MAX_ITEMS: u32 = 50;
pub(super) const MAX_PLAYLIST_MAX_ITEMS: u32 = 200;
pub(super) const YTDLP_PROGRESS_TEMPLATE: &str = "download:PDM_PROGRESS:%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress._percent_str)s";
pub(super) const YTDLP_FILEPATH_PRINT_TEMPLATE: &str = "after_move:PDM_FILEPATH:%(filepath)s";

pub(super) fn has_node_on_path() -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    #[cfg(windows)]
    let bin_names = ["node.exe", "node.cmd", "node"];
    #[cfg(not(windows))]
    let bin_names = ["node"];

    std::env::split_paths(&path_var)
        .any(|dir| bin_names.iter().any(|name| dir.join(name).is_file()))
}

pub(super) fn has_binary_on_path(bin_names: &[&str]) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_var).any(|dir| {
        bin_names
            .iter()
            .any(|name| is_usable_sidecar_binary(&dir.join(name)))
    })
}

pub(super) fn has_system_ffmpeg_and_ffprobe() -> bool {
    #[cfg(windows)]
    let (ffmpeg_names, ffprobe_names) = (["ffmpeg.exe", "ffmpeg"], ["ffprobe.exe", "ffprobe"]);
    #[cfg(not(windows))]
    let (ffmpeg_names, ffprobe_names) = (["ffmpeg"], ["ffprobe"]);
    has_binary_on_path(&ffmpeg_names) && has_binary_on_path(&ffprobe_names)
}

pub(crate) fn should_use_bundled_ffmpeg_location(
    ffmpeg_path: &Path,
    system_ffmpeg_available: bool,
) -> bool {
    if !is_usable_sidecar_binary(ffmpeg_path) {
        return false;
    }
    #[cfg(windows)]
    let ffprobe_names = ["ffprobe.exe", "ffprobe"];
    #[cfg(not(windows))]
    let ffprobe_names = ["ffprobe"];

    let has_sibling_ffprobe = ffmpeg_path.parent().is_some_and(|dir| {
        ffprobe_names
            .iter()
            .any(|name| is_usable_sidecar_binary(&dir.join(name)))
    });
    has_sibling_ffprobe || !system_ffmpeg_available
}

#[derive(Default)]
pub(crate) struct YtdlpExtractOptions<'a> {
    pub(crate) cookies_path: Option<&'a Path>,
    pub(crate) proxy_config_path: Option<&'a Path>,
    pub(crate) user_agent: Option<&'a str>,
    pub(crate) referrer: Option<&'a str>,
}

pub(crate) fn sanitize_extract_header_value(raw: Option<&str>) -> Option<String> {
    let value = raw?;
    let mut cleaned = String::with_capacity(value.len().min(MAX_EXTRACT_HEADER_VALUE_BYTES));
    let mut pending_space = false;
    for ch in value.chars() {
        if ch.is_control() {
            continue;
        }
        if ch.is_whitespace() {
            if !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            if cleaned.len() + 1 > MAX_EXTRACT_HEADER_VALUE_BYTES {
                break;
            }
            cleaned.push(' ');
            pending_space = false;
        }
        if cleaned.len() + ch.len_utf8() > MAX_EXTRACT_HEADER_VALUE_BYTES {
            break;
        }
        cleaned.push(ch);
    }
    if cleaned.is_empty() || cleaned.starts_with('-') {
        None
    } else {
        Some(cleaned)
    }
}

pub(super) const PROGRESS_EMIT_MIN_INTERVAL: Duration = Duration::from_millis(100);

fn is_throttlable_progress_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.starts_with("PDM_PROGRESS:")
        || (trimmed.starts_with("[download]") && trimmed.contains('%'))
        || trimmed.starts_with("total_size=")
        || trimmed == "progress=continue"
}

fn is_final_progress_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed == "progress=end"
        || trimmed.starts_with("PDM_FILEPATH:")
        || trimmed.contains("100%")
        || trimmed.contains("100.0%")
}

pub(super) struct ProgressEmitThrottle {
    min_interval: Duration,
    last_emit: Option<Instant>,
    pending_line: Option<String>,
}

impl ProgressEmitThrottle {
    pub(super) fn new(min_interval: Duration) -> Self {
        Self {
            min_interval,
            last_emit: None,
            pending_line: None,
        }
    }

    pub(super) fn handle_line(&mut self, line: String, now: Instant, mut emit: impl FnMut(String)) {
        if is_final_progress_line(&line) || !is_throttlable_progress_line(&line) {
            if let Some(pending) = self.pending_line.take() {
                emit(pending);
            }
            self.last_emit = Some(now);
            emit(line);
            return;
        }

        let due = match self.last_emit {
            None => true,
            Some(prev) => now.saturating_duration_since(prev) >= self.min_interval,
        };
        if due {
            self.pending_line = None;
            self.last_emit = Some(now);
            emit(line);
        } else {
            self.pending_line = Some(line);
        }
    }

    pub(super) fn handle_immediate(
        &mut self,
        line: String,
        now: Instant,
        mut emit: impl FnMut(String),
    ) {
        if let Some(pending) = self.pending_line.take() {
            emit(pending);
        }
        self.last_emit = Some(now);
        emit(line);
    }

    pub(super) fn flush(&mut self, mut emit: impl FnMut(String)) {
        if let Some(pending) = self.pending_line.take() {
            emit(pending);
        }
    }
}

pub(crate) fn build_ytdlp_extract_args_with_options(
    validated_url: &str,
    include_node_runtime: bool,
    options: &YtdlpExtractOptions<'_>,
) -> Vec<String> {
    let mut args = vec![
        "--ignore-config".to_string(),
        "--no-cache-dir".to_string(),
        "-f".to_string(),
        "bestvideo+bestaudio/best".to_string(),
        "-J".to_string(),
        "--no-playlist".to_string(),
        "--no-warnings".to_string(),
        "--extractor-args".to_string(),
        "youtube:player_client=default".to_string(),
    ];
    if include_node_runtime {
        args.push("--js-runtimes".to_string());
        args.push("node".to_string());
    }
    if let Some(cookie_path) = options.cookies_path {
        args.push("--cookies".to_string());
        args.push(path_for_cli(cookie_path));
    }
    if let Some(proxy_cfg) = options.proxy_config_path {
        args.push("--config-location".to_string());
        args.push(path_for_cli(proxy_cfg));
    }
    if let Some(ua) = sanitize_extract_header_value(options.user_agent) {
        args.push("--user-agent".to_string());
        args.push(ua);
    }
    if let Some(referer) = sanitize_extract_header_value(options.referrer) {
        args.push("--referer".to_string());
        args.push(referer);
    }
    args.push("--no-exec".to_string());
    args.push("--".to_string());
    args.push(validated_url.to_string());
    args
}

pub(crate) fn validate_playlist_max_items(max_items: Option<u32>) -> Result<u32, String> {
    match max_items {
        None => Ok(DEFAULT_PLAYLIST_MAX_ITEMS),
        Some(n) if (1..=MAX_PLAYLIST_MAX_ITEMS).contains(&n) => Ok(n),
        Some(_) => Err(format!(
            "maxItems must be between 1 and {}",
            MAX_PLAYLIST_MAX_ITEMS
        )),
    }
}

pub(crate) fn build_ytdlp_playlist_args_with_options(
    validated_url: &str,
    max_items: Option<u32>,
    include_node_runtime: bool,
    options: &YtdlpExtractOptions<'_>,
) -> Result<Vec<String>, String> {
    let cap = validate_playlist_max_items(max_items)?;
    let mut args = vec![
        "--ignore-config".to_string(),
        "--no-cache-dir".to_string(),
        "--flat-playlist".to_string(),
        "--dump-single-json".to_string(),
        "--no-warnings".to_string(),
        "--playlist-end".to_string(),
        cap.to_string(),
    ];
    if include_node_runtime {
        args.push("--js-runtimes".to_string());
        args.push("node".to_string());
    }
    if let Some(cookie_path) = options.cookies_path {
        args.push("--cookies".to_string());
        args.push(path_for_cli(cookie_path));
    }
    if let Some(proxy_cfg) = options.proxy_config_path {
        args.push("--config-location".to_string());
        args.push(path_for_cli(proxy_cfg));
    }
    if let Some(ua) = sanitize_extract_header_value(options.user_agent) {
        args.push("--user-agent".to_string());
        args.push(ua);
    }
    if let Some(referer) = sanitize_extract_header_value(options.referrer) {
        args.push("--referer".to_string());
        args.push(referer);
    }
    args.push("--no-exec".to_string());
    args.push("--".to_string());
    args.push(validated_url.to_string());
    Ok(args)
}

#[cfg(test)]
pub(crate) fn build_ytdlp_extract_args_with_node(
    validated_url: &str,
    include_node_runtime: bool,
) -> Vec<String> {
    build_ytdlp_extract_args_with_options(
        validated_url,
        include_node_runtime,
        &YtdlpExtractOptions::default(),
    )
}

#[cfg(test)]
pub(crate) fn build_ytdlp_extract_args(validated_url: &str) -> Vec<String> {
    build_ytdlp_extract_args_with_node(validated_url, has_node_on_path())
}

#[derive(Default)]
pub(crate) struct YtdlpDownloadOptions<'a> {
    pub(crate) cookies_path: Option<&'a Path>,
    pub(crate) proxy_config_path: Option<&'a Path>,
    pub(crate) user_agent: Option<&'a str>,
    pub(crate) referrer: Option<&'a str>,
    pub(crate) ffmpeg_location: Option<&'a Path>,
    pub(crate) subtitle_langs: Option<&'a [String]>,
    pub(crate) include_auto_subs: bool,
    pub(crate) embed_subs: bool,
    pub(crate) embed_chapters: bool,
    pub(crate) embed_thumbnail: bool,
}

pub(crate) fn build_ytdlp_download_args_with_options(
    validated_stream_url: &str,
    output_dir: &Path,
    safe_filename: &str,
    format_id: Option<&str>,
    include_node_runtime: bool,
    options: &YtdlpDownloadOptions<'_>,
) -> Vec<String> {
    let mut args = vec![
        "--ignore-config".to_string(),
        "--no-cache-dir".to_string(),
        "--windows-filenames".to_string(),
        "--no-overwrites".to_string(),
        "-N".to_string(),
        "16".to_string(),
        "--no-playlist".to_string(),
        "--no-warnings".to_string(),
        "--newline".to_string(),
        "--no-simulate".to_string(),
        "--progress-template".to_string(),
        YTDLP_PROGRESS_TEMPLATE.to_string(),
        "--print".to_string(),
        YTDLP_FILEPATH_PRINT_TEMPLATE.to_string(),
        "--merge-output-format".to_string(),
        "mp4".to_string(),
        "--continue".to_string(),
        "--extractor-args".to_string(),
        "youtube:player_client=default".to_string(),
    ];
    if include_node_runtime {
        args.push("--js-runtimes".to_string());
        args.push("node".to_string());
    }
    if let Some(ffmpeg_path) = options.ffmpeg_location {
        args.push("--ffmpeg-location".to_string());
        args.push(path_for_cli(ffmpeg_path));
    }
    if let Some(cookie_path) = options.cookies_path {
        args.push("--cookies".to_string());
        args.push(path_for_cli(cookie_path));
    }
    if let Some(proxy_cfg) = options.proxy_config_path {
        args.push("--config-location".to_string());
        args.push(path_for_cli(proxy_cfg));
    }
    if let Some(ua) = sanitize_extract_header_value(options.user_agent) {
        args.push("--user-agent".to_string());
        args.push(ua);
    }
    if let Some(referer) = sanitize_extract_header_value(options.referrer) {
        args.push("--referer".to_string());
        args.push(referer);
    }
    if let Some(fid) = format_id {
        args.push("-f".to_string());
        args.push(fid.to_string());
    }
    if let Some(langs) = options.subtitle_langs.filter(|l| !l.is_empty()) {
        let mut deduped: Vec<&str> = Vec::with_capacity(langs.len());
        for lang in langs {
            let s = lang.as_str();
            if !deduped.contains(&s) {
                deduped.push(s);
            }
        }
        args.push("--write-subs".to_string());
        if options.include_auto_subs {
            args.push("--write-auto-subs".to_string());
        }
        args.push("--sub-langs".to_string());
        args.push(deduped.join(","));
        args.push("--sub-format".to_string());
        args.push("srt/vtt/best".to_string());
        if options.embed_subs {
            args.push("--embed-subs".to_string());
        }
    }
    if options.embed_chapters {
        args.push("--embed-chapters".to_string());
    }
    if options.embed_thumbnail {
        args.push("--embed-thumbnail".to_string());
    }
    let output_template = path_for_cli(&output_dir.join(safe_filename));
    args.push("-o".to_string());
    args.push(output_template);
    args.push("--no-exec".to_string());
    args.push("--".to_string());
    args.push(validated_stream_url.to_string());
    args
}

#[cfg(test)]
pub(crate) fn build_ytdlp_download_args_with_node(
    validated_stream_url: &str,
    output_dir: &Path,
    safe_filename: &str,
    format_id: Option<&str>,
    include_node_runtime: bool,
) -> Vec<String> {
    build_ytdlp_download_args_with_options(
        validated_stream_url,
        output_dir,
        safe_filename,
        format_id,
        include_node_runtime,
        &YtdlpDownloadOptions::default(),
    )
}

pub(super) fn append_bounded_line_with_limit(buf: &mut String, line: &str, max_bytes: usize) {
    if buf.len() >= max_bytes {
        return;
    }
    if !buf.is_empty() {
        if buf.len() + 1 >= max_bytes {
            return;
        }
        buf.push('\n');
    }
    let remaining = max_bytes.saturating_sub(buf.len());
    if line.len() <= remaining {
        buf.push_str(line);
    } else {
        let mut end = remaining;
        while end > 0 && !line.is_char_boundary(end) {
            end -= 1;
        }
        buf.push_str(&line[..end]);
    }
}

pub(super) fn append_bounded_line(buf: &mut String, line: &str) {
    append_bounded_line_with_limit(buf, line, MAX_SIDECAR_OUTPUT_BYTES);
}

pub(super) const MAX_CONCISE_STDERR_BYTES: usize = 512;

pub(crate) fn is_usable_sidecar_binary(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(crate) fn resolve_sidecar_binary_path(sidecar_name: &str) -> Option<PathBuf> {
    let exe_path = std::env::current_exe().ok()?;
    let exe_dir = exe_path.parent()?;
    // Mirror tauri-plugin-shell relative_command_path: tests live under target/<profile>/deps/.
    let base_dir = if exe_dir.ends_with("deps") {
        exe_dir.parent().unwrap_or(exe_dir)
    } else {
        exe_dir
    };
    let command_path = base_dir.join(sidecar_name);
    #[cfg(windows)]
    let command_path = {
        let already_exe = command_path.extension().is_some_and(|ext| ext == "exe");
        if !already_exe {
            let mut os_name = command_path.into_os_string();
            os_name.push(".exe");
            PathBuf::from(os_name)
        } else {
            command_path
        }
    };
    Some(command_path)
}

#[cfg(windows)]
pub(crate) const YTDLP_MANAGED_BIN_NAME: &str = "yt-dlp.exe";
#[cfg(not(windows))]
pub(crate) const YTDLP_MANAGED_BIN_NAME: &str = "yt-dlp";

#[cfg(unix)]
const TRUSTED_SYSTEM_YTDLP_PATHS: &[&str] = &["/usr/bin/yt-dlp", "/usr/local/bin/yt-dlp"];
const YTDLP_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(unix)]
pub(crate) fn resolve_trusted_system_ytdlp_path() -> Option<PathBuf> {
    TRUSTED_SYSTEM_YTDLP_PATHS
        .iter()
        .find_map(|candidate| crate::aria2::validate_trusted_system_binary(Path::new(candidate)))
}

#[cfg(not(unix))]
pub(crate) fn resolve_trusted_system_ytdlp_path() -> Option<PathBuf> {
    None
}

/// Parses a strictly numeric dot-separated `yt-dlp --version` string (e.g. `2025.01.26`
/// or `2025.01.26.232954`). Returns `None` on malformed or suffixed pre-release tokens so
/// version comparisons fail closed.
pub(crate) fn parse_ytdlp_version(stdout: &str) -> Option<Vec<u32>> {
    let line = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    let token = line.split_whitespace().next()?;
    let mut parts = Vec::new();
    for seg in token.split('.') {
        if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        parts.push(seg.parse::<u32>().ok()?);
    }
    if parts.len() >= 3 {
        Some(parts)
    } else {
        None
    }
}

/// Returns `true` when both versions parse cleanly and `system_version >= managed_version`.
/// Fails closed to `false` (keep managed copy) when either version is unknown.
pub(crate) fn should_prefer_system_ytdlp(
    managed_version: Option<&[u32]>,
    system_version: Option<&[u32]>,
) -> bool {
    matches!((managed_version, system_version), (Some(managed), Some(sys)) if sys >= managed)
}

fn probe_ytdlp_version_segments(program: &Path) -> Option<Vec<u32>> {
    let out = crate::diagnostics::run_probe_with_timeout(
        program,
        &["--version"],
        YTDLP_VERSION_PROBE_TIMEOUT,
    )?;
    parse_ytdlp_version(&out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum YtdlpBinarySource {
    Managed(PathBuf),
    Bundled(PathBuf),
    System(PathBuf),
    Missing,
}

/// Checks that a user-managed override binary exists inside a real (non-symlink) parent
/// directory, is a regular non-symlink non-empty file, and on Unix is executable and
/// neither group- nor world-writable.
pub(crate) fn is_valid_managed_binary(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    let Ok(parent_meta) = fs::symlink_metadata(parent) else {
        return false;
    };
    if parent_meta.file_type().is_symlink() || !parent_meta.is_dir() {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        (mode & 0o111) != 0 && (mode & 0o022) == 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Ensures `app_local_data_dir()/bin` exists, is not a symlink, and has `0700` permissions on Unix.
pub(crate) fn ensure_managed_bin_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if !meta.file_type().is_dir() {
            return Err(format!(
                "Managed bin path '{}' exists and is not a regular directory",
                dir.display()
            ));
        }
    } else {
        fs::create_dir_all(dir).map_err(|e| {
            format!(
                "Failed to create managed bin directory '{}': {}",
                dir.display(),
                e
            )
        })?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(dir).map_err(|e| {
            format!(
                "Failed to inspect managed bin directory '{}': {}",
                dir.display(),
                e
            )
        })?;
        if !meta.file_type().is_dir() {
            return Err(format!(
                "Managed bin path '{}' is not a regular directory",
                dir.display()
            ));
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "Failed to enforce 0700 permissions on '{}': {}",
                dir.display(),
                e
            )
        })?;
    }
    Ok(())
}

pub(crate) fn managed_ytdlp_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join("bin").join(YTDLP_MANAGED_BIN_NAME))
}

/// Resolution order for `yt-dlp`:
/// (1) trusted system `yt-dlp` when its version is `>=` the managed copy (no stale shadowing),
/// (2) managed override, (3) bundled `pdm-yt-dlp`, (4) system `yt-dlp`.
pub(crate) fn resolve_ytdlp_binary_order_with_versions(
    managed: Option<&Path>,
    bundled: Option<&Path>,
    system: Option<&Path>,
    managed_version: Option<&[u32]>,
    system_version: Option<&[u32]>,
) -> YtdlpBinarySource {
    let valid_managed = managed.filter(|p| is_valid_managed_binary(p));
    let valid_system = system.filter(|p| is_usable_sidecar_binary(p));
    if let Some(m) = valid_managed {
        if let Some(s) = valid_system {
            if should_prefer_system_ytdlp(managed_version, system_version) {
                return YtdlpBinarySource::System(s.to_path_buf());
            }
        }
        return YtdlpBinarySource::Managed(m.to_path_buf());
    }
    if let Some(b) = bundled.filter(|p| is_usable_sidecar_binary(p)) {
        return YtdlpBinarySource::Bundled(b.to_path_buf());
    }
    if let Some(s) = valid_system {
        return YtdlpBinarySource::System(s.to_path_buf());
    }
    YtdlpBinarySource::Missing
}

/// Resolution order for `yt-dlp`: (1) managed override -> (2) bundled `pdm-yt-dlp` -> (3) system `yt-dlp`.
pub(crate) fn resolve_ytdlp_binary_order(
    managed: Option<&Path>,
    bundled: Option<&Path>,
    system: Option<&Path>,
) -> YtdlpBinarySource {
    resolve_ytdlp_binary_order_with_versions(managed, bundled, system, None, None)
}

pub(crate) fn has_usable_sidecar(sidecar_name: &str) -> bool {
    resolve_sidecar_binary_path(sidecar_name).is_some_and(|path| is_usable_sidecar_binary(&path))
}

pub(super) fn concise_stderr(stderr: &str) -> String {
    let trimmed = stderr.trim();
    if trimmed.len() <= MAX_CONCISE_STDERR_BYTES {
        return trimmed.to_string();
    }
    let mut end = MAX_CONCISE_STDERR_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &trimmed[..end])
}

pub(super) fn ytdlp_stderr_hint(stderr: &str) -> Option<&'static str> {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("javascript runtime")
        || lower.contains("nsig")
        || lower.contains("deno")
        || lower.contains("nodejs")
        || (lower.contains("node")
            && (lower.contains("runtime")
                || lower.contains("youtube")
                || lower.contains("extract")
                || lower.contains("js")))
    {
        Some("Hint: Install nodejs or deno so yt-dlp can solve YouTube JavaScript challenges.")
    } else if lower.contains("sign in") {
        Some("Hint: YouTube may require authentication or an updated yt-dlp; try updating yt-dlp or passing browser cookies.")
    } else {
        None
    }
}

pub(super) fn is_command_not_found_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("no such file or directory")
        || lower.contains("notfound")
        || lower.contains("not found")
        || lower.contains("os error 2")
        || lower.contains("cannot find the file")
}

pub(super) fn format_system_only_ytdlp_error(
    system_res: &Result<SidecarExecOutput, String>,
) -> String {
    match system_res {
        Ok(out) => {
            let detail = concise_stderr(&out.stderr);
            let mut msg = if detail.is_empty() {
                format!("yt-dlp failed (code {})", out.code)
            } else {
                format!("yt-dlp failed (code {}): {}", out.code, detail)
            };
            if let Some(hint) = ytdlp_stderr_hint(&out.stderr) {
                msg.push(' ');
                msg.push_str(hint);
            }
            msg
        }
        Err(err) => {
            if is_command_not_found_error(err) {
                "yt-dlp is not installed on this system. Install yt-dlp (and nodejs/deno for YouTube) to download streaming media.".to_string()
            } else {
                format!("yt-dlp failed: {}", concise_stderr(err))
            }
        }
    }
}

pub(super) fn is_non_fallback_sidecar_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("timed out")
        || lower.contains("exceeded maximum allowed size")
        || lower.contains("cancelled")
        || lower.contains("stalled")
}

pub(super) fn should_fallback_to_system_ytdlp(
    sidecar_res: &Result<SidecarExecOutput, String>,
) -> bool {
    // Only fall back to system yt-dlp when the bundled sidecar fails to spawn / is missing,
    // not on normal non-zero exits (e.g. HTTP 404 or video unavailable), timeouts, overflows,
    // cancellations, or idle stalls.
    match sidecar_res {
        Ok(_) => false,
        Err(err) => !is_non_fallback_sidecar_error(err),
    }
}

pub(super) fn format_ytdlp_failure_message(
    sidecar_res: &Result<SidecarExecOutput, String>,
    system_res: &Result<SidecarExecOutput, String>,
) -> String {
    let describe_attempt = |label: &str, res: &Result<SidecarExecOutput, String>| -> String {
        match res {
            Ok(out) => {
                let err_detail = concise_stderr(&out.stderr);
                if err_detail.is_empty() {
                    format!("{} exited with code {}", label, out.code)
                } else {
                    format!("{} exited with code {}: {}", label, out.code, err_detail)
                }
            }
            Err(err) => format!("{} failed: {}", label, concise_stderr(err)),
        }
    };

    let mut msg = match (sidecar_res, system_res) {
        (Ok(side), Ok(sys)) => {
            let side_err = concise_stderr(&side.stderr);
            let sys_err = concise_stderr(&sys.stderr);
            if sys_err.is_empty() && !side_err.is_empty() {
                format!(
                    "yt-dlp failed (sidecar code {}: {}; system code {})",
                    side.code, side_err, sys.code
                )
            } else if side_err.is_empty() || side_err == sys_err {
                format!("yt-dlp exited with code {}: {}", sys.code, sys_err)
            } else {
                format!(
                    "yt-dlp exited with code {}: {} (bundled sidecar code {}: {})",
                    sys.code, sys_err, side.code, side_err
                )
            }
        }
        (Ok(side), Err(sys_err)) => {
            let side_err = concise_stderr(&side.stderr);
            if side_err.is_empty() {
                format!(
                    "yt-dlp sidecar exited with code {} and system fallback failed: {}",
                    side.code, sys_err
                )
            } else {
                format!(
                    "yt-dlp exited with code {}: {} (system fallback unavailable: {})",
                    side.code, side_err, sys_err
                )
            }
        }
        (Err(_), Ok(sys)) => describe_attempt("yt-dlp", &Ok(sys.clone())),
        (Err(side_err), Err(sys_err)) => format!(
            "Failed to execute yt-dlp (sidecar: {}; system: {})",
            side_err, sys_err
        ),
    };

    let hint = system_res
        .as_ref()
        .ok()
        .and_then(|out| ytdlp_stderr_hint(&out.stderr))
        .or_else(|| {
            sidecar_res
                .as_ref()
                .ok()
                .and_then(|out| ytdlp_stderr_hint(&out.stderr))
        });
    if let Some(h) = hint {
        msg.push(' ');
        msg.push_str(h);
    }
    msg
}

pub(super) fn select_ytdlp_outcome(
    sidecar_res: Option<Result<SidecarExecOutput, String>>,
    system_res: Option<Result<SidecarExecOutput, String>>,
) -> Result<SidecarExecOutput, String> {
    let Some(side_res) = sidecar_res else {
        let Some(sys_res) = system_res else {
            return Err(
                "yt-dlp is not installed on this system. Install yt-dlp (and nodejs/deno for YouTube) to download streaming media.".to_string(),
            );
        };
        if let Ok(ref sys_out) = sys_res {
            if sys_out.code == 0 {
                return sys_res;
            }
        }
        return Err(format_system_only_ytdlp_error(&sys_res));
    };

    if let Ok(ref out) = side_res {
        if out.code == 0 {
            return side_res;
        }
    }

    let Some(sys_res) = system_res else {
        return match side_res {
            Ok(out) => {
                let mut msg = format!(
                    "yt-dlp exited with code {}: {}",
                    out.code,
                    concise_stderr(&out.stderr)
                );
                if let Some(hint) = ytdlp_stderr_hint(&out.stderr) {
                    msg.push(' ');
                    msg.push_str(hint);
                }
                Err(msg)
            }
            Err(err) => Err(err),
        };
    };

    if let Ok(ref sys_out) = sys_res {
        if sys_out.code == 0 {
            return sys_res;
        }
    }

    Err(format_ytdlp_failure_message(&side_res, &sys_res))
}

async fn run_command_streaming_once(
    app: &tauri::AppHandle,
    cmd_res: Result<tauri_plugin_shell::process::Command, tauri_plugin_shell::Error>,
    label: &str,
    task_id: &str,
    progress_event: &str,
    registry: Option<&SidecarProcessRegistry>,
    idle_timeout: Duration,
) -> Result<SidecarExecOutput, String> {
    let cmd = cmd_res.map_err(|e| format!("Failed to create {} command: {}", label, e))?;
    let (mut rx, child) = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {}", label, e))?;

    let (reg_token, cancelled_flag, local_child_slot, _guard) = if let Some(reg) = registry {
        let (token, flag) = reg.register(task_id, child);
        let guard = RegistryCleanupGuard {
            registry: reg,
            task_id: task_id.to_string(),
            token,
        };
        (Some(token), flag, None, Some(guard))
    } else {
        (
            None,
            Arc::new(AtomicBool::new(false)),
            Some(Arc::new(Mutex::new(Some(child)))),
            None,
        )
    };

    let start_instant = Instant::now();
    let last_activity_ms = Arc::new(AtomicU64::new(0));
    let stalled = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));

    let wd_done = Arc::clone(&done);
    let wd_stalled = Arc::clone(&stalled);
    let wd_last = Arc::clone(&last_activity_ms);
    let wd_registry = registry.cloned();
    let wd_task_id = task_id.to_string();
    let wd_local_slot = local_child_slot.clone();
    if let Err(err) = std::thread::Builder::new()
        .name("pdm-sidecar-stall-watchdog".to_string())
        .spawn(move || {
            let poll = Duration::from_secs(1).min(idle_timeout);
            while !wd_done.load(Ordering::Acquire) {
                std::thread::sleep(poll);
                if wd_done.load(Ordering::Acquire) {
                    break;
                }
                let elapsed_ms = start_instant.elapsed().as_millis() as u64;
                let last_ms = wd_last.load(Ordering::Acquire);
                if elapsed_ms.saturating_sub(last_ms) >= idle_timeout.as_millis() as u64 {
                    wd_stalled.store(true, Ordering::Release);
                    if let (Some(ref reg), Some(tok)) = (&wd_registry, reg_token) {
                        if let Some(c) = reg.take_child_for_token(&wd_task_id, tok) {
                            kill_child_process_tree(c);
                        }
                    } else if let Some(ref slot) = wd_local_slot {
                        if let Ok(mut guard) = slot.lock() {
                            if let Some(c) = guard.take() {
                                kill_child_process_tree(c);
                            }
                        }
                    }
                    break;
                }
            }
        })
    {
        log::warn!(
            "Failed to spawn sidecar stall watchdog for {} ({}): {}",
            label,
            task_id,
            err
        );
        if let (Some(reg), Some(tok)) = (registry, reg_token) {
            if let Some(c) = reg.take_child_for_token(task_id, tok) {
                kill_child_process_tree(c);
            }
        } else if let Some(slot) = local_child_slot {
            if let Ok(mut guard) = slot.lock() {
                if let Some(c) = guard.take() {
                    kill_child_process_tree(c);
                }
            }
        }
        return Err(format!(
            "Failed to start stall watchdog for {}: {}",
            label, err
        ));
    }

    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut terminated_code: Option<i32> = None;
    let mut proc_error: Option<String> = None;
    let mut progress_throttle = ProgressEmitThrottle::new(PROGRESS_EMIT_MIN_INTERVAL);

    let emit_progress = |line: String| {
        let _ = app.emit(
            progress_event,
            SidecarProgressPayload {
                task_id: task_id.to_string(),
                line,
            },
        );
    };

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                last_activity_ms.store(
                    start_instant.elapsed().as_millis() as u64,
                    Ordering::Release,
                );
                let line = String::from_utf8_lossy(&bytes).into_owned();
                append_bounded_line(&mut stdout, &line);
                progress_throttle.handle_line(line, Instant::now(), emit_progress);
            }
            CommandEvent::Stderr(bytes) => {
                last_activity_ms.store(
                    start_instant.elapsed().as_millis() as u64,
                    Ordering::Release,
                );
                let line = String::from_utf8_lossy(&bytes).into_owned();
                append_bounded_line(&mut stderr, &line);
                progress_throttle.handle_immediate(line, Instant::now(), emit_progress);
            }
            CommandEvent::Terminated(payload) => {
                terminated_code = Some(payload.code.unwrap_or(1));
            }
            CommandEvent::Error(err) => {
                append_bounded_line(&mut stderr, &err);
                proc_error = Some(err);
            }
            _ => {}
        }
    }

    progress_throttle.flush(emit_progress);
    done.store(true, Ordering::Release);

    if cancelled_flag.load(Ordering::Acquire) {
        return Err("Download cancelled".to_string());
    }
    if stalled.load(Ordering::Acquire) {
        return Err(format!(
            "{} stalled (no output for {}s)",
            label,
            idle_timeout.as_secs()
        ));
    }

    match terminated_code {
        Some(code) => Ok(SidecarExecOutput {
            code,
            stdout,
            stderr,
        }),
        None => {
            Err(proc_error
                .unwrap_or_else(|| format!("{} exited without termination status", label)))
        }
    }
}

#[cfg(any(target_os = "linux", test))]
enum BufferedEvent {
    Shell(CommandEvent),
    Eof,
    Timeout,
}

async fn run_command_buffered_once(
    cmd_res: Result<tauri_plugin_shell::process::Command, tauri_plugin_shell::Error>,
    label: &str,
) -> Result<SidecarExecOutput, String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Condvar, Mutex};

    let cmd = cmd_res.map_err(|e| format!("Failed to create {} command: {}", label, e))?;
    let (mut rx, child) = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn {}: {}", label, e))?;

    let (event_tx, mut event_rx) = tauri::async_runtime::channel::<BufferedEvent>(64);
    let forwarder_tx = event_tx.clone();
    let forwarder = tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if forwarder_tx.send(BufferedEvent::Shell(ev)).await.is_err() {
                break;
            }
        }
        let _ = forwarder_tx.send(BufferedEvent::Eof).await;
    });

    let child_slot = Arc::new(Mutex::new(Some(child)));
    let timed_out = Arc::new(AtomicBool::new(false));
    let watchdog_signal = Arc::new((Mutex::new(false), Condvar::new()));

    let watchdog_child = Arc::clone(&child_slot);
    let watchdog_timed_out = Arc::clone(&timed_out);
    let watchdog_sig = Arc::clone(&watchdog_signal);
    let watchdog_tx = event_tx.clone();
    if let Err(err) = std::thread::Builder::new()
        .name("pdm-sidecar-watchdog".to_string())
        .spawn(move || {
            if !wait_for_signal_or_deadline(&watchdog_sig, BUFFERED_COMMAND_TIMEOUT) {
                watchdog_timed_out.store(true, Ordering::Release);
                if let Ok(mut slot) = watchdog_child.lock() {
                    if let Some(c) = slot.take() {
                        kill_child_process_tree(c);
                    }
                }
                let _ = watchdog_tx.blocking_send(BufferedEvent::Timeout);
            }
        })
    {
        log::warn!(
            "Failed to spawn sidecar watchdog thread for {}: {}",
            label,
            err
        );
        if let Ok(mut slot) = child_slot.lock() {
            if let Some(c) = slot.take() {
                kill_child_process_tree(c);
            }
        }
        drop(event_tx);
        drop(event_rx);
        forwarder.abort();
        return Err(format!("Failed to start watchdog for {}: {}", label, err));
    }
    drop(event_tx);

    let mut stdout = Vec::new();
    let mut stderr = String::new();
    let mut terminated_code: Option<i32> = None;
    let mut proc_error: Option<String> = None;
    let mut stdout_overflow = false;

    while let Some(event) = event_rx.recv().await {
        match event {
            BufferedEvent::Timeout | BufferedEvent::Eof => {
                break;
            }
            BufferedEvent::Shell(CommandEvent::Stdout(bytes)) => {
                if stdout.len().saturating_add(bytes.len()).saturating_add(1)
                    > MAX_BUFFERED_STDOUT_BYTES
                {
                    stdout_overflow = true;
                    if let Ok(mut slot) = child_slot.lock() {
                        if let Some(c) = slot.take() {
                            kill_child_process_tree(c);
                        }
                    }
                    break;
                }
                if !stdout.is_empty() {
                    stdout.push(b'\n');
                }
                stdout.extend_from_slice(&bytes);
            }
            BufferedEvent::Shell(CommandEvent::Stderr(bytes)) => {
                let line = String::from_utf8_lossy(&bytes);
                append_bounded_line_with_limit(&mut stderr, &line, MAX_BUFFERED_STDERR_BYTES);
            }
            BufferedEvent::Shell(CommandEvent::Terminated(payload)) => {
                terminated_code = Some(payload.code.unwrap_or(1));
            }
            BufferedEvent::Shell(CommandEvent::Error(err)) => {
                append_bounded_line_with_limit(&mut stderr, &err, MAX_BUFFERED_STDERR_BYTES);
                proc_error = Some(err);
            }
            BufferedEvent::Shell(_) => {}
        }
    }

    drop(event_rx);
    forwarder.abort();

    // Signal watchdog to exit immediately if still waiting.
    {
        let (lock, cvar) = &*watchdog_signal;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }

    if timed_out.load(Ordering::Acquire) {
        return Err(format!(
            "{} timed out after {}s",
            label,
            BUFFERED_COMMAND_TIMEOUT.as_secs()
        ));
    }

    if stdout_overflow {
        return Err(format!(
            "{} stdout exceeded maximum allowed size ({} MiB)",
            label,
            MAX_BUFFERED_STDOUT_BYTES / (1024 * 1024)
        ));
    }

    match terminated_code {
        Some(code) => Ok(SidecarExecOutput {
            code,
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr,
        }),
        None => {
            Err(proc_error
                .unwrap_or_else(|| format!("{} exited without termination status", label)))
        }
    }
}

/// Returns cleared proxy env vars so child `yt-dlp` never inherits host proxy or
/// `NO_PROXY` bypass settings.
pub(crate) fn cleared_ytdlp_proxy_env() -> Vec<(String, String)> {
    vec![
        ("HTTP_PROXY".to_string(), String::new()),
        ("HTTPS_PROXY".to_string(), String::new()),
        ("ALL_PROXY".to_string(), String::new()),
        ("http_proxy".to_string(), String::new()),
        ("https_proxy".to_string(), String::new()),
        ("all_proxy".to_string(), String::new()),
        ("NO_PROXY".to_string(), String::new()),
        ("no_proxy".to_string(), String::new()),
    ]
}

/// Builds child-process proxy environment variables for `yt-dlp` so the ephemeral
/// loopback egress token never appears in OS process `argv` / `ps` listings.
pub(crate) fn build_ytdlp_proxy_env(proxy_url: &str, token: &str) -> Vec<(String, String)> {
    let auth_url = if let Some(rest) = proxy_url.strip_prefix("http://") {
        format!("http://pdm:{}@{}", token, rest)
    } else if let Some(rest) = proxy_url.strip_prefix("https://") {
        format!("https://pdm:{}@{}", token, rest)
    } else {
        proxy_url.to_string()
    };
    vec![
        ("HTTP_PROXY".to_string(), auth_url.clone()),
        ("HTTPS_PROXY".to_string(), auth_url.clone()),
        ("ALL_PROXY".to_string(), auth_url.clone()),
        ("http_proxy".to_string(), auth_url.clone()),
        ("https_proxy".to_string(), auth_url.clone()),
        ("all_proxy".to_string(), auth_url),
        ("NO_PROXY".to_string(), String::new()),
        ("no_proxy".to_string(), String::new()),
    ]
}

pub(super) async fn run_ytdlp_with_fallback(
    app: &tauri::AppHandle,
    args: &[String],
    proxy_env: &[(String, String)],
    streaming_progress: Option<(&str, &str, Option<&SidecarProcessRegistry>)>,
) -> Result<SidecarExecOutput, String> {
    let managed_opt = managed_ytdlp_path(app).filter(|p| is_valid_managed_binary(p));
    let trusted_system_opt = resolve_trusted_system_ytdlp_path();

    // 1. User-managed yt-dlp override unless trusted system yt-dlp is >= managed version
    if let Some(managed_path) = managed_opt {
        let (prefer_system, managed_ver, system_ver) =
            if let Some(ref sys_path) = trusted_system_opt {
                let m_path = managed_path.clone();
                let s_path = sys_path.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let m_ver = probe_ytdlp_version_segments(&m_path);
                    let s_ver = probe_ytdlp_version_segments(&s_path);
                    let prefer = should_prefer_system_ytdlp(m_ver.as_deref(), s_ver.as_deref());
                    (prefer, m_ver, s_ver)
                })
                .await
                .unwrap_or((false, None, None))
            } else {
                (false, None, None)
            };

        if prefer_system {
            if let Some(ref sys_path) = trusted_system_opt {
                log::info!(
                    "Using trusted system yt-dlp ({:?}) at '{}' over managed copy ({:?})",
                    system_ver,
                    sys_path.display(),
                    managed_ver
                );
                let sys_cmd = Ok(app
                    .shell()
                    .command(sys_path.as_os_str())
                    .args(args)
                    .envs(proxy_env.iter().map(|(k, v)| (k.as_str(), v.as_str()))));
                let sys_res = match streaming_progress {
                    Some((task_id, progress_event, registry)) => {
                        run_command_streaming_once(
                            app,
                            sys_cmd,
                            "yt-dlp",
                            task_id,
                            progress_event,
                            registry,
                            SIDECAR_IDLE_STALL_TIMEOUT,
                        )
                        .await
                    }
                    None => run_command_buffered_once(sys_cmd, "yt-dlp").await,
                };
                return select_ytdlp_outcome(None, Some(sys_res));
            }
        }

        let managed_cmd = Ok(app
            .shell()
            .command(managed_path.as_os_str())
            .args(args)
            .envs(proxy_env.iter().map(|(k, v)| (k.as_str(), v.as_str()))));
        let res = match streaming_progress {
            Some((task_id, progress_event, registry)) => {
                run_command_streaming_once(
                    app,
                    managed_cmd,
                    "yt-dlp (managed)",
                    task_id,
                    progress_event,
                    registry,
                    SIDECAR_IDLE_STALL_TIMEOUT,
                )
                .await
            }
            None => run_command_buffered_once(managed_cmd, "yt-dlp (managed)").await,
        };
        if !should_fallback_to_system_ytdlp(&res) {
            return select_ytdlp_outcome(Some(res), None);
        }
        if let Err(err) = &res {
            log::warn!(
                "Managed yt-dlp override failed to spawn ({}), falling back to bundled/system yt-dlp",
                err
            );
        }
    }

    // 2. Bundled pdm-yt-dlp sidecar
    let sidecar_res = if has_usable_sidecar("pdm-yt-dlp") {
        let sidecar_cmd = app.shell().sidecar("pdm-yt-dlp").map(|cmd| {
            cmd.args(args)
                .envs(proxy_env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        });
        let res = match streaming_progress {
            Some((task_id, progress_event, registry)) => {
                run_command_streaming_once(
                    app,
                    sidecar_cmd,
                    "pdm-yt-dlp",
                    task_id,
                    progress_event,
                    registry,
                    SIDECAR_IDLE_STALL_TIMEOUT,
                )
                .await
            }
            None => run_command_buffered_once(sidecar_cmd, "pdm-yt-dlp").await,
        };

        if !should_fallback_to_system_ytdlp(&res) {
            return select_ytdlp_outcome(Some(res), None);
        }

        match &res {
            Ok(out) => log::warn!(
                "Sidecar 'pdm-yt-dlp' exited with code {}, falling back to system 'yt-dlp'",
                out.code
            ),
            Err(err) => log::warn!(
                "Sidecar 'pdm-yt-dlp' failed ({}), falling back to system 'yt-dlp'",
                err
            ),
        }
        Some(res)
    } else {
        log::info!("Bundled pdm-yt-dlp sidecar is absent; using system yt-dlp");
        None
    };

    let system_program = trusted_system_opt
        .as_deref()
        .map(|p| p.as_os_str())
        .unwrap_or_else(|| std::ffi::OsStr::new("yt-dlp"));
    let system_cmd = Ok(app
        .shell()
        .command(system_program)
        .args(args)
        .envs(proxy_env.iter().map(|(k, v)| (k.as_str(), v.as_str()))));
    let system_res = match streaming_progress {
        Some((task_id, progress_event, registry)) => {
            run_command_streaming_once(
                app,
                system_cmd,
                "yt-dlp",
                task_id,
                progress_event,
                registry,
                SIDECAR_IDLE_STALL_TIMEOUT,
            )
            .await
        }
        None => run_command_buffered_once(system_cmd, "yt-dlp").await,
    };

    select_ytdlp_outcome(sidecar_res, Some(system_res))
}

pub(super) async fn run_sidecar_streaming(
    app: &tauri::AppHandle,
    sidecar_name: &str,
    fallback_cmd: &str,
    args: &[String],
    task_id: &str,
    progress_event: &str,
) -> Result<SidecarExecOutput, String> {
    let run_system = || async {
        let fallback = Ok(app.shell().command(fallback_cmd).args(args));
        run_command_streaming_once(
            app,
            fallback,
            fallback_cmd,
            task_id,
            progress_event,
            None,
            SIDECAR_IDLE_STALL_TIMEOUT,
        )
        .await
        .map_err(|err| {
            if is_command_not_found_error(&err) {
                format!(
                    "{} is not installed on this system. Install {} to enable media muxing.",
                    fallback_cmd, fallback_cmd
                )
            } else {
                format!("{} failed: {}", fallback_cmd, concise_stderr(&err))
            }
        })
    };

    if !has_usable_sidecar(sidecar_name) {
        log::info!(
            "Bundled sidecar is empty/missing; using system {}",
            fallback_cmd
        );
        return run_system().await;
    }

    let sidecar_cmd = app.shell().sidecar(sidecar_name).map(|cmd| cmd.args(args));
    match run_command_streaming_once(
        app,
        sidecar_cmd,
        sidecar_name,
        task_id,
        progress_event,
        None,
        SIDECAR_IDLE_STALL_TIMEOUT,
    )
    .await
    {
        Ok(out) => Ok(out),
        Err(sidecar_err) => {
            if is_non_fallback_sidecar_error(&sidecar_err) {
                return Err(sidecar_err);
            }
            log::warn!(
                "Sidecar '{}' spawn failed ({}), falling back to system '{}'",
                sidecar_name,
                sidecar_err,
                fallback_cmd
            );
            run_system().await
        }
    }
}
