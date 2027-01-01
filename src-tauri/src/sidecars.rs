use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tauri_plugin_http::reqwest;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

use crate::net_security::{validate_public_url_dns, validate_public_url_syntax};
use crate::range_proxy::RangeProxyState;

const MAX_SIDECAR_OUTPUT_BYTES: usize = 512 * 1024;
const MAX_BUFFERED_STDOUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_BUFFERED_STDERR_BYTES: usize = 1024 * 1024;
const BUFFERED_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const SIDECAR_IDLE_STALL_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_TASK_ID_LEN: usize = 64;
const MAX_FORMAT_ID_LEN: usize = 64;
const MAX_COOKIE_HEADER_BYTES: usize = 32 * 1024;
const MAX_EXTRACT_HEADER_VALUE_BYTES: usize = 1024;
const DEFAULT_PLAYLIST_MAX_ITEMS: u32 = 50;
const MAX_PLAYLIST_MAX_ITEMS: u32 = 200;
const YTDLP_PROGRESS_TEMPLATE: &str = "download:PDM_PROGRESS:%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress._percent_str)s";

struct RegisteredSidecarChild {
    token: u64,
    child: Option<CommandChild>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Clone, Default)]
pub struct SidecarProcessRegistry {
    next_token: Arc<AtomicU64>,
    children: Arc<Mutex<HashMap<String, RegisteredSidecarChild>>>,
}

impl SidecarProcessRegistry {
    fn alloc_token(&self) -> u64 {
        self.next_token.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn register(&self, task_id: &str, child: CommandChild) -> (u64, Arc<AtomicBool>) {
        let token = self.alloc_token();
        let cancelled = Arc::new(AtomicBool::new(false));
        let replaced = {
            let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(
                task_id.to_string(),
                RegisteredSidecarChild {
                    token,
                    child: Some(child),
                    cancelled: Arc::clone(&cancelled),
                },
            )
        };
        if let Some(mut old) = replaced {
            old.cancelled.store(true, Ordering::Release);
            if let Some(prev_child) = old.child.take() {
                kill_child_process_tree(prev_child);
            }
        }
        (token, cancelled)
    }

    fn take_child_for_token(&self, task_id: &str, token: u64) -> Option<CommandChild> {
        let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        let entry = guard.get_mut(task_id)?;
        if entry.token != token {
            return None;
        }
        entry.child.take()
    }

    fn remove_for_token(&self, task_id: &str, token: u64) -> bool {
        let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        if guard.get(task_id).is_some_and(|e| e.token == token) {
            guard.remove(task_id);
            true
        } else {
            false
        }
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        let entry = {
            let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
            guard.remove(task_id)
        };
        if let Some(mut registered) = entry {
            registered.cancelled.store(true, Ordering::Release);
            if let Some(child) = registered.child.take() {
                kill_child_process_tree(child);
            }
            true
        } else {
            false
        }
    }

    pub fn kill_all(&self) {
        let entries: Vec<RegisteredSidecarChild> = {
            let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        for mut registered in entries {
            registered.cancelled.store(true, Ordering::Release);
            if let Some(child) = registered.child.take() {
                kill_child_process_tree(child);
            }
        }
    }

    #[cfg(test)]
    fn is_registered(&self, task_id: &str) -> bool {
        let guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        guard.contains_key(task_id)
    }

    #[cfg(test)]
    fn insert_token_only(&self, task_id: &str) -> u64 {
        let token = self.alloc_token();
        let mut guard = self.children.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(
            task_id.to_string(),
            RegisteredSidecarChild {
                token,
                child: None,
                cancelled: Arc::new(AtomicBool::new(false)),
            },
        );
        token
    }
}

struct RegistryCleanupGuard<'a> {
    registry: &'a SidecarProcessRegistry,
    task_id: String,
    token: u64,
}

impl Drop for RegistryCleanupGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove_for_token(&self.task_id, self.token);
    }
}

const SUBDOMAIN_COOKIE_ALLOWLIST: &[&str] = &[
    "x.com",
    "twitter.com",
    "facebook.com",
    "instagram.com",
    "youtube.com",
    "reddit.com",
    "tiktok.com",
    "vimeo.com",
    "twitch.tv",
    "dailymotion.com",
];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpDownloadResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegAudioInput {
    pub path: String,
    pub language: Option<String>,
    pub label: Option<String>,
    pub is_default: Option<bool>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegSubtitleInput {
    pub path: String,
    pub language: Option<String>,
    pub label: Option<String>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarProgressPayload {
    task_id: String,
    line: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarTerminalPayload {
    task_id: String,
    status: &'static str,
    code: Option<i32>,
    error: Option<String>,
}

struct ValidatedFfmpegAudio {
    path: String,
    language: String,
    label: String,
    is_default: bool,
}

struct ValidatedFfmpegSubtitle {
    path: String,
    language: String,
    label: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SidecarExecOutput {
    code: i32,
    stdout: String,
    stderr: String,
}

pub(crate) fn path_for_cli(path: &Path) -> String {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", unc);
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
        raw.into_owned()
    }
    #[cfg(not(target_os = "windows"))]
    {
        path.to_string_lossy().into_owned()
    }
}

pub(crate) fn is_public_http_url(raw_url: &str) -> Result<reqwest::Url, String> {
    validate_public_url_syntax(raw_url)
}

async fn validate_public_http_url_with_dns(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed = validate_public_url_syntax(raw_url)?;
    let parsed_for_dns = parsed.clone();
    tauri::async_runtime::spawn_blocking(move || validate_public_url_dns(&parsed_for_dns))
        .await
        .map_err(|e| format!("DNS validation task failed: {}", e))??;
    Ok(parsed)
}

pub(crate) fn validate_task_id(task_id: &str) -> Result<String, String> {
    let trimmed = task_id.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TASK_ID_LEN {
        return Err("Invalid taskId length".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("taskId must match ^[a-zA-Z0-9_-]{1,64}$".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_ytdlp_stream_url(
    raw_url: &str,
    range_proxy_target: Option<&str>,
    range_proxy: &RangeProxyState,
) -> Result<reqwest::Url, String> {
    if let Some(token_raw) = range_proxy_target.map(str::trim).filter(|s| !s.is_empty()) {
        let trimmed = raw_url.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('-')
            || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("Invalid range proxy stream URL".to_string());
        }
        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|e| format!("Invalid range proxy stream URL: {}", e))?;
        let expected_path = format!("/stream/{}", token_raw);
        if parsed.scheme() != "http"
            || parsed.host_str() != Some("127.0.0.1")
            || parsed.port() != Some(range_proxy.port())
            || parsed.path() != expected_path
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || !range_proxy.has_target(token_raw)
        {
            return Err("Stream URL does not match registered range proxy target".to_string());
        }
        return Ok(parsed);
    }

    is_public_http_url(raw_url)
}

pub(crate) fn sanitize_sidecar_filename(raw: &str) -> Result<String, String> {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        #[cfg(windows)]
        let is_disallowed_sep = matches!(ch, '/' | '\\' | ':');
        #[cfg(not(windows))]
        let is_disallowed_sep = matches!(ch, '/' | '\\');

        if ch.is_control() || is_disallowed_sep {
            continue;
        }
        if ch == '%' {
            // Escape '%' so yt-dlp does not interpret %(...)s output template directives.
            cleaned.push_str("%%");
        } else {
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim().trim_start_matches(['-', '.']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err("Invalid output filename".to_string());
    }
    if trimmed.len() > 255 {
        return Err("Output filename exceeds 255 bytes".to_string());
    }
    Ok(trimmed.to_string())
}

pub(crate) fn resolve_ytdlp_download_filename(filename: Option<&str>) -> Result<String, String> {
    match filename.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => sanitize_sidecar_filename(raw),
        None => Ok("%(title)s.%(ext)s".to_string()),
    }
}

pub(crate) fn validate_format_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_FORMAT_ID_LEN {
        return Err("Invalid formatId length".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("formatId must not start with '-'".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'.' | b'-'))
    {
        return Err("formatId contains disallowed characters".to_string());
    }
    Ok(trimmed.to_string())
}

pub(crate) fn validate_output_dir(
    raw_dir: &str,
    allowed_roots: &[PathBuf],
) -> Result<PathBuf, String> {
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid output directory".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("Output directory must be an absolute path".to_string());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Output directory must not contain '..' components".to_string());
    }

    if path.exists() {
        let canon = fs::canonicalize(path)
            .map_err(|e| format!("Failed to canonicalize output directory: {}", e))?;
        if !canon.is_dir() || !allowed_roots.iter().any(|r| canon.starts_with(r)) {
            return Err(
                "Permission denied: Output directory is outside allowed download roots".to_string(),
            );
        }
        return Ok(canon);
    }

    let existing_ancestor = path
        .ancestors()
        .skip(1)
        .find(|anc| anc.exists())
        .ok_or_else(|| "Output directory has no existing parent directory".to_string())?;

    let canon_ancestor = fs::canonicalize(existing_ancestor)
        .map_err(|e| format!("Failed to canonicalize parent directory: {}", e))?;
    if !canon_ancestor.is_dir() || !allowed_roots.iter().any(|r| canon_ancestor.starts_with(r)) {
        return Err(
            "Permission denied: Output directory parent is outside allowed download roots"
                .to_string(),
        );
    }

    fs::create_dir_all(path).map_err(|e| format!("Failed to create output directory: {}", e))?;
    let canon = fs::canonicalize(path)
        .map_err(|e| format!("Failed to canonicalize created output directory: {}", e))?;
    if !canon.is_dir() || !allowed_roots.iter().any(|r| canon.starts_with(r)) {
        return Err(
            "Permission denied: Created output directory escaped allowed download roots"
                .to_string(),
        );
    }
    Ok(canon)
}

fn validate_safe_file_name_component(name: &str) -> Result<String, String> {
    #[cfg(windows)]
    let has_disallowed_colon = name.contains(':');
    #[cfg(not(windows))]
    let has_disallowed_colon = false;

    if name.is_empty()
        || name == "."
        || name == ".."
        || name.starts_with('-')
        || has_disallowed_colon
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(|c| c.is_control())
    {
        return Err(format!("Unsafe filename component '{}'", name));
    }
    Ok(name.to_string())
}

pub(crate) fn validate_ffmpeg_input_file(
    raw_path: &str,
    allowed_roots: &[PathBuf],
) -> Result<String, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid FFmpeg input path".to_string());
    }
    let p = Path::new(trimmed);
    if !p.is_absolute() {
        return Err("FFmpeg input path must be absolute".to_string());
    }
    let canon = fs::canonicalize(p)
        .map_err(|e| format!("Failed to canonicalize FFmpeg input path: {}", e))?;
    if !canon.is_file() {
        return Err("FFmpeg input path must refer to a regular file".to_string());
    }
    if !allowed_roots.iter().any(|r| canon.starts_with(r)) {
        return Err(
            "Permission denied: FFmpeg input file is outside allowed download roots".to_string(),
        );
    }
    let file_name = canon
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "FFmpeg input path has invalid UTF-8 filename".to_string())?;
    validate_safe_file_name_component(file_name)?;
    Ok(path_for_cli(&canon))
}

pub(crate) fn validate_ffmpeg_output_path(
    raw_path: &str,
    allowed_roots: &[PathBuf],
) -> Result<String, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid FFmpeg output path".to_string());
    }
    let p = Path::new(trimmed);
    if !p.is_absolute() {
        return Err("FFmpeg output path must be absolute".to_string());
    }
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("FFmpeg output path must not contain '..' components".to_string());
    }
    let parent = p
        .parent()
        .ok_or_else(|| "FFmpeg output path must have a parent directory".to_string())?;
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "FFmpeg output path is missing filename".to_string())?;
    let safe_name = validate_safe_file_name_component(file_name)?;

    let canon_parent = fs::canonicalize(parent)
        .map_err(|e| format!("FFmpeg output parent directory missing: {}", e))?;
    if !canon_parent.is_dir() || !allowed_roots.iter().any(|r| canon_parent.starts_with(r)) {
        return Err(
            "Permission denied: FFmpeg output path is outside allowed download roots".to_string(),
        );
    }

    let final_path = canon_parent.join(safe_name);
    if final_path
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err("Permission denied: FFmpeg output path must not be a symlink".to_string());
    }

    Ok(path_for_cli(&final_path))
}

pub(crate) fn validate_subtitle_lang(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 20 {
        return Err(format!("Invalid subtitle language code '{}'", raw));
    }
    if trimmed.starts_with('-') {
        return Err(format!(
            "Subtitle language code must not start with '-': '{}'",
            raw
        ));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(format!(
            "Subtitle language code contains disallowed characters: '{}'",
            raw
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn validate_ffmpeg_language(lang: Option<&str>) -> Result<String, String> {
    let Some(raw) = lang.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok("und".to_string());
    };
    let lower = raw.to_ascii_lowercase();
    if lower == "und" {
        return Ok("und".to_string());
    }
    if lower.len() == 3 && lower.bytes().all(|b| b.is_ascii_lowercase()) {
        Ok(lower)
    } else {
        Err(format!("Invalid ISO-639-2 language code '{}'", raw))
    }
}

pub(crate) fn sanitize_ffmpeg_label(label: Option<&str>) -> String {
    let Some(raw) = label else {
        return String::new();
    };
    raw.chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

fn has_node_on_path() -> bool {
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

fn has_binary_on_path(bin_names: &[&str]) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_var).any(|dir| {
        bin_names
            .iter()
            .any(|name| is_usable_sidecar_binary(&dir.join(name)))
    })
}

fn has_system_ffmpeg_and_ffprobe() -> bool {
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

/// Ephemeral `0600` yt-dlp config file carrying `--proxy <url>` so credentials
/// never appear in `/proc/<pid>/cmdline`. Removed automatically on `Drop`.
struct TempProxyConfigFile(PathBuf);

impl TempProxyConfigFile {
    fn create_for_proxy(
        app: Option<&tauri::AppHandle>,
        proxy: &crate::proxy::ResolvedProxy,
    ) -> Result<Self, String> {
        let base = app
            .and_then(|a| a.path().app_local_data_dir().ok())
            .ok_or_else(|| {
                "Failed to resolve application local data directory for ephemeral proxy config"
                    .to_string()
            })?;
        Self::create_for_proxy_in_base_dir(&base, proxy)
    }

    fn create_for_proxy_in_base_dir(
        base: &Path,
        proxy: &crate::proxy::ResolvedProxy,
    ) -> Result<Self, String> {
        let token = crate::bridge::generate_ephemeral_token()?;
        let file_name = format!("pdm-ytdlp-proxy-{}.conf", token);
        let dir = base.join("proxy-tmp");
        fs::create_dir_all(&dir)
            .map_err(|_| "Failed to create ephemeral proxy config directory".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|_| {
                "Failed to secure ephemeral proxy config directory permissions".to_string()
            })?;
        }
        let contents = format!("--proxy {}\n", proxy.url_with_credentials());
        Self::create_at(dir.join(&file_name), contents.as_bytes())
    }

    fn create_at(path: PathBuf, contents: &[u8]) -> Result<Self, String> {
        use std::io::Write;
        let mut open_opts = fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }
        let mut file = open_opts
            .open(&path)
            .map_err(|_| "Failed to create ephemeral proxy config file".to_string())?;
        let guard = Self(path);
        if file
            .write_all(contents)
            .and_then(|()| file.sync_all())
            .is_err()
        {
            return Err("Failed to write ephemeral proxy config file".to_string());
        }
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::set_permissions(&guard.0, fs::Permissions::from_mode(0o600)).is_err() {
                return Err("Failed to secure ephemeral proxy config file permissions".to_string());
            }
        }
        Ok(guard)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempProxyConfigFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

struct TempCookieFile(PathBuf);

impl TempCookieFile {
    // Ephemeral cookie jars are created with O_CREAT | O_EXCL (0600) and removed on Drop.
    // Callers with an AppHandle prefer a 0700 subdirectory under app_local_data_dir()
    // (falling back to temp_dir()); a startup sweep can prune orphaned `pdm-ytdlp-cookies-*.txt`
    // files if the process is killed with SIGKILL mid-extraction.
    fn create(contents: &[u8]) -> Result<Self, String> {
        let token = crate::bridge::generate_ephemeral_token()?;
        let path = std::env::temp_dir().join(format!("pdm-ytdlp-cookies-{}.txt", token));
        Self::create_at(path, contents)
    }

    fn create_for_app(app: &tauri::AppHandle, contents: &[u8]) -> Result<Self, String> {
        let token = crate::bridge::generate_ephemeral_token()?;
        let file_name = format!("pdm-ytdlp-cookies-{}.txt", token);
        if let Ok(base) = app.path().app_local_data_dir() {
            let cookie_dir = base.join("cookies");
            if fs::create_dir_all(&cookie_dir).is_ok() {
                let is_real_dir = fs::symlink_metadata(&cookie_dir)
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir());
                if is_real_dir {
                    #[cfg(unix)]
                    let perms_ok = {
                        use std::os::unix::fs::PermissionsExt;
                        fs::set_permissions(&cookie_dir, fs::Permissions::from_mode(0o700)).is_ok()
                    };
                    #[cfg(not(unix))]
                    let perms_ok = true;
                    if perms_ok {
                        return Self::create_at(cookie_dir.join(&file_name), contents);
                    }
                }
            }
        }
        Self::create(contents)
    }

    fn create_at(path: PathBuf, contents: &[u8]) -> Result<Self, String> {
        use std::io::Write;
        let mut open_opts = fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }
        let mut file = open_opts
            .open(&path)
            .map_err(|_| "Failed to create ephemeral cookie file".to_string())?;
        let guard = Self(path);
        if file
            .write_all(contents)
            .and_then(|()| file.sync_all())
            .is_err()
        {
            return Err("Failed to write ephemeral cookie file".to_string());
        }
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::set_permissions(&guard.0, fs::Permissions::from_mode(0o600)).is_err() {
                return Err("Failed to secure ephemeral cookie file permissions".to_string());
            }
        }
        Ok(guard)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempCookieFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) fn prune_orphaned_cookie_files_in_dir(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_cookie_file = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("pdm-ytdlp-cookies-") && name.ends_with(".txt"));
        if !is_cookie_file {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(&path);
        }
    }
}

pub(crate) fn prune_orphaned_cookie_files(app: &tauri::AppHandle) {
    if let Ok(base) = app.path().app_local_data_dir() {
        prune_orphaned_cookie_files_in_dir(&base.join("cookies"));
    }
}

pub(crate) fn prune_orphaned_proxy_config_files_in_dir(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_proxy_file = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("pdm-ytdlp-proxy-") && name.ends_with(".conf"));
        if !is_proxy_file {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(&path);
        }
    }
}

pub(crate) fn prune_orphaned_proxy_config_files(app: &tauri::AppHandle) {
    if let Ok(base) = app.path().app_local_data_dir() {
        prune_orphaned_proxy_config_files_in_dir(&base.join("proxy-tmp"));
    }
}

fn normalize_cookie_host(raw_host: &str) -> Result<String, String> {
    let cleaned = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if cleaned.is_empty()
        || cleaned == "localhost"
        || cleaned.ends_with(".localhost")
        || cleaned.ends_with(".local")
    {
        return Err("Cookies are not allowed for this host".to_string());
    }
    if cleaned.parse::<std::net::IpAddr>().is_ok() {
        return Ok(cleaned);
    }
    if !cleaned
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
    {
        return Err("Invalid cookie target host".to_string());
    }
    let labels: Vec<&str> = cleaned.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|l| l.is_empty()) {
        return Err("Cookie target host must be a valid domain".to_string());
    }
    Ok(cleaned)
}

/// Returns `(domain, include_subdomains)`.
/// Defaults to host-only `(cleaned, false)` for IP literals and all unlisted domains
/// to prevent cross-tenant cookie widening (e.g. `.github.io`, `.com.bd`, `.amazonaws.com`).
pub(crate) fn cookie_domain_for_host(raw_host: &str) -> Result<(String, bool), String> {
    let cleaned = normalize_cookie_host(raw_host)?;
    if cleaned.parse::<std::net::IpAddr>().is_ok() {
        return Ok((cleaned, false));
    }
    for &base in SUBDOMAIN_COOKIE_ALLOWLIST {
        if cleaned == base || cleaned.ends_with(&format!(".{}", base)) {
            return Ok((format!(".{}", base), true));
        }
    }
    Ok((cleaned, false))
}

fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b > 0x20
                && b < 0x7f
                && !matches!(
                    b,
                    b';' | b'='
                        | b'('
                        | b')'
                        | b'<'
                        | b'>'
                        | b'@'
                        | b','
                        | b':'
                        | b'\\'
                        | b'"'
                        | b'/'
                        | b'['
                        | b']'
                        | b'?'
                        | b'{'
                        | b'}'
                )
        })
}

pub(crate) fn format_netscape_cookies(
    raw_cookie_header: &str,
    target_url: &reqwest::Url,
) -> Result<Option<String>, String> {
    if raw_cookie_header.len() > MAX_COOKIE_HEADER_BYTES {
        return Err(format!(
            "Cookie header exceeds maximum allowed size ({} bytes)",
            MAX_COOKIE_HEADER_BYTES
        ));
    }
    if raw_cookie_header.trim().is_empty() {
        return Ok(None);
    }
    let host = target_url
        .host_str()
        .ok_or_else(|| "Target URL missing host for cookies".to_string())?;
    let exact_host = normalize_cookie_host(host)?;
    let (scoped_domain, scoped_subdomains) = cookie_domain_for_host(&exact_host)?;
    let is_secure = if target_url.scheme() == "https" {
        "TRUE"
    } else {
        "FALSE"
    };

    let mut out = String::from("# Netscape HTTP Cookie File\n");
    let mut wrote_any = false;
    for segment in raw_cookie_header.split(';') {
        if segment.contains(['\r', '\n', '\t', '\0']) {
            continue;
        }
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((raw_name, raw_value)) = trimmed.split_once('=') else {
            continue;
        };
        let name = raw_name.trim();
        let value = raw_value.trim();
        if !is_valid_cookie_name(name) || value.chars().any(|c| c.is_control()) {
            continue;
        }
        let (cookie_domain, include_subdomains) = if name.starts_with("__Host-") {
            (exact_host.as_str(), "FALSE")
        } else if scoped_subdomains {
            (scoped_domain.as_str(), "TRUE")
        } else {
            (scoped_domain.as_str(), "FALSE")
        };
        out.push_str(&format!(
            "{}\t{}\t/\t{}\t0\t{}\t{}\n",
            cookie_domain, include_subdomains, is_secure, name, value
        ));
        wrote_any = true;
    }

    if !wrote_any {
        Ok(None)
    } else {
        Ok(Some(out))
    }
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

pub(crate) fn build_ytdlp_extract_args_with_options(
    validated_url: &str,
    include_node_runtime: bool,
    options: &YtdlpExtractOptions<'_>,
) -> Vec<String> {
    let mut args = vec![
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
        "--flat-playlist".to_string(),
        "--dump-single-json".to_string(),
        "--no-warnings".to_string(),
        "--no-exec".to_string(),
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
        "-N".to_string(),
        "16".to_string(),
        "--no-playlist".to_string(),
        "--no-warnings".to_string(),
        "--newline".to_string(),
        "--progress-template".to_string(),
        YTDLP_PROGRESS_TEMPLATE.to_string(),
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

fn build_ffmpeg_mux_args(
    v_path: &str,
    audio_inputs: &[ValidatedFfmpegAudio],
    subtitle_inputs: &[ValidatedFfmpegSubtitle],
    final_path: &str,
) -> Vec<String> {
    let mut args = vec![
        "-nostdin".to_string(),
        "-nostats".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
        "-protocol_whitelist".to_string(),
        "file".to_string(),
        "-y".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
        "-i".to_string(),
        v_path.to_string(),
    ];

    for input in audio_inputs {
        args.push("-i".to_string());
        args.push(input.path.clone());
    }
    for sub in subtitle_inputs {
        args.push("-i".to_string());
        args.push(sub.path.clone());
    }

    let has_explicit_meta = audio_inputs.len() > 1
        || audio_inputs
            .iter()
            .any(|a| a.language != "und" || !a.label.is_empty());

    if !has_explicit_meta && subtitle_inputs.is_empty() {
        args.push("-c:v".to_string());
        args.push("copy".to_string());
        args.push("-c:a".to_string());
        args.push("copy".to_string());
        args.push(final_path.to_string());
        return args;
    }

    args.push("-map".to_string());
    args.push("0:v:0".to_string());
    for idx in 0..audio_inputs.len() {
        args.push("-map".to_string());
        args.push(format!("{}:a:0", idx + 1));
    }
    let sub_input_offset = 1 + audio_inputs.len();
    for idx in 0..subtitle_inputs.len() {
        args.push("-map".to_string());
        args.push(format!("{}:s:0", sub_input_offset + idx));
    }

    args.push("-c:v".to_string());
    args.push("copy".to_string());
    args.push("-c:a".to_string());
    args.push("copy".to_string());

    if !subtitle_inputs.is_empty() {
        let out_ext = Path::new(final_path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let sub_codec = match out_ext.as_str() {
            "mp4" | "m4v" => "mov_text",
            "webm" => "webvtt",
            _ => "srt",
        };
        args.push("-c:s".to_string());
        args.push(sub_codec.to_string());
    }

    let default_idx = audio_inputs.iter().position(|a| a.is_default).unwrap_or(0);

    for (idx, input) in audio_inputs.iter().enumerate() {
        args.push(format!("-disposition:a:{}", idx));
        args.push(if idx == default_idx { "default" } else { "0" }.to_string());
        if input.language != "und" {
            args.push(format!("-metadata:s:a:{}", idx));
            args.push(format!("language={}", input.language));
        }
        if !input.label.is_empty() {
            args.push(format!("-metadata:s:a:{}", idx));
            args.push(format!("title={}", input.label));
        }
    }

    for (idx, sub) in subtitle_inputs.iter().enumerate() {
        if sub.language != "und" {
            args.push(format!("-metadata:s:s:{}", idx));
            args.push(format!("language={}", sub.language));
        }
        if !sub.label.is_empty() {
            args.push(format!("-metadata:s:s:{}", idx));
            args.push(format!("title={}", sub.label));
        }
    }

    args.push(final_path.to_string());
    args
}

fn append_bounded_line_with_limit(buf: &mut String, line: &str, max_bytes: usize) {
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

fn append_bounded_line(buf: &mut String, line: &str) {
    append_bounded_line_with_limit(buf, line, MAX_SIDECAR_OUTPUT_BYTES);
}

const MAX_CONCISE_STDERR_BYTES: usize = 512;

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

#[allow(dead_code)]
pub(crate) fn is_managed_ytdlp_present(app: &tauri::AppHandle) -> bool {
    managed_ytdlp_path(app).is_some_and(|p| is_valid_managed_binary(&p))
}

/// Resolution order for `yt-dlp`: (1) managed override -> (2) bundled `pdm-yt-dlp` -> (3) system `yt-dlp`.
pub(crate) fn resolve_ytdlp_binary_order(
    managed: Option<&Path>,
    bundled: Option<&Path>,
    system: Option<&Path>,
) -> YtdlpBinarySource {
    if let Some(m) = managed.filter(|p| is_valid_managed_binary(p)) {
        return YtdlpBinarySource::Managed(m.to_path_buf());
    }
    if let Some(b) = bundled.filter(|p| is_usable_sidecar_binary(p)) {
        return YtdlpBinarySource::Bundled(b.to_path_buf());
    }
    if let Some(s) = system.filter(|p| is_usable_sidecar_binary(p)) {
        return YtdlpBinarySource::System(s.to_path_buf());
    }
    YtdlpBinarySource::Missing
}

pub(crate) fn has_usable_sidecar(sidecar_name: &str) -> bool {
    resolve_sidecar_binary_path(sidecar_name).is_some_and(|path| is_usable_sidecar_binary(&path))
}

fn concise_stderr(stderr: &str) -> String {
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

fn ytdlp_stderr_hint(stderr: &str) -> Option<&'static str> {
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

fn is_command_not_found_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("no such file or directory")
        || lower.contains("notfound")
        || lower.contains("not found")
        || lower.contains("os error 2")
        || lower.contains("cannot find the file")
}

fn format_system_only_ytdlp_error(system_res: &Result<SidecarExecOutput, String>) -> String {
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

fn is_non_fallback_sidecar_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("timed out")
        || lower.contains("exceeded maximum allowed size")
        || lower.contains("cancelled")
        || lower.contains("stalled")
}

fn should_fallback_to_system_ytdlp(sidecar_res: &Result<SidecarExecOutput, String>) -> bool {
    // Only fall back to system yt-dlp when the bundled sidecar fails to spawn / is missing,
    // not on normal non-zero exits (e.g. HTTP 404 or video unavailable), timeouts, overflows,
    // cancellations, or idle stalls.
    match sidecar_res {
        Ok(_) => false,
        Err(err) => !is_non_fallback_sidecar_error(err),
    }
}

fn format_ytdlp_failure_message(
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

fn select_ytdlp_outcome(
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

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                last_activity_ms.store(
                    start_instant.elapsed().as_millis() as u64,
                    Ordering::Release,
                );
                let line = String::from_utf8_lossy(&bytes).into_owned();
                append_bounded_line(&mut stdout, &line);
                let _ = app.emit(
                    progress_event,
                    SidecarProgressPayload {
                        task_id: task_id.to_string(),
                        line,
                    },
                );
            }
            CommandEvent::Stderr(bytes) => {
                last_activity_ms.store(
                    start_instant.elapsed().as_millis() as u64,
                    Ordering::Release,
                );
                let line = String::from_utf8_lossy(&bytes).into_owned();
                append_bounded_line(&mut stderr, &line);
                let _ = app.emit(
                    progress_event,
                    SidecarProgressPayload {
                        task_id: task_id.to_string(),
                        line,
                    },
                );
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
fn parse_proc_children_pids(raw: &str, self_pid: u32) -> Vec<u32> {
    raw.split_whitespace()
        .filter_map(|tok| tok.parse::<u32>().ok())
        .filter(|&pid| pid > 1 && pid != self_pid)
        .collect()
}

#[cfg(target_os = "linux")]
fn collect_linux_descendant_pids(root_pid: u32) -> Vec<u32> {
    use std::collections::{HashSet, VecDeque};

    const MAX_DESCENDANTS: usize = 128;
    let self_pid = std::process::id();
    let mut descendants = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);

    while let Some(pid) = queue.pop_front() {
        if descendants.len() >= MAX_DESCENDANTS {
            break;
        }
        let task_dir = PathBuf::from(format!("/proc/{}/task", pid));
        let Ok(tasks) = fs::read_dir(&task_dir) else {
            continue;
        };
        for task_entry in tasks.flatten() {
            let children_path = task_entry.path().join("children");
            let Ok(contents) = fs::read_to_string(&children_path) else {
                continue;
            };
            for child_pid in parse_proc_children_pids(&contents, self_pid) {
                if visited.insert(child_pid) {
                    descendants.push(child_pid);
                    if descendants.len() >= MAX_DESCENDANTS {
                        break;
                    }
                    queue.push_back(child_pid);
                }
            }
        }
    }

    descendants
}

fn kill_child_process_tree(child: tauri_plugin_shell::process::CommandChild) {
    #[cfg(target_os = "linux")]
    let descendants = collect_linux_descendant_pids(child.pid());

    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let root_pid = child.pid();
        if root_pid > 1 {
            // Best-effort descendant cleanup on non-Linux Unix (e.g., macOS) where /proc is unavailable.
            let _ = std::process::Command::new("pkill")
                .args(["-KILL", "-P", &root_pid.to_string()])
                .status();
        }
    }

    let _ = child.kill();

    #[cfg(target_os = "linux")]
    for desc_pid in descendants.into_iter().rev() {
        if let Ok(raw_pid) = libc::pid_t::try_from(desc_pid) {
            if raw_pid > 1 {
                // SAFETY: sending SIGKILL to a validated descendant PID (> 1, != self).
                unsafe {
                    libc::kill(raw_pid, libc::SIGKILL);
                }
            }
        }
    }
}

fn wait_for_signal_or_deadline(
    signal: &(std::sync::Mutex<bool>, std::sync::Condvar),
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    let (lock, cvar) = signal;
    let mut guard = match lock.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    while !*guard {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        let (next_guard, wait_res) = match cvar.wait_timeout(guard, remaining) {
            Ok(res) => res,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard = next_guard;
        if *guard {
            return true;
        }
        if wait_res.timed_out() && Instant::now() >= deadline {
            return false;
        }
    }
    true
}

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

async fn run_ytdlp_with_fallback(
    app: &tauri::AppHandle,
    args: &[String],
    streaming_progress: Option<(&str, &str, Option<&SidecarProcessRegistry>)>,
) -> Result<SidecarExecOutput, String> {
    // 1. User-managed yt-dlp override (never mutates system binaries)
    if let Some(managed_path) = managed_ytdlp_path(app).filter(|p| is_valid_managed_binary(p)) {
        let managed_cmd = Ok(app.shell().command(managed_path.as_os_str()).args(args));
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
        let sidecar_cmd = app.shell().sidecar("pdm-yt-dlp").map(|cmd| cmd.args(args));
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
        log::info!("Bundled sidecar is empty/missing; using system yt-dlp");
        None
    };

    let system_cmd = Ok(app.shell().command("yt-dlp").args(args));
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

async fn run_sidecar_streaming(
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

#[tauri::command]
pub async fn ytdlp_extract_info(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, Arc<crate::proxy::ProxyRouterState>>,
    video_url: String,
    cookies: Option<String>,
    user_agent: Option<String>,
    referrer: Option<String>,
) -> Result<String, String> {
    let parsed_syntax = validate_public_url_syntax(&video_url)?;
    let resolved_proxy = proxy_state.resolve_for_url(parsed_syntax.as_str())?;
    let parsed = if resolved_proxy.is_none() {
        validate_public_http_url_with_dns(&video_url).await?
    } else {
        parsed_syntax
    };
    let proxy_config_file = match resolved_proxy.as_ref() {
        Some(p) => {
            let host = p.host.clone();
            let port = p.port;
            let allow_local = p.allow_local_proxy;
            tauri::async_runtime::spawn_blocking(move || {
                crate::proxy::resolve_checked_upstream_addrs(&host, port, allow_local)
            })
            .await
            .map_err(|e| format!("Proxy DNS validation task failed: {}", e))??;
            Some(TempProxyConfigFile::create_for_proxy(Some(&app), p)?)
        }
        None => None,
    };
    let cookie_file = match cookies.as_deref() {
        Some(raw) => match format_netscape_cookies(raw, &parsed)? {
            Some(jar) => Some(TempCookieFile::create_for_app(&app, jar.as_bytes())?),
            None => None,
        },
        None => None,
    };
    let options = YtdlpExtractOptions {
        cookies_path: cookie_file.as_ref().map(TempCookieFile::path),
        proxy_config_path: proxy_config_file.as_ref().map(TempProxyConfigFile::path),
        user_agent: user_agent.as_deref(),
        referrer: referrer.as_deref(),
    };
    let args = build_ytdlp_extract_args_with_options(parsed.as_str(), has_node_on_path(), &options);
    let output = run_ytdlp_with_fallback(&app, &args, None).await;
    drop(cookie_file);
    drop(proxy_config_file);
    Ok(output
        .map_err(|e| crate::proxy::redact_proxy_userinfo(&e))?
        .stdout)
}

#[tauri::command]
pub async fn ytdlp_extract_playlist(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, Arc<crate::proxy::ProxyRouterState>>,
    url: String,
    max_items: Option<u32>,
    cookies: Option<String>,
    user_agent: Option<String>,
    referer: Option<String>,
) -> Result<String, String> {
    let validated_cap = validate_playlist_max_items(max_items)?;
    let parsed_syntax = validate_public_url_syntax(&url)?;
    let resolved_proxy = proxy_state.resolve_for_url(parsed_syntax.as_str())?;
    let parsed = if resolved_proxy.is_none() {
        validate_public_http_url_with_dns(&url).await?
    } else {
        parsed_syntax
    };
    let proxy_config_file = match resolved_proxy.as_ref() {
        Some(p) => {
            let host = p.host.clone();
            let port = p.port;
            let allow_local = p.allow_local_proxy;
            tauri::async_runtime::spawn_blocking(move || {
                crate::proxy::resolve_checked_upstream_addrs(&host, port, allow_local)
            })
            .await
            .map_err(|e| format!("Proxy DNS validation task failed: {}", e))??;
            Some(TempProxyConfigFile::create_for_proxy(Some(&app), p)?)
        }
        None => None,
    };
    let cookie_file = match cookies.as_deref() {
        Some(raw) => match format_netscape_cookies(raw, &parsed)? {
            Some(jar) => Some(TempCookieFile::create_for_app(&app, jar.as_bytes())?),
            None => None,
        },
        None => None,
    };
    let options = YtdlpExtractOptions {
        cookies_path: cookie_file.as_ref().map(TempCookieFile::path),
        proxy_config_path: proxy_config_file.as_ref().map(TempProxyConfigFile::path),
        user_agent: user_agent.as_deref(),
        referrer: referer.as_deref(),
    };
    let args = build_ytdlp_playlist_args_with_options(
        parsed.as_str(),
        Some(validated_cap),
        has_node_on_path(),
        &options,
    )?;
    let output = run_ytdlp_with_fallback(&app, &args, None).await;
    drop(cookie_file);
    drop(proxy_config_file);
    Ok(output
        .map_err(|e| crate::proxy::redact_proxy_userinfo(&e))?
        .stdout)
}

#[tauri::command]
pub fn cancel_sidecar_task(
    registry: tauri::State<'_, SidecarProcessRegistry>,
    task_id: String,
) -> Result<bool, String> {
    let validated_task_id = validate_task_id(&task_id)?;
    Ok(registry.cancel(&validated_task_id))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ytdlp_download_media_stream(
    app: tauri::AppHandle,
    range_proxy: tauri::State<'_, Arc<RangeProxyState>>,
    proxy_state: tauri::State<'_, Arc<crate::proxy::ProxyRouterState>>,
    registry: tauri::State<'_, SidecarProcessRegistry>,
    task_id: String,
    stream_url: String,
    output_dir: Option<String>,
    filename: Option<String>,
    format_id: Option<String>,
    range_proxy_target: Option<String>,
    cookies: Option<String>,
    user_agent: Option<String>,
    referrer: Option<String>,
    subtitle_langs: Option<Vec<String>>,
    include_auto_subs: Option<bool>,
    embed_subs: Option<bool>,
    embed_chapters: Option<bool>,
    embed_thumbnail: Option<bool>,
) -> Result<YtdlpDownloadResult, String> {
    let validated_task_id = validate_task_id(&task_id)?;
    let validated_url =
        validate_ytdlp_stream_url(&stream_url, range_proxy_target.as_deref(), &range_proxy)?;
    let using_range_proxy = range_proxy_target
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    let resolved_proxy = if using_range_proxy {
        None
    } else {
        proxy_state.resolve_for_url(validated_url.as_str())?
    };
    if !using_range_proxy && resolved_proxy.is_none() {
        let parsed_for_dns = validated_url.clone();
        tauri::async_runtime::spawn_blocking(move || validate_public_url_dns(&parsed_for_dns))
            .await
            .map_err(|e| format!("DNS validation task failed: {}", e))??;
    }
    let proxy_config_file = match resolved_proxy.as_ref() {
        Some(p) => {
            let host = p.host.clone();
            let port = p.port;
            let allow_local = p.allow_local_proxy;
            tauri::async_runtime::spawn_blocking(move || {
                crate::proxy::resolve_checked_upstream_addrs(&host, port, allow_local)
            })
            .await
            .map_err(|e| format!("Proxy DNS validation task failed: {}", e))??;
            Some(TempProxyConfigFile::create_for_proxy(Some(&app), p)?)
        }
        None => None,
    };
    let allowed_roots = crate::fs_ops::resolve_allowed_download_roots(&app);
    let resolved_output_dir = match output_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(dir) => dir.to_string(),
        None => {
            let default_dir = app
                .path()
                .download_dir()
                .map_err(|e| format!("Failed to resolve default download directory: {}", e))?;
            path_for_cli(&default_dir)
        }
    };
    let canon_dir = validate_output_dir(&resolved_output_dir, &allowed_roots)?;
    let safe_filename = resolve_ytdlp_download_filename(filename.as_deref())?;
    let validated_format_id = match format_id.as_deref() {
        Some(fid) if !fid.trim().is_empty() => Some(validate_format_id(fid)?),
        _ => None,
    };

    let cookie_file = match cookies.as_deref() {
        Some(raw) => match format_netscape_cookies(raw, &validated_url)? {
            Some(jar) => Some(TempCookieFile::create_for_app(&app, jar.as_bytes())?),
            None => None,
        },
        None => None,
    };
    let ffmpeg_location = resolve_sidecar_binary_path("pdm-ffmpeg")
        .filter(|path| should_use_bundled_ffmpeg_location(path, has_system_ffmpeg_and_ffprobe()));

    let validated_subtitle_langs: Option<Vec<String>> = match subtitle_langs {
        Some(langs) if !langs.is_empty() => {
            let mut out = Vec::with_capacity(langs.len());
            for lang in &langs {
                let validated = validate_subtitle_lang(lang)?;
                if !out.contains(&validated) {
                    out.push(validated);
                }
            }
            Some(out)
        }
        _ => None,
    };

    let options = YtdlpDownloadOptions {
        cookies_path: cookie_file.as_ref().map(TempCookieFile::path),
        proxy_config_path: proxy_config_file.as_ref().map(TempProxyConfigFile::path),
        user_agent: user_agent.as_deref(),
        referrer: referrer.as_deref(),
        ffmpeg_location: ffmpeg_location.as_deref(),
        subtitle_langs: validated_subtitle_langs.as_deref(),
        include_auto_subs: include_auto_subs.unwrap_or(false),
        embed_subs: embed_subs.unwrap_or(false),
        embed_chapters: embed_chapters.unwrap_or(false),
        embed_thumbnail: embed_thumbnail.unwrap_or(false),
    };

    let args = build_ytdlp_download_args_with_options(
        validated_url.as_str(),
        &canon_dir,
        &safe_filename,
        validated_format_id.as_deref(),
        has_node_on_path(),
        &options,
    );

    let res = run_ytdlp_with_fallback(
        &app,
        &args,
        Some((
            &validated_task_id,
            "ytdlp-download-progress",
            Some(&registry),
        )),
    )
    .await;
    drop(cookie_file);
    drop(proxy_config_file);

    let resolved_path = if filename
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        Some(path_for_cli(&canon_dir.join(&safe_filename)))
    } else {
        None
    };

    match res {
        Ok(out) => {
            let safe_stderr = crate::proxy::redact_proxy_userinfo(&out.stderr);
            let status = if out.code == 0 { "complete" } else { "error" };
            let _ = app.emit(
                "ytdlp-download-terminal",
                SidecarTerminalPayload {
                    task_id: validated_task_id,
                    status,
                    code: Some(out.code),
                    error: if out.code == 0 {
                        None
                    } else {
                        Some(concise_stderr(&safe_stderr))
                    },
                },
            );
            Ok(YtdlpDownloadResult {
                code: out.code,
                stdout: out.stdout,
                stderr: safe_stderr,
                path: resolved_path,
            })
        }
        Err(err) => {
            let safe_err = crate::proxy::redact_proxy_userinfo(&err);
            let status = if safe_err.to_ascii_lowercase().contains("cancelled") {
                "cancelled"
            } else {
                "error"
            };
            let _ = app.emit(
                "ytdlp-download-terminal",
                SidecarTerminalPayload {
                    task_id: validated_task_id,
                    status,
                    code: None,
                    error: Some(safe_err.clone()),
                },
            );
            Err(safe_err)
        }
    }
}

#[tauri::command]
pub async fn ffmpeg_mux(
    app: tauri::AppHandle,
    task_id: String,
    v_path: String,
    audio_inputs: Vec<FfmpegAudioInput>,
    subtitle_inputs: Option<Vec<FfmpegSubtitleInput>>,
    final_path: String,
) -> Result<i32, String> {
    let validated_task_id = validate_task_id(&task_id)?;
    if audio_inputs.is_empty() {
        return Err("At least one audio input is required for FFmpeg muxing".to_string());
    }

    let allowed_roots = crate::fs_ops::resolve_allowed_download_roots(&app);
    let safe_v_path = validate_ffmpeg_input_file(&v_path, &allowed_roots)?;

    let mut validated_audios = Vec::with_capacity(audio_inputs.len());
    for audio in &audio_inputs {
        let safe_a_path = validate_ffmpeg_input_file(&audio.path, &allowed_roots)?;
        let language = validate_ffmpeg_language(audio.language.as_deref())?;
        let label = sanitize_ffmpeg_label(audio.label.as_deref());
        validated_audios.push(ValidatedFfmpegAudio {
            path: safe_a_path,
            language,
            label,
            is_default: audio.is_default.unwrap_or(false),
        });
    }

    let mut validated_subtitles = Vec::new();
    if let Some(subs) = subtitle_inputs {
        validated_subtitles.reserve(subs.len());
        for sub in &subs {
            let safe_s_path = validate_ffmpeg_input_file(&sub.path, &allowed_roots)?;
            let language = validate_ffmpeg_language(sub.language.as_deref())?;
            let label = sanitize_ffmpeg_label(sub.label.as_deref());
            validated_subtitles.push(ValidatedFfmpegSubtitle {
                path: safe_s_path,
                language,
                label,
            });
        }
    }

    let safe_final_path = validate_ffmpeg_output_path(&final_path, &allowed_roots)?;
    let args = build_ffmpeg_mux_args(
        &safe_v_path,
        &validated_audios,
        &validated_subtitles,
        &safe_final_path,
    );

    let out = run_sidecar_streaming(
        &app,
        "pdm-ffmpeg",
        "ffmpeg",
        &args,
        &validated_task_id,
        "ffmpeg-progress",
    )
    .await?;

    Ok(out.code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn test_sidecar_filename_escapes_percent_and_append_bounded_line() {
        assert_eq!(
            sanitize_sidecar_filename("%(title)s_100%.mp4").unwrap(),
            "%%(title)s_100%%.mp4"
        );
        // Verify off-by-one boundary: when buf.len() == max_bytes - 1, no trailing dangling '\n' is pushed
        let mut buf = "a".repeat(MAX_SIDECAR_OUTPUT_BYTES - 1);
        append_bounded_line(&mut buf, "overflow");
        assert_eq!(buf.len(), MAX_SIDECAR_OUTPUT_BYTES - 1);
        assert!(!buf.ends_with('\n'));
    }

    #[test]
    fn test_sidecar_filename_and_format_id_sanitization() {
        assert_eq!(
            sanitize_sidecar_filename("video-title.mp4").unwrap(),
            "video-title.mp4"
        );
        assert_eq!(
            sanitize_sidecar_filename("Wait.. What.mp4").unwrap(),
            "Wait.. What.mp4"
        );
        #[cfg(windows)]
        assert_eq!(
            sanitize_sidecar_filename("--concat:/etc/passwd\0.mp4").unwrap(),
            "concatetcpasswd.mp4"
        );
        #[cfg(not(windows))]
        assert_eq!(
            sanitize_sidecar_filename("--concat:/etc/passwd\0.mp4").unwrap(),
            "concat:etcpasswd.mp4"
        );
        assert_eq!(
            resolve_ytdlp_download_filename(None).unwrap(),
            "%(title)s.%(ext)s"
        );
        assert_eq!(
            resolve_ytdlp_download_filename(Some("   ")).unwrap(),
            "%(title)s.%(ext)s"
        );
        assert!(sanitize_sidecar_filename(".").is_err());
        assert!(sanitize_sidecar_filename("..").is_err());
        assert!(sanitize_sidecar_filename("---").is_err());
        assert!(sanitize_sidecar_filename("\0\r\n").is_err());

        assert_eq!(validate_format_id("137+140").unwrap(), "137+140");
        assert_eq!(validate_format_id("best_mp4.1").unwrap(), "best_mp4.1");
        assert!(validate_format_id("-exec").is_err());
        assert!(validate_format_id("137;rm -rf /").is_err());
        assert!(validate_format_id(&"a".repeat(65)).is_err());
    }

    #[test]
    fn test_temp_proxy_config_file_permissions_and_drop() {
        let proxy = crate::proxy::ResolvedProxy {
            id: "test-p".to_string(),
            protocol: crate::proxy::ProxyProtocol::Http,
            host: "1.2.3.4".to_string(),
            port: 8080,
            username: Some("alice".to_string()),
            password: Some("s3cr3t".to_string()),
            allow_local_proxy: false,
        };
        assert!(
            TempProxyConfigFile::create_for_proxy(None, &proxy).is_err(),
            "TempProxyConfigFile must fail closed when app_local_data_dir is unavailable"
        );
        let base_dir = std::env::temp_dir().join(format!(
            "pdm-proxy-tmp-test-{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        let path = {
            let tmp = TempProxyConfigFile::create_for_proxy_in_base_dir(&base_dir, &proxy)
                .expect("create temp cfg");
            let p = tmp.path().to_path_buf();
            assert!(p.exists());
            assert!(p.starts_with(base_dir.join("proxy-tmp")));
            let content = fs::read_to_string(&p).expect("read temp cfg");
            assert!(content.contains("--proxy http://alice:s3cr3t@1.2.3.4:8080"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
            }
            p
        };
        assert!(
            !path.exists(),
            "TempProxyConfigFile must be removed on Drop"
        );
        let _ = fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn test_validate_ytdlp_stream_url_allows_registered_range_proxy_only() {
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137".to_string(),
                vec![],
            )
            .expect("register");
        let token = proxy_url.rsplit('/').next().unwrap().to_string();

        assert!(validate_ytdlp_stream_url(&proxy_url, Some(&token), &proxy).is_ok());
        assert!(validate_ytdlp_stream_url(&proxy_url, Some("wrong-token"), &proxy).is_err());
        assert!(validate_ytdlp_stream_url(&proxy_url, None, &proxy).is_err());
        assert!(validate_ytdlp_stream_url("https://cdn.example.com/v.mp4", None, &proxy).is_ok());
    }

    #[test]
    fn test_ffmpeg_mux_path_language_and_arg_validation() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_sidecars_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        let allowed_dir = temp_dir.join("downloads");
        let foreign_dir = temp_dir.join("foreign");
        fs::create_dir_all(&allowed_dir).unwrap();
        fs::create_dir_all(&foreign_dir).unwrap();

        let allowed_canon = allowed_dir.canonicalize().unwrap();
        let allowed_roots = vec![allowed_canon.clone()];

        let v_file = allowed_dir.join("video.mp4");
        let a_file = allowed_dir.join("audio.m4a");
        let foreign_file = foreign_dir.join("evil.mp4");
        fs::write(&v_file, b"v").unwrap();
        fs::write(&a_file, b"a").unwrap();
        fs::write(&foreign_file, b"e").unwrap();

        assert!(validate_ffmpeg_input_file(&v_file.to_string_lossy(), &allowed_roots).is_ok());
        assert!(
            validate_ffmpeg_input_file(&foreign_file.to_string_lossy(), &allowed_roots).is_err()
        );
        assert!(validate_ffmpeg_input_file("relative.mp4", &allowed_roots).is_err());
        assert!(validate_ffmpeg_input_file("file:///etc/passwd", &allowed_roots).is_err());

        let final_ok = allowed_dir.join("final.mp4");
        let final_bad_dash = allowed_dir.join("-flag.mp4");
        let final_colon = allowed_dir.join("Part 1: Intro.video.mp4");
        let final_outside = foreign_dir.join("out.mp4");
        assert!(validate_ffmpeg_output_path(&final_ok.to_string_lossy(), &allowed_roots).is_ok());
        assert!(
            validate_ffmpeg_output_path(&final_bad_dash.to_string_lossy(), &allowed_roots).is_err()
        );
        #[cfg(not(windows))]
        {
            let colon_input = allowed_dir.join("Part 1: Intro.video.mp4");
            fs::write(&colon_input, b"vc").unwrap();
            assert!(
                validate_ffmpeg_input_file(&colon_input.to_string_lossy(), &allowed_roots).is_ok()
            );
            assert!(
                validate_ffmpeg_output_path(&final_colon.to_string_lossy(), &allowed_roots).is_ok()
            );
        }
        #[cfg(windows)]
        assert!(
            validate_ffmpeg_output_path(&final_colon.to_string_lossy(), &allowed_roots).is_err()
        );
        assert!(
            validate_ffmpeg_output_path(&final_outside.to_string_lossy(), &allowed_roots).is_err()
        );

        assert_eq!(validate_ffmpeg_language(Some("eng")).unwrap(), "eng");
        assert_eq!(validate_ffmpeg_language(Some("und")).unwrap(), "und");
        assert!(validate_ffmpeg_language(Some("english")).is_err());
        assert!(validate_ffmpeg_language(Some("en1")).is_err());
        assert_eq!(
            sanitize_ffmpeg_label(Some(" English\r\n\0HD ")),
            "EnglishHD"
        );

        let args = build_ffmpeg_mux_args(
            &v_file.to_string_lossy(),
            &[
                ValidatedFfmpegAudio {
                    path: a_file.to_string_lossy().into_owned(),
                    language: "eng".to_string(),
                    label: "English".to_string(),
                    is_default: true,
                },
                ValidatedFfmpegAudio {
                    path: a_file.to_string_lossy().into_owned(),
                    language: "spa".to_string(),
                    label: "Spanish".to_string(),
                    is_default: false,
                },
            ],
            &[],
            &final_ok.to_string_lossy(),
        );
        assert!(args.starts_with(&[
            "-nostdin".to_string(),
            "-nostats".to_string(),
            "-loglevel".to_string(),
            "error".to_string(),
            "-protocol_whitelist".to_string(),
            "file".to_string(),
            "-y".to_string(),
            "-progress".to_string(),
            "pipe:1".to_string(),
        ]));
        let wl_pos = args
            .iter()
            .position(|a| a == "-protocol_whitelist")
            .unwrap();
        let input_pos = args.iter().position(|a| a == "-i").unwrap();
        assert!(wl_pos < input_pos);
        assert_eq!(args[wl_pos + 1], "file");
        assert!(args.contains(&"-disposition:a:0".to_string()));
        assert!(args.contains(&"language=eng".to_string()));
        assert!(args.contains(&"title=Spanish".to_string()));

        // Subtitle muxing: MP4 -> mov_text, MKV -> srt, preserving -protocol_whitelist file
        let s_file = allowed_dir.join("en.srt");
        fs::write(&s_file, b"1\n00:00:00,000 --> 00:00:01,000\nhi\n").unwrap();
        let sub_inputs = vec![ValidatedFfmpegSubtitle {
            path: s_file.to_string_lossy().into_owned(),
            language: "eng".to_string(),
            label: "English".to_string(),
        }];
        let mp4_sub_args = build_ffmpeg_mux_args(
            &v_file.to_string_lossy(),
            &[ValidatedFfmpegAudio {
                path: a_file.to_string_lossy().into_owned(),
                language: "und".to_string(),
                label: String::new(),
                is_default: true,
            }],
            &sub_inputs,
            &final_ok.to_string_lossy(),
        );
        assert!(mp4_sub_args
            .windows(2)
            .any(|w| w == ["-protocol_whitelist", "file"]));
        assert!(mp4_sub_args.windows(2).any(|w| w == ["-map", "2:s:0"]));
        assert!(mp4_sub_args.windows(2).any(|w| w == ["-c:s", "mov_text"]));
        assert!(mp4_sub_args
            .windows(2)
            .any(|w| w == ["-metadata:s:s:0", "language=eng"]));
        assert!(mp4_sub_args
            .windows(2)
            .any(|w| w == ["-metadata:s:s:0", "title=English"]));

        let final_mkv = allowed_dir.join("final.mkv");
        let mkv_sub_args = build_ffmpeg_mux_args(
            &v_file.to_string_lossy(),
            &[ValidatedFfmpegAudio {
                path: a_file.to_string_lossy().into_owned(),
                language: "und".to_string(),
                label: String::new(),
                is_default: true,
            }],
            &sub_inputs,
            &final_mkv.to_string_lossy(),
        );
        assert!(mkv_sub_args
            .windows(2)
            .any(|w| w == ["-protocol_whitelist", "file"]));
        assert!(mkv_sub_args.windows(2).any(|w| w == ["-c:s", "srt"]));

        let final_webm = allowed_dir.join("final.webm");
        let webm_sub_args = build_ffmpeg_mux_args(
            &v_file.to_string_lossy(),
            &[ValidatedFfmpegAudio {
                path: a_file.to_string_lossy().into_owned(),
                language: "und".to_string(),
                label: String::new(),
                is_default: true,
            }],
            &sub_inputs,
            &final_webm.to_string_lossy(),
        );
        assert!(webm_sub_args
            .windows(2)
            .any(|w| w == ["-protocol_whitelist", "file"]));
        assert!(webm_sub_args.windows(2).any(|w| w == ["-c:s", "webvtt"]));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_ytdlp_subtitle_and_embed_flags_and_injection_rejection() {
        assert_eq!(validate_subtitle_lang("en").unwrap(), "en");
        assert_eq!(validate_subtitle_lang("en-US").unwrap(), "en-US");
        assert_eq!(validate_subtitle_lang("zh_Hans").unwrap(), "zh_Hans");
        assert!(validate_subtitle_lang("-exec").is_err());
        assert!(validate_subtitle_lang("en,fr;rm").is_err());
        assert!(validate_subtitle_lang("en fr").is_err());
        assert!(validate_subtitle_lang("../en").is_err());
        assert!(validate_subtitle_lang("").is_err());
        assert!(validate_subtitle_lang(&"a".repeat(21)).is_err());

        let langs = vec!["en".to_string(), "es-MX".to_string(), "en".to_string()];
        let opts = YtdlpDownloadOptions {
            subtitle_langs: Some(&langs),
            include_auto_subs: true,
            embed_subs: true,
            embed_chapters: true,
            embed_thumbnail: true,
            ..Default::default()
        };
        let args = build_ytdlp_download_args_with_options(
            "https://example.com/playlist.m3u8",
            Path::new("/tmp/dl"),
            "out.mp4",
            Some("137"),
            false,
            &opts,
        );
        assert!(args.iter().any(|a| a == "--write-subs"));
        assert!(args.iter().any(|a| a == "--write-auto-subs"));
        assert!(args.windows(2).any(|w| w == ["--sub-langs", "en,es-MX"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--sub-format", "srt/vtt/best"]));
        assert!(args.iter().any(|a| a == "--embed-subs"));
        assert!(args.iter().any(|a| a == "--embed-chapters"));
        assert!(args.iter().any(|a| a == "--embed-thumbnail"));
        let dash_pos = args.iter().position(|a| a == "--").unwrap();
        let sub_pos = args.iter().position(|a| a == "--sub-langs").unwrap();
        assert!(sub_pos < dash_pos);

        // Without subtitle_langs, no --write-subs / --embed-subs emitted
        let no_sub_opts = YtdlpDownloadOptions {
            embed_subs: true,
            ..Default::default()
        };
        let no_sub_args = build_ytdlp_download_args_with_options(
            "https://example.com/playlist.m3u8",
            Path::new("/tmp/dl"),
            "out.mp4",
            None,
            false,
            &no_sub_opts,
        );
        assert!(!no_sub_args.iter().any(|a| a == "--write-subs"));
        assert!(!no_sub_args.iter().any(|a| a == "--embed-subs"));
    }

    #[test]
    fn test_ytdlp_fallback_decision_and_outcome_selection() {
        let sidecar_ok = Ok(SidecarExecOutput {
            code: 0,
            stdout: "{\"id\":\"ok\"}".to_string(),
            stderr: String::new(),
        });
        assert!(!should_fallback_to_system_ytdlp(&sidecar_ok));
        assert_eq!(
            select_ytdlp_outcome(Some(sidecar_ok.clone()), None),
            sidecar_ok
        );

        // Non-zero sidecar exit does NOT trigger fallback (avoids masking HTTP 404 / video unavailable)
        let sidecar_nonzero = Ok(SidecarExecOutput {
            code: 1,
            stdout: String::new(),
            stderr: "ERROR: Signature extraction failed".to_string(),
        });
        assert!(!should_fallback_to_system_ytdlp(&sidecar_nonzero));
        let sys_ok = Ok(SidecarExecOutput {
            code: 0,
            stdout: "{\"id\":\"sys\"}".to_string(),
            stderr: String::new(),
        });
        assert_eq!(
            select_ytdlp_outcome(Some(sidecar_nonzero.clone()), Some(sys_ok.clone())),
            sys_ok
        );

        // Spawn error also triggers fallback
        let sidecar_spawn_err: Result<SidecarExecOutput, String> =
            Err("sidecar missing".to_string());
        assert!(should_fallback_to_system_ytdlp(&sidecar_spawn_err));
        assert_eq!(
            select_ytdlp_outcome(Some(sidecar_spawn_err.clone()), Some(sys_ok.clone())),
            sys_ok
        );

        // Timeouts and stdout overflows do NOT trigger a duplicate fallback run
        let sidecar_timeout: Result<SidecarExecOutput, String> =
            Err("pdm-yt-dlp timed out after 60s".to_string());
        assert!(!should_fallback_to_system_ytdlp(&sidecar_timeout));
        let sidecar_overflow: Result<SidecarExecOutput, String> =
            Err("pdm-yt-dlp stdout exceeded maximum allowed size (16 MiB)".to_string());
        assert!(!should_fallback_to_system_ytdlp(&sidecar_overflow));

        // When both fail, informative combined error is returned
        let sys_nonzero = Ok(SidecarExecOutput {
            code: 2,
            stdout: String::new(),
            stderr: "ERROR: Video unavailable".to_string(),
        });
        let err_both_nonzero =
            select_ytdlp_outcome(Some(sidecar_nonzero.clone()), Some(sys_nonzero)).unwrap_err();
        assert!(err_both_nonzero.contains("Video unavailable"));
        assert!(err_both_nonzero.contains("Signature extraction failed"));

        let err_sys_missing = select_ytdlp_outcome(
            Some(sidecar_nonzero),
            Some(Err("Failed to spawn yt-dlp: NotFound".to_string())),
        )
        .unwrap_err();
        assert!(err_sys_missing.contains("Signature extraction failed"));
        assert!(err_sys_missing.contains("NotFound"));

        // Node runtime arg inclusion and --no-playlist enforcement
        let with_node = build_ytdlp_extract_args_with_node(
            "https://www.youtube.com/watch?v=1&list=RD1&start_radio=1",
            true,
        );
        assert!(with_node.windows(2).any(|w| w == ["--js-runtimes", "node"]));
        let extract_dash = with_node.iter().position(|a| a == "--").unwrap();
        let extract_no_pl = with_node
            .iter()
            .position(|a| a == "--no-playlist")
            .expect("extract args must include --no-playlist");
        assert!(extract_no_pl < extract_dash);

        let without_node =
            build_ytdlp_extract_args_with_node("https://www.youtube.com/watch?v=1", false);
        assert!(!without_node.iter().any(|a| a == "--js-runtimes"));
        assert!(without_node.iter().any(|a| a == "--no-playlist"));

        let dl_with_node = build_ytdlp_download_args_with_node(
            "https://example.com/v.mp4",
            Path::new("/tmp/dl"),
            "out.mp4",
            Some("137"),
            true,
        );
        assert!(dl_with_node
            .windows(2)
            .any(|w| w == ["--js-runtimes", "node"]));
        let dl_dash = dl_with_node.iter().position(|a| a == "--").unwrap();
        let dl_no_pl = dl_with_node
            .iter()
            .position(|a| a == "--no-playlist")
            .expect("download args must include --no-playlist");
        assert!(dl_no_pl < dl_dash);
    }

    #[test]
    fn test_parse_proc_children_pids_filters_invalid_and_self() {
        let parsed = parse_proc_children_pids("0 1 42 1000 abc -5 2048", 1000);
        assert_eq!(parsed, vec![42, 2048]);
    }

    #[test]
    fn test_prune_orphaned_cookie_files_removes_only_pdm_jars() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_cookie_prune_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let orphan = temp_dir.join("pdm-ytdlp-cookies-deadbeef.txt");
        let keep = temp_dir.join("unrelated-file.txt");
        fs::write(&orphan, b"stale").unwrap();
        fs::write(&keep, b"keep").unwrap();

        prune_orphaned_cookie_files_in_dir(&temp_dir);
        assert!(!orphan.exists());
        assert!(keep.exists());

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_prune_orphaned_proxy_config_files_removes_only_pdm_confs() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_proxy_prune_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let orphan = temp_dir.join("pdm-ytdlp-proxy-deadbeef.conf");
        let keep = temp_dir.join("unrelated-file.conf");
        fs::write(&orphan, b"--proxy http://127.0.0.1:8080\n").unwrap();
        fs::write(&keep, b"keep").unwrap();

        #[cfg(unix)]
        let symlink_path = {
            let link = temp_dir.join("pdm-ytdlp-proxy-link.conf");
            std::os::unix::fs::symlink(&keep, &link).unwrap();
            link
        };

        prune_orphaned_proxy_config_files_in_dir(&temp_dir);
        assert!(!orphan.exists());
        assert!(keep.exists());
        #[cfg(unix)]
        assert!(fs::symlink_metadata(&symlink_path).is_ok());

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_should_use_bundled_ffmpeg_location_checks_sibling_ffprobe() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_ffmpeg_loc_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let ffmpeg = temp_dir.join("pdm-ffmpeg");
        assert!(!should_use_bundled_ffmpeg_location(&ffmpeg, false));

        fs::write(&ffmpeg, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ffmpeg, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // No sibling ffprobe: omit if system ffmpeg/ffprobe exists, use otherwise.
        assert!(!should_use_bundled_ffmpeg_location(&ffmpeg, true));
        assert!(should_use_bundled_ffmpeg_location(&ffmpeg, false));

        let ffprobe = temp_dir.join("ffprobe");
        fs::write(&ffprobe, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // With sibling ffprobe: use bundled ffmpeg even when system ffmpeg exists.
        assert!(should_use_bundled_ffmpeg_location(&ffmpeg, true));
        assert!(should_use_bundled_ffmpeg_location(&ffmpeg, false));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_is_usable_sidecar_binary_rejects_empty_stub_and_missing() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_sidecar_usable_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();

        let missing = temp_dir.join("missing-bin");
        assert!(!is_usable_sidecar_binary(&missing));

        let empty_stub = temp_dir.join("empty-stub");
        fs::write(&empty_stub, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&empty_stub, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(!is_usable_sidecar_binary(&empty_stub));

        let real_bin = temp_dir.join("real-bin");
        fs::write(&real_bin, b"#!/bin/sh\necho ok\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&real_bin, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(!is_usable_sidecar_binary(&real_bin));
            fs::set_permissions(&real_bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(is_usable_sidecar_binary(&real_bin));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_format_system_only_ytdlp_error_is_clean() {
        let err_missing = select_ytdlp_outcome(
            None,
            Some(Err(
                "Failed to spawn yt-dlp: No such file or directory (os error 2)".to_string(),
            )),
        )
        .unwrap_err();
        assert_eq!(
            err_missing,
            "yt-dlp is not installed on this system. Install yt-dlp (and nodejs/deno for YouTube) to download streaming media."
        );
        assert!(!err_missing.to_ascii_lowercase().contains("sidecar"));

        let err_nonzero = select_ytdlp_outcome(
            None,
            Some(Ok(SidecarExecOutput {
                code: 1,
                stdout: String::new(),
                stderr: "ERROR: [youtube] No supported JavaScript runtime could be found"
                    .to_string(),
            })),
        )
        .unwrap_err();
        assert!(err_nonzero.starts_with("yt-dlp failed (code 1): "));
        assert!(!err_nonzero.to_ascii_lowercase().contains("sidecar"));
        assert!(err_nonzero.contains("nodejs or deno"));

        let huge_stderr = "E".repeat(1200);
        let err_huge = select_ytdlp_outcome(
            None,
            Some(Ok(SidecarExecOutput {
                code: 2,
                stdout: String::new(),
                stderr: huge_stderr,
            })),
        )
        .unwrap_err();
        assert!(err_huge.starts_with("yt-dlp failed (code 2): "));
        assert!(err_huge.ends_with("..."));
        assert!(err_huge.len() < 600);
    }

    #[test]
    fn test_cookie_domain_for_host_scoping() {
        assert_eq!(
            cookie_domain_for_host("www.facebook.com").unwrap(),
            (".facebook.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("x.com").unwrap(),
            (".x.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("mobile.twitter.com").unwrap(),
            (".twitter.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("www.instagram.com").unwrap(),
            (".instagram.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("www.youtube.com").unwrap(),
            (".youtube.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("old.reddit.com").unwrap(),
            (".reddit.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("www.tiktok.com").unwrap(),
            (".tiktok.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("player.vimeo.com").unwrap(),
            (".vimeo.com".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("www.twitch.tv").unwrap(),
            (".twitch.tv".to_string(), true)
        );
        assert_eq!(
            cookie_domain_for_host("www.dailymotion.com").unwrap(),
            (".dailymotion.com".to_string(), true)
        );
        // Unlisted domains and multi-tenant suffixes MUST stay host-only
        assert_eq!(
            cookie_domain_for_host("alice.github.io").unwrap(),
            ("alice.github.io".to_string(), false)
        );
        assert_eq!(
            cookie_domain_for_host("shop.com.bd").unwrap(),
            ("shop.com.bd".to_string(), false)
        );
        assert_eq!(
            cookie_domain_for_host("bucket.s3.amazonaws.com").unwrap(),
            ("bucket.s3.amazonaws.com".to_string(), false)
        );
        assert_eq!(
            cookie_domain_for_host("www.bbc.co.uk").unwrap(),
            ("www.bbc.co.uk".to_string(), false)
        );
        assert_eq!(
            cookie_domain_for_host("evil-x.com").unwrap(),
            ("evil-x.com".to_string(), false)
        );
        assert_eq!(
            cookie_domain_for_host("127.0.0.1").unwrap(),
            ("127.0.0.1".to_string(), false)
        );
        assert_eq!(
            cookie_domain_for_host("[::1]").unwrap(),
            ("::1".to_string(), false)
        );
        assert!(cookie_domain_for_host("localhost").is_err());
        assert!(cookie_domain_for_host("sub.localhost").is_err());
        assert!(cookie_domain_for_host("printer.local").is_err());
        assert!(cookie_domain_for_host("intranet").is_err());
        assert!(cookie_domain_for_host("").is_err());
    }

    #[test]
    fn test_format_netscape_cookies_sanitizes_and_bounds() {
        let https_url = reqwest::Url::parse("https://mobile.x.com/user/status/123").unwrap();
        let jar = format_netscape_cookies(
            "auth_token=abc123; __Host-csrf=tok99; ct0=xyz=456==; bad\nline=1; tab\tval=2; cr\r=3; nul\0=4; =empty; noeq; ok=final",
            &https_url,
        )
        .unwrap()
        .expect("cookie jar");
        let lines: Vec<&str> = jar.lines().collect();
        assert_eq!(lines[0], "# Netscape HTTP Cookie File");
        assert_eq!(lines[1], ".x.com\tTRUE\t/\tTRUE\t0\tauth_token\tabc123");
        assert_eq!(
            lines[2],
            "mobile.x.com\tFALSE\t/\tTRUE\t0\t__Host-csrf\ttok99"
        );
        assert_eq!(lines[3], ".x.com\tTRUE\t/\tTRUE\t0\tct0\txyz=456==");
        assert_eq!(lines[4], ".x.com\tTRUE\t/\tTRUE\t0\tok\tfinal");
        assert_eq!(lines.len(), 5);

        let gh_url = reqwest::Url::parse("https://alice.github.io/video").unwrap();
        let gh_jar = format_netscape_cookies("sid=gh", &gh_url)
            .unwrap()
            .expect("gh cookie jar");
        assert_eq!(
            gh_jar,
            "# Netscape HTTP Cookie File\nalice.github.io\tFALSE\t/\tTRUE\t0\tsid\tgh\n"
        );

        let ip_http_url = reqwest::Url::parse("http://127.0.0.1:8080/video").unwrap();
        let ip_jar = format_netscape_cookies("sid=hello", &ip_http_url)
            .unwrap()
            .expect("ip cookie jar");
        assert_eq!(
            ip_jar,
            "# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tsid\thello\n"
        );

        assert_eq!(
            format_netscape_cookies("   ; =noval ; bad\tpair=1", &https_url).unwrap(),
            None
        );

        let oversized = format!("tok={}", "a".repeat(MAX_COOKIE_HEADER_BYTES));
        assert!(format_netscape_cookies(&oversized, &https_url).is_err());
    }

    #[test]
    fn test_build_ytdlp_extract_args_with_options_and_crlf_stripping() {
        let cookie_path = Path::new("/tmp/pdm-ytdlp-cookies-test.txt");
        let opts = YtdlpExtractOptions {
            cookies_path: Some(cookie_path),
            proxy_config_path: None,
            user_agent: Some("MyBrowser/1.0\r\nX-Injected: bad\0"),
            referrer: Some("https://x.com/user/status/1\r\nEvil: 1"),
        };
        let args =
            build_ytdlp_extract_args_with_options("https://x.com/user/status/1", false, &opts);
        let dash_dash = args.iter().position(|a| a == "--").unwrap();
        let cookies_pos = args.iter().position(|a| a == "--cookies").unwrap();
        let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
        let ref_pos = args.iter().position(|a| a == "--referer").unwrap();

        assert!(cookies_pos < dash_dash);
        assert!(ua_pos < dash_dash);
        assert!(ref_pos < dash_dash);
        assert_eq!(args[cookies_pos + 1], path_for_cli(cookie_path));
        assert_eq!(args[ua_pos + 1], "MyBrowser/1.0X-Injected: bad");
        assert_eq!(args[ref_pos + 1], "https://x.com/user/status/1Evil: 1");

        // Ensure raw Cookie header is never placed on argv
        assert!(!args
            .iter()
            .any(|a| a.to_ascii_lowercase().contains("cookie:")));

        // Default helper still appends `-- <url>` without auth flags
        let default_args = build_ytdlp_extract_args("https://x.com/user/status/1");
        assert!(
            default_args.ends_with(&["--".to_string(), "https://x.com/user/status/1".to_string(),])
        );
        assert!(!default_args.iter().any(|a| a == "--cookies"));

        // Leading-dash header values are omitted to prevent flag injection
        let bad_opts = YtdlpExtractOptions {
            cookies_path: None,
            proxy_config_path: None,
            user_agent: Some("--exec=bad"),
            referrer: Some("-flag"),
        };
        let plain =
            build_ytdlp_extract_args_with_options("https://x.com/user/status/1", false, &bad_opts);
        assert!(!plain.iter().any(|a| a == "--cookies"));
        assert!(!plain.iter().any(|a| a == "--user-agent"));
        assert!(!plain.iter().any(|a| a == "--referer"));
        assert_eq!(
            sanitize_extract_header_value(Some(&"u".repeat(2048)))
                .unwrap()
                .len(),
            MAX_EXTRACT_HEADER_VALUE_BYTES
        );
        // All ASCII control chars are stripped and whitespace is collapsed
        assert_eq!(
            sanitize_extract_header_value(Some("  Agent/1.0\x1b[31m\x07\x7f   Extra\tTab  ")),
            Some("Agent/1.0[31m ExtraTab".to_string())
        );
    }

    #[test]
    fn test_temp_cookie_file_permissions_and_drop_cleanup() {
        let guard = TempCookieFile::create(b"# Netscape HTTP Cookie File\n").unwrap();
        let path = guard.path().to_path_buf();
        assert!(path.exists());
        assert!(path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("pdm-ytdlp-cookies-") && n.ends_with(".txt")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        drop(guard);
        assert!(!path.exists());
    }

    #[test]
    fn test_validate_task_id_strict_pattern() {
        assert_eq!(validate_task_id("task_1-ABC").unwrap(), "task_1-ABC");
        assert_eq!(validate_task_id(&"a".repeat(64)).unwrap().len(), 64);
        assert!(validate_task_id("").is_err());
        assert!(validate_task_id("   ").is_err());
        assert!(validate_task_id(&"a".repeat(65)).is_err());
        assert!(validate_task_id("task:1").is_err());
        assert!(validate_task_id("task/1").is_err());
        assert!(validate_task_id("task 1").is_err());
        assert!(validate_task_id("task\n1").is_err());
    }

    #[test]
    fn test_sidecar_process_registry_lifecycle() {
        let registry = SidecarProcessRegistry::default();
        assert!(!registry.is_registered("missing"));
        assert!(!registry.cancel("missing"));

        let guard = RegistryCleanupGuard {
            registry: &registry,
            task_id: "never-inserted".to_string(),
            token: 999,
        };
        drop(guard);
        assert!(!registry.is_registered("never-inserted"));

        // Stale cleanup guard for run #1 must NOT evict resumed run #2 sharing the same task_id.
        let tok1 = registry.insert_token_only("shared-task");
        let tok2 = registry.insert_token_only("shared-task");
        assert_ne!(tok1, tok2);
        {
            let stale_guard = RegistryCleanupGuard {
                registry: &registry,
                task_id: "shared-task".to_string(),
                token: tok1,
            };
            drop(stale_guard);
        }
        assert!(registry.is_registered("shared-task"));
        assert!(registry.take_child_for_token("shared-task", tok1).is_none());

        // Matching guard for run #2 removes the entry cleanly.
        {
            let current_guard = RegistryCleanupGuard {
                registry: &registry,
                task_id: "shared-task".to_string(),
                token: tok2,
            };
            drop(current_guard);
        }
        assert!(!registry.is_registered("shared-task"));

        // kill_all on empty registry is safe and idempotent.
        registry.kill_all();
    }

    #[test]
    fn test_should_fallback_to_system_ytdlp_blocks_cancel_and_stall() {
        assert!(!should_fallback_to_system_ytdlp(&Err(
            "Download cancelled".to_string()
        )));
        assert!(!should_fallback_to_system_ytdlp(&Err(
            "pdm-yt-dlp stalled (no output for 120s)".to_string()
        )));
        assert!(!should_fallback_to_system_ytdlp(&Err(
            "yt-dlp timed out after 60s".to_string()
        )));
        assert!(!should_fallback_to_system_ytdlp(&Err(
            "stdout exceeded maximum allowed size".to_string()
        )));
        assert!(should_fallback_to_system_ytdlp(&Err(
            "Failed to spawn pdm-yt-dlp: No such file or directory".to_string()
        )));
    }

    #[test]
    fn test_build_ytdlp_download_args_with_options() {
        let cookie_path = Path::new("/tmp/pdm-ytdlp-cookies-dl.txt");
        let ffmpeg_path = Path::new("/opt/pdm/pdm-ffmpeg");
        let out_dir = Path::new("/tmp/downloads");
        let opts = YtdlpDownloadOptions {
            cookies_path: Some(cookie_path),
            user_agent: Some("TestUA/1.0\r\nBad: 1"),
            referrer: Some("https://example.com/watch"),
            ffmpeg_location: Some(ffmpeg_path),
            ..Default::default()
        };
        let args = build_ytdlp_download_args_with_options(
            "https://cdn.example.com/live/master.m3u8",
            out_dir,
            "stream.mp4",
            Some("best"),
            false,
            &opts,
        );
        let dash_dash = args.iter().position(|a| a == "--").unwrap();
        assert!(args.contains(&"--newline".to_string()));
        assert!(args.contains(&"--progress-template".to_string()));
        assert!(args.contains(&YTDLP_PROGRESS_TEMPLATE.to_string()));
        assert!(args.contains(&"--merge-output-format".to_string()));
        assert!(args.contains(&"mp4".to_string()));
        assert!(args.contains(&"--continue".to_string()));
        let ffmpeg_pos = args.iter().position(|a| a == "--ffmpeg-location").unwrap();
        assert_eq!(args[ffmpeg_pos + 1], path_for_cli(ffmpeg_path));
        let cookies_pos = args.iter().position(|a| a == "--cookies").unwrap();
        assert!(cookies_pos < dash_dash);
        assert_eq!(args[cookies_pos + 1], path_for_cli(cookie_path));
        let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
        assert_eq!(args[ua_pos + 1], "TestUA/1.0Bad: 1");
        let ref_pos = args.iter().position(|a| a == "--referer").unwrap();
        assert_eq!(args[ref_pos + 1], "https://example.com/watch");
        assert!(!args
            .iter()
            .any(|a| a.to_ascii_lowercase().contains("cookie:")));
    }

    #[test]
    fn test_build_ytdlp_playlist_args_with_options_and_cap_validation() {
        let cookie_path = Path::new("/tmp/pdm-ytdlp-cookies-pl.txt");
        let opts = YtdlpExtractOptions {
            cookies_path: Some(cookie_path),
            proxy_config_path: None,
            user_agent: Some("PlaylistUA/1.0\r\nBad: 1"),
            referrer: Some("https://www.youtube.com/playlist?list=PL123"),
        };

        // Default cap is 50
        let default_args = build_ytdlp_playlist_args_with_options(
            "https://www.youtube.com/playlist?list=PL123",
            None,
            false,
            &YtdlpExtractOptions::default(),
        )
        .expect("default playlist args");
        assert!(default_args
            .windows(2)
            .any(|w| w == ["--playlist-end", "50"]));
        assert!(default_args.iter().any(|a| a == "--flat-playlist"));
        assert!(default_args.iter().any(|a| a == "--dump-single-json"));
        assert!(default_args.iter().any(|a| a == "--no-warnings"));
        assert!(default_args.iter().any(|a| a == "--no-exec"));
        assert!(!default_args.iter().any(|a| a == "--js-runtimes"));
        assert!(!default_args.iter().any(|a| a == "--cookies"));
        assert!(default_args.ends_with(&[
            "--".to_string(),
            "https://www.youtube.com/playlist?list=PL123".to_string()
        ]));

        // Explicit cap with options and cookie file hygiene
        let args = build_ytdlp_playlist_args_with_options(
            "https://www.youtube.com/playlist?list=PL123",
            Some(200),
            true,
            &opts,
        )
        .expect("valid playlist args");
        let dash_dash = args.iter().position(|a| a == "--").unwrap();
        let cookies_pos = args.iter().position(|a| a == "--cookies").unwrap();
        let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
        let ref_pos = args.iter().position(|a| a == "--referer").unwrap();
        let end_pos = args.iter().position(|a| a == "--playlist-end").unwrap();
        assert!(end_pos < dash_dash);
        assert_eq!(args[end_pos + 1], "200");
        assert!(cookies_pos < dash_dash);
        assert_eq!(args[cookies_pos + 1], path_for_cli(cookie_path));
        assert!(ua_pos < dash_dash);
        assert_eq!(args[ua_pos + 1], "PlaylistUA/1.0Bad: 1");
        assert!(ref_pos < dash_dash);
        assert!(args.windows(2).any(|w| w == ["--js-runtimes", "node"]));
        assert!(!args
            .iter()
            .any(|a| a.to_ascii_lowercase().contains("cookie:")));

        // Boundary rejections
        assert!(build_ytdlp_playlist_args_with_options(
            "https://www.youtube.com/playlist?list=PL123",
            Some(0),
            false,
            &YtdlpExtractOptions::default(),
        )
        .is_err());
        assert!(build_ytdlp_playlist_args_with_options(
            "https://www.youtube.com/playlist?list=PL123",
            Some(201),
            false,
            &YtdlpExtractOptions::default(),
        )
        .is_err());
        assert!(build_ytdlp_playlist_args_with_options(
            "https://www.youtube.com/playlist?list=PL123",
            Some(1),
            false,
            &YtdlpExtractOptions::default(),
        )
        .is_ok());
    }

    #[test]
    fn test_resolve_ytdlp_binary_order_managed_bundled_system() {
        let unique = format!(
            "pdm-ytdlp-order-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).unwrap();

        let make_exec = |name: &str| {
            let p = dir.join(name);
            fs::write(&p, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }
            p
        };

        let managed = make_exec("managed-yt-dlp");
        let bundled = make_exec("bundled-yt-dlp");
        let system = make_exec("system-yt-dlp");

        // All three present -> managed wins
        assert_eq!(
            resolve_ytdlp_binary_order(Some(&managed), Some(&bundled), Some(&system)),
            YtdlpBinarySource::Managed(managed.clone())
        );

        // Managed absent -> bundled wins
        assert_eq!(
            resolve_ytdlp_binary_order(None, Some(&bundled), Some(&system)),
            YtdlpBinarySource::Bundled(bundled.clone())
        );

        // Only system present -> system wins
        assert_eq!(
            resolve_ytdlp_binary_order(None, None, Some(&system)),
            YtdlpBinarySource::System(system.clone())
        );

        // None present -> missing
        assert_eq!(
            resolve_ytdlp_binary_order(None, None, None),
            YtdlpBinarySource::Missing
        );

        // Symlinked managed override must be ignored
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let link = dir.join("managed-link");
            std::os::unix::fs::symlink(&system, &link).unwrap();
            assert!(!is_valid_managed_binary(&link));
            assert_eq!(
                resolve_ytdlp_binary_order(Some(&link), Some(&bundled), Some(&system)),
                YtdlpBinarySource::Bundled(bundled.clone())
            );

            // Group/world-writable managed override (0o777) must be rejected
            let writable = dir.join("managed-writable");
            fs::write(&writable, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
            fs::set_permissions(&writable, fs::Permissions::from_mode(0o777)).unwrap();
            assert!(!is_valid_managed_binary(&writable));
            assert_eq!(
                resolve_ytdlp_binary_order(Some(&writable), Some(&bundled), Some(&system)),
                YtdlpBinarySource::Bundled(bundled.clone())
            );

            // Managed binary inside a symlinked parent bin/ directory must be rejected
            let real_bin = dir.join("real-bin");
            fs::create_dir_all(&real_bin).unwrap();
            let inside_real = real_bin.join("yt-dlp");
            fs::write(&inside_real, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
            fs::set_permissions(&inside_real, fs::Permissions::from_mode(0o755)).unwrap();
            let link_bin = dir.join("link-bin");
            std::os::unix::fs::symlink(&real_bin, &link_bin).unwrap();
            let via_symlink_dir = link_bin.join("yt-dlp");
            assert!(!is_valid_managed_binary(&via_symlink_dir));
            assert_eq!(
                resolve_ytdlp_binary_order(Some(&via_symlink_dir), Some(&bundled), Some(&system)),
                YtdlpBinarySource::Bundled(bundled.clone())
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_wait_for_signal_or_deadline() {
        use std::sync::{Condvar, Mutex};

        let signal = Arc::new((Mutex::new(false), Condvar::new()));
        let start = Instant::now();
        let completed = wait_for_signal_or_deadline(&signal, Duration::from_millis(60));
        assert!(!completed);
        assert!(start.elapsed() >= Duration::from_millis(50));

        let sig_for_thread = Arc::clone(&signal);
        let notifier = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            let (lock, cvar) = &*sig_for_thread;
            let mut done = lock.lock().unwrap();
            *done = true;
            cvar.notify_all();
        });
        assert!(wait_for_signal_or_deadline(&signal, Duration::from_secs(2)));
        notifier.join().unwrap();

        // Already signaled returns immediately.
        assert!(wait_for_signal_or_deadline(&signal, Duration::from_millis(1)));
    }
}
