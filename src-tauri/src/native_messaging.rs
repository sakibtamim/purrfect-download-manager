use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::bridge::{
    resolve_rust_config_dir, validate_batch_download_payload, validate_download_payload_value,
    validate_grab_media_payload,
};

pub const NATIVE_HOST_NAME: &str = "com.purrfectsoftwareltd.pdm";
pub const FIREFOX_EXTENSION_ID: &str = "pdm-extension@purrfecthq.com";
pub const DEFAULT_CHROME_ALLOWED_ORIGINS: &[&str] =
    &["chrome-extension://jhkmpggcjoeiamjmefgeimckfjbiahdk/"];
pub const MAX_NMH_MESSAGE_BYTES: usize = 1_048_576;

const NMH_CONFIG_FILE: &str = "native-messaging-config.json";
const NMH_MANIFEST_FILENAME: &str = "com.purrfectsoftwareltd.pdm.json";
#[cfg(unix)]
const NMH_WRAPPER_SCRIPT: &str = "pdm-native-host.sh";
const MAX_EXTRA_ORIGINS: usize = 32;
const MAX_NMH_CONFIG_BYTES: u64 = 64 * 1024;
#[cfg(unix)]
const DETACHED_POLL_ATTEMPTS: usize = 50;
#[cfg(unix)]
const DETACHED_POLL_INTERVAL_MS: u64 = 100;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeMessagingConfigFile {
    #[serde(default)]
    extra_origins: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMessagingStatus {
    pub registered: bool,
    pub host_name: String,
    pub manifest_paths: Vec<String>,
    pub extra_origins: Vec<String>,
}

pub(crate) fn read_nmh_message<R: Read>(reader: &mut R) -> Result<Option<Value>, String> {
    let mut len_buf = [0u8; 4];
    let mut read_so_far = 0usize;
    while read_so_far < len_buf.len() {
        match reader.read(&mut len_buf[read_so_far..]) {
            Ok(0) => {
                if read_so_far == 0 {
                    return Ok(None);
                }
                return Err(format!(
                    "Truncated native messaging length header: got {} of 4 bytes",
                    read_so_far
                ));
            }
            Ok(n) => read_so_far += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(format!("Failed to read native messaging length: {}", err)),
        }
    }

    let msg_len = u32::from_le_bytes(len_buf) as usize;
    if msg_len == 0 {
        return Err("Empty native messaging frame".to_string());
    }
    if msg_len > MAX_NMH_MESSAGE_BYTES {
        return Err(format!(
            "Native messaging frame exceeds maximum size of {} bytes (got {})",
            MAX_NMH_MESSAGE_BYTES, msg_len
        ));
    }

    let mut payload = vec![0u8; msg_len];
    reader
        .read_exact(&mut payload)
        .map_err(|err| format!("Failed to read native messaging payload: {}", err))?;

    let value: Value = serde_json::from_slice(&payload)
        .map_err(|err| format!("Invalid UTF-8 JSON in native messaging frame: {}", err))?;
    Ok(Some(value))
}

pub(crate) fn write_nmh_message<W: Write>(writer: &mut W, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(value)
        .map_err(|err| format!("Failed to serialize native messaging reply: {}", err))?;
    if bytes.len() > MAX_NMH_MESSAGE_BYTES {
        return Err(format!(
            "Native messaging reply exceeds maximum size of {} bytes (got {})",
            MAX_NMH_MESSAGE_BYTES,
            bytes.len()
        ));
    }
    let len = u32::try_from(bytes.len())
        .map_err(|_| "Native messaging reply length overflow".to_string())?;
    writer
        .write_all(&len.to_le_bytes())
        .and_then(|()| writer.write_all(&bytes))
        .and_then(|()| writer.flush())
        .map_err(|err| format!("Failed to write native messaging reply: {}", err))
}

pub(crate) fn validate_chrome_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Invalid Chrome extension origin '{}'", raw));
    }
    let lower = trimmed.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("chrome-extension://") else {
        return Err(format!(
            "Invalid Chrome extension origin '{}': must start with chrome-extension://",
            trimmed
        ));
    };
    let Some(ext_id) = rest.strip_suffix('/') else {
        return Err(format!(
            "Invalid Chrome extension origin '{}': must end with '/'",
            trimmed
        ));
    };
    if ext_id.len() != 32 || !ext_id.bytes().all(|b| matches!(b, b'a'..=b'p')) {
        return Err(format!(
            "Invalid Chrome extension origin '{}': expected 32-char [a-p] extension ID",
            trimmed
        ));
    }
    Ok(lower)
}

#[cfg(test)]
pub(crate) fn validate_chrome_origins(origins: Vec<String>) -> Result<Vec<String>, String> {
    if origins.len() > MAX_EXTRA_ORIGINS {
        return Err(format!(
            "Too many native messaging origins: maximum is {}",
            MAX_EXTRA_ORIGINS
        ));
    }
    let mut normalized = Vec::with_capacity(origins.len());
    for raw in origins {
        if raw.trim().is_empty() {
            continue;
        }
        let origin = validate_chrome_origin(&raw)?;
        if !normalized.contains(&origin) {
            normalized.push(origin);
        }
    }
    Ok(normalized)
}

#[cfg(unix)]
pub(crate) fn shell_single_quote(raw: &str) -> Result<String, String> {
    if raw.contains('\0') {
        return Err("Executable path contains disallowed NUL byte".to_string());
    }
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('\'');
    for ch in raw.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    Ok(out)
}

#[cfg(unix)]
pub(crate) fn build_unix_wrapper_script(exe_path: &Path) -> Result<String, String> {
    let exe_str = exe_path
        .to_str()
        .ok_or_else(|| "Executable path is not valid UTF-8".to_string())?;
    let quoted = shell_single_quote(exe_str)?;
    Ok(format!(
        "#!/bin/sh\nexec {} --native-messaging-host \"$@\"\n",
        quoted
    ))
}

pub(crate) fn build_chromium_manifest(host_path: &Path, allowed_origins: &[String]) -> Value {
    let mut merged: Vec<String> = DEFAULT_CHROME_ALLOWED_ORIGINS
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    for origin in allowed_origins {
        if !merged.iter().any(|existing| existing == origin) {
            merged.push(origin.clone());
        }
    }
    json!({
        "name": NATIVE_HOST_NAME,
        "description": "Purrfect Download Manager Native Messaging Host",
        "path": host_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": merged,
    })
}

pub(crate) fn build_firefox_manifest(host_path: &Path) -> Value {
    json!({
        "name": NATIVE_HOST_NAME,
        "description": "Purrfect Download Manager Native Messaging Host",
        "path": host_path.to_string_lossy(),
        "type": "stdio",
        "allowed_extensions": [FIREFOX_EXTENSION_ID],
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BrowserKind {
    Chromium,
    Firefox,
}

fn candidate_linux_manifest_dirs(home_dir: &Path) -> Vec<(BrowserKind, PathBuf, PathBuf)> {
    vec![
        (
            BrowserKind::Chromium,
            home_dir.join(".config/google-chrome"),
            home_dir.join(".config/google-chrome/NativeMessagingHosts"),
        ),
        (
            BrowserKind::Chromium,
            home_dir.join(".config/chromium"),
            home_dir.join(".config/chromium/NativeMessagingHosts"),
        ),
        (
            BrowserKind::Chromium,
            home_dir.join(".config/BraveSoftware/Brave-Browser"),
            home_dir.join(".config/BraveSoftware/Brave-Browser/NativeMessagingHosts"),
        ),
        (
            BrowserKind::Chromium,
            home_dir.join(".config/microsoft-edge"),
            home_dir.join(".config/microsoft-edge/NativeMessagingHosts"),
        ),
        (
            BrowserKind::Chromium,
            home_dir.join(".config/vivaldi"),
            home_dir.join(".config/vivaldi/NativeMessagingHosts"),
        ),
        (
            BrowserKind::Firefox,
            home_dir.join(".mozilla"),
            home_dir.join(".mozilla/native-messaging-hosts"),
        ),
    ]
}

pub(crate) fn validate_appimage_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let canon = fs::canonicalize(path).ok()?;
    let meta = fs::metadata(&canon).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        if (mode & 0o111) == 0 || (mode & 0o022) != 0 {
            return None;
        }
        let parent_meta = fs::metadata(canon.parent()?).ok()?;
        if !parent_meta.is_dir() || (parent_meta.permissions().mode() & 0o022) != 0 {
            return None;
        }
    }
    Some(canon)
}

fn resolve_executable_path() -> Result<PathBuf, String> {
    if let Some(appimage) = std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()) {
        let candidate = PathBuf::from(&appimage);
        if let Some(valid) = validate_appimage_path(&candidate) {
            return Ok(valid);
        }
        log::warn!(
            "Ignoring invalid/unsafe APPIMAGE path '{}'; falling back to current executable",
            candidate.display()
        );
    }
    std::env::current_exe().map_err(|err| format!("Failed to resolve current executable: {}", err))
}

#[cfg(unix)]
fn ensure_non_symlink_dir(dir: &Path, enforce_0700: bool) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Directory '{}' must be a regular non-symlink directory",
                dir.display()
            ));
        }
    } else {
        fs::create_dir_all(dir)
            .map_err(|err| format!("Failed to create directory '{}': {}", dir.display(), err))?;
        let meta = fs::symlink_metadata(dir)
            .map_err(|err| format!("Failed to stat directory '{}': {}", dir.display(), err))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Created directory '{}' is not a regular non-symlink directory",
                dir.display()
            ));
        }
    }

    if enforce_0700 {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
            format!(
                "Failed to set 0700 permissions on directory '{}': {}",
                dir.display(),
                err
            )
        })?;
    }
    Ok(())
}

#[cfg(unix)]
fn write_file_atomic_mode(
    target_path: &Path,
    contents: &[u8],
    mode: u32,
    label: &str,
) -> Result<(), String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let parent = target_path.parent().ok_or_else(|| {
        format!(
            "{} '{}' has no parent directory",
            label,
            target_path.display()
        )
    })?;
    if let Ok(meta) = fs::symlink_metadata(target_path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite symlink {} '{}'",
                label,
                target_path.display()
            ));
        }
    }

    let token = crate::bridge::generate_ephemeral_token()?;
    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("pdm-tmp");
    let tmp_path = parent.join(format!(".{}.{}.tmp", file_name, token));

    let write_res = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&tmp_path)
        .and_then(|mut file| {
            file.write_all(contents)?;
            file.sync_all()
        });

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to write {} '{}': {}",
            label,
            target_path.display(),
            err
        ));
    }

    if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode)) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to set {:o} permissions on '{}': {}",
            mode,
            tmp_path.display(),
            err
        ));
    }

    if let Err(err) = fs::rename(&tmp_path, target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to finalize {} '{}': {}",
            label,
            target_path.display(),
            err
        ));
    }

    Ok(())
}

#[cfg(unix)]
fn write_wrapper_script_0700(config_dir: &Path, exe_path: &Path) -> Result<PathBuf, String> {
    ensure_non_symlink_dir(config_dir, true)?;
    let wrapper_path = config_dir.join(NMH_WRAPPER_SCRIPT);
    let content = build_unix_wrapper_script(exe_path)?;
    write_file_atomic_mode(
        &wrapper_path,
        content.as_bytes(),
        0o700,
        "native messaging wrapper",
    )?;
    Ok(wrapper_path)
}

#[cfg(unix)]
fn write_manifest_atomic(manifest_path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = manifest_path.parent().ok_or_else(|| {
        format!(
            "Native messaging manifest '{}' has no parent directory",
            manifest_path.display()
        )
    })?;
    ensure_non_symlink_dir(parent, false)?;
    write_file_atomic_mode(manifest_path, bytes, 0o600, "native messaging manifest")
}

#[cfg(not(unix))]
fn write_manifest_atomic(manifest_path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(manifest_path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite symlink native messaging manifest '{}'",
                manifest_path.display()
            ));
        }
    }
    fs::write(manifest_path, bytes).map_err(|err| {
        format!(
            "Failed to write native messaging manifest '{}': {}",
            manifest_path.display(),
            err
        )
    })
}

fn load_nmh_config(config_path: &Path) -> NativeMessagingConfigFile {
    let Ok(link_meta) = fs::symlink_metadata(config_path) else {
        return NativeMessagingConfigFile::default();
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        log::warn!(
            "Refusing to read native messaging config from non-regular file or symlink '{}'",
            config_path.display()
        );
        return NativeMessagingConfigFile::default();
    }
    let mut open_opts = fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let Ok(file) = open_opts.open(config_path) else {
        return NativeMessagingConfigFile::default();
    };
    let Ok(fd_meta) = file.metadata() else {
        return NativeMessagingConfigFile::default();
    };
    if !fd_meta.is_file() {
        return NativeMessagingConfigFile::default();
    }
    let mut bytes = Vec::new();
    if file
        .take(MAX_NMH_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return NativeMessagingConfigFile::default();
    }
    if bytes.len() as u64 > MAX_NMH_CONFIG_BYTES {
        log::warn!(
            "Refusing to load oversized native messaging config '{}' (> {} bytes)",
            config_path.display(),
            MAX_NMH_CONFIG_BYTES
        );
        return NativeMessagingConfigFile::default();
    }
    let Ok(mut parsed) = serde_json::from_slice::<NativeMessagingConfigFile>(&bytes) else {
        return NativeMessagingConfigFile::default();
    };
    parsed.extra_origins = parsed
        .extra_origins
        .into_iter()
        .filter_map(|o| validate_chrome_origin(&o).ok())
        .take(MAX_EXTRA_ORIGINS)
        .collect();
    parsed
}

pub(crate) fn register_manifests_for_home(
    home_dir: &Path,
    config_dir: &Path,
    exe_path: &Path,
    extra_origins: &[String],
) -> Result<Vec<PathBuf>, String> {
    let targets = candidate_linux_manifest_dirs(home_dir);
    let existing_targets: Vec<_> = targets
        .into_iter()
        .filter(|(_, parent_dir, _)| parent_dir.is_dir())
        .collect();

    if existing_targets.is_empty() {
        return Ok(Vec::new());
    }

    #[cfg(unix)]
    let host_path = write_wrapper_script_0700(config_dir, exe_path)?;
    #[cfg(not(unix))]
    let host_path = {
        let _ = config_dir;
        exe_path.to_path_buf()
    };

    let chromium_manifest = build_chromium_manifest(&host_path, extra_origins);
    let firefox_manifest = build_firefox_manifest(&host_path);

    let mut written = Vec::new();
    for (kind, _, hosts_dir) in existing_targets {
        fs::create_dir_all(&hosts_dir).map_err(|err| {
            format!(
                "Failed to create native messaging directory '{}': {}",
                hosts_dir.display(),
                err
            )
        })?;
        let manifest_path = hosts_dir.join(NMH_MANIFEST_FILENAME);
        let manifest_value = match kind {
            BrowserKind::Chromium => &chromium_manifest,
            BrowserKind::Firefox => &firefox_manifest,
        };
        let bytes = serde_json::to_vec_pretty(manifest_value)
            .map_err(|err| format!("Failed to serialize manifest: {}", err))?;
        write_manifest_atomic(&manifest_path, &bytes)?;
        written.push(manifest_path);
    }

    Ok(written)
}

pub(crate) fn register_native_messaging_manifests(
    app_handle: &tauri::AppHandle,
    extra_origins: Option<&[String]>,
) -> Result<Vec<PathBuf>, String> {
    if cfg!(test) {
        return Ok(Vec::new());
    }

    let config_dir = resolve_rust_config_dir(app_handle)?;
    let origins: Vec<String> = match extra_origins {
        Some(list) => list.to_vec(),
        None => load_nmh_config(&config_dir.join(NMH_CONFIG_FILE)).extra_origins,
    };

    let Some(home_dir) = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    else {
        return Ok(Vec::new());
    };

    let exe_path = resolve_executable_path()?;
    register_manifests_for_home(&home_dir, &config_dir, &exe_path, &origins)
}

#[tauri::command]
pub fn get_native_messaging_status(app: tauri::AppHandle) -> Result<NativeMessagingStatus, String> {
    let config_dir = resolve_rust_config_dir(&app)?;
    let cfg = load_nmh_config(&config_dir.join(NMH_CONFIG_FILE));

    let mut manifest_paths = Vec::new();
    if let Some(home_dir) = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    {
        for (_, _, hosts_dir) in candidate_linux_manifest_dirs(&home_dir) {
            let manifest_path = hosts_dir.join(NMH_MANIFEST_FILENAME);
            if manifest_path.is_file() {
                manifest_paths.push(manifest_path.to_string_lossy().to_string());
            }
        }
    }

    Ok(NativeMessagingStatus {
        registered: !manifest_paths.is_empty(),
        host_name: NATIVE_HOST_NAME.to_string(),
        manifest_paths,
        extra_origins: cfg.extra_origins,
    })
}

#[cfg(unix)]
fn spawn_pdm_detached(background: bool) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    let exe_path = resolve_executable_path()?;
    let mut cmd = Command::new(exe_path);
    if background {
        cmd.arg("--background");
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // Create a new session so closing the browser native messaging pipe cannot kill PDM.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }

    cmd.spawn()
        .map(|_| ())
        .map_err(|err| format!("Failed to spawn Purrfect Download Manager: {}", err))
}

#[cfg(not(unix))]
fn spawn_pdm_detached(background: bool) -> Result<(), String> {
    use std::process::{Command, Stdio};

    let exe_path = resolve_executable_path()?;
    let mut cmd = Command::new(exe_path);
    if background {
        cmd.arg("--background");
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    cmd.spawn()
        .map(|_| ())
        .map_err(|err| format!("Failed to spawn Purrfect Download Manager: {}", err))
}

#[cfg(unix)]
fn is_pdm_running() -> bool {
    matches!(
        crate::single_instance::send_ipc_line("PING"),
        Ok(Some(ref resp)) if resp == "PONG"
    )
}

#[cfg(not(unix))]
fn is_pdm_running() -> bool {
    false
}

#[cfg(unix)]
fn relay_ipc_or_launch(line: &str, background_launch: bool) -> Result<(), String> {
    // Only launch a new instance when the socket is absent/connection refused (Ok(None)).
    // Propagate Err(_) so a live-but-slow/errored instance never triggers a duplicate spawn.
    match crate::single_instance::send_ipc_line(line)? {
        Some(resp) if resp == "OK" => return Ok(()),
        Some(resp) => return Err(format!("PDM rejected IPC command: {}", resp)),
        None => {}
    }

    spawn_pdm_detached(background_launch)?;
    for _ in 0..DETACHED_POLL_ATTEMPTS {
        std::thread::sleep(std::time::Duration::from_millis(DETACHED_POLL_INTERVAL_MS));
        if let Ok(Some(resp)) = crate::single_instance::send_ipc_line("PING") {
            if resp == "PONG" {
                return match crate::single_instance::send_ipc_line(line)? {
                    Some(reply) if reply == "OK" => Ok(()),
                    Some(reply) => Err(format!("PDM rejected IPC command: {}", reply)),
                    None => Err("PDM single-instance socket closed unexpectedly".to_string()),
                };
            }
        }
    }

    Err("Timed out waiting for Purrfect Download Manager to start".to_string())
}

#[cfg(not(unix))]
fn relay_ipc_or_launch(_line: &str, _background_launch: bool) -> Result<(), String> {
    Err("Native messaging IPC relay is only supported on Unix platforms".to_string())
}

fn handle_nmh_message_with<P, R>(msg: &Value, ping_fn: P, relay_fn: R) -> Value
where
    P: Fn() -> bool,
    R: Fn(&str, bool) -> Result<(), String>,
{
    let Some(msg_type) = msg.get("type").and_then(Value::as_str).map(str::trim) else {
        return json!({ "ok": false, "error": "Missing message 'type'" });
    };

    match msg_type {
        "health" => {
            let running = ping_fn();
            json!({
                "ok": true,
                "app": "purrfect-download-manager",
                "protocol": 2,
                "running": running,
                "transport": "native",
            })
        }
        "show" => match relay_fn("SHOW", false) {
            Ok(()) => json!({ "ok": true }),
            Err(err) => json!({ "ok": false, "error": err }),
        },
        "download" => {
            let validated = match validate_download_payload_value(msg) {
                Ok(v) => v,
                Err(err) => return json!({ "ok": false, "error": err }),
            };
            let serialized = match serde_json::to_string(&validated) {
                Ok(s) => s,
                Err(err) => return json!({ "ok": false, "error": err.to_string() }),
            };
            let line = format!("EXT_DOWNLOAD {}", serialized);
            match relay_fn(&line, true) {
                Ok(()) => json!({ "ok": true }),
                Err(err) => json!({ "ok": false, "error": err }),
            }
        }
        "download_batch" => {
            let validated = match validate_batch_download_payload(msg) {
                Ok(v) => v,
                Err(err) => return json!({ "ok": false, "error": err }),
            };
            let count = validated
                .get("urls")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            let serialized = match serde_json::to_string(&validated) {
                Ok(s) => s,
                Err(err) => return json!({ "ok": false, "error": err.to_string() }),
            };
            let line = format!("EXT_DOWNLOAD_BATCH {}", serialized);
            match relay_fn(&line, true) {
                Ok(()) => json!({ "ok": true, "count": count }),
                Err(err) => json!({ "ok": false, "error": err }),
            }
        }
        "grab_media" => {
            let validated = match validate_grab_media_payload(msg) {
                Ok(v) => v,
                Err(err) => return json!({ "ok": false, "error": err }),
            };
            let serialized = match serde_json::to_string(&validated) {
                Ok(s) => s,
                Err(err) => return json!({ "ok": false, "error": err.to_string() }),
            };
            let line = format!("EXT_GRAB_MEDIA {}", serialized);
            match relay_fn(&line, true) {
                Ok(()) => json!({ "ok": true }),
                Err(err) => json!({ "ok": false, "error": err }),
            }
        }
        other => json!({
            "ok": false,
            "error": format!("Unsupported message type '{}'", other),
        }),
    }
}

pub fn run_native_messaging_host() -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();

    loop {
        match read_nmh_message(&mut reader) {
            Ok(None) => return 0,
            Ok(Some(msg)) => {
                let reply = handle_nmh_message_with(&msg, is_pdm_running, relay_ipc_or_launch);
                if let Err(err) = write_nmh_message(&mut writer, &reply) {
                    eprintln!("PDM native messaging write error: {}", err);
                    return 1;
                }
            }
            Err(err) => {
                eprintln!("PDM native messaging read error: {}", err);
                return 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn test_nmh_framing_roundtrip() {
        let msg = json!({
            "type": "download",
            "url": "https://example.com/archive.tar.gz",
            "filename": "archive.tar.gz"
        });
        let mut buf = Vec::new();
        write_nmh_message(&mut buf, &msg).expect("write frame");
        assert!(buf.len() > 4);
        let declared_len = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        assert_eq!(declared_len, buf.len() - 4);

        let mut cursor = Cursor::new(buf);
        let decoded = read_nmh_message(&mut cursor)
            .expect("read frame")
            .expect("some frame");
        assert_eq!(decoded, msg);

        // Clean EOF returns Ok(None)
        assert_eq!(read_nmh_message(&mut cursor).expect("eof"), None);
    }

    #[test]
    fn test_nmh_rejects_oversized_and_empty_frames() {
        let oversized = (MAX_NMH_MESSAGE_BYTES as u32 + 1).to_le_bytes();
        let mut cursor = Cursor::new(oversized.to_vec());
        assert!(read_nmh_message(&mut cursor).is_err());

        let zero = 0u32.to_le_bytes();
        let mut zero_cursor = Cursor::new(zero.to_vec());
        assert!(read_nmh_message(&mut zero_cursor).is_err());

        // Partial 1-3 byte headers before EOF must return a framing error (not clean EOF)
        for partial in [vec![1u8], vec![1u8, 2], vec![1u8, 2, 3]] {
            let mut partial_cursor = Cursor::new(partial);
            assert!(read_nmh_message(&mut partial_cursor).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_validate_appimage_path_and_symlink_manifest_rejection() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_nmh_sec_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        fs::set_permissions(&temp_dir, fs::Permissions::from_mode(0o700)).unwrap();

        let valid_bin = temp_dir.join("PDM.AppImage");
        fs::write(&valid_bin, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&valid_bin, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(validate_appimage_path(&valid_bin).is_some());
        assert!(validate_appimage_path(Path::new("relative.AppImage")).is_none());

        fs::set_permissions(&valid_bin, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(validate_appimage_path(&valid_bin).is_none());

        fs::set_permissions(&valid_bin, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(validate_appimage_path(&valid_bin).is_none());

        // Reject symlink manifest target
        let target = temp_dir.join("real.json");
        let link = temp_dir.join(NMH_MANIFEST_FILENAME);
        fs::write(&target, b"{}").unwrap();
        symlink(&target, &link).unwrap();
        assert!(write_manifest_atomic(&link, b"{\"name\":\"x\"}").is_err());

        // Reject symlink config dir
        let real_cfg = temp_dir.join("real_cfg");
        let link_cfg = temp_dir.join("link_cfg");
        fs::create_dir_all(&real_cfg).unwrap();
        symlink(&real_cfg, &link_cfg).unwrap();
        assert!(write_wrapper_script_0700(&link_cfg, &valid_bin).is_err());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_nmh_handlers_health_show_download_batch_grab_media() {
        let health = handle_nmh_message_with(
            &json!({ "type": "health" }),
            || true,
            |_, _| panic!("health should not relay"),
        );
        assert_eq!(health["ok"], true);
        assert_eq!(health["app"], "purrfect-download-manager");
        assert_eq!(health["protocol"], 2);
        assert_eq!(health["running"], true);
        assert_eq!(health["transport"], "native");

        let show_called = std::cell::RefCell::new(Vec::new());
        let show = handle_nmh_message_with(
            &json!({ "type": "show" }),
            || false,
            |line, bg| {
                show_called.borrow_mut().push((line.to_string(), bg));
                Ok(())
            },
        );
        assert_eq!(show["ok"], true);
        assert_eq!(*show_called.borrow(), vec![("SHOW".to_string(), false)]);

        let dl_called = std::cell::RefCell::new(Vec::new());
        let dl = handle_nmh_message_with(
            &json!({ "type": "download", "url": "https://example.com/a.zip" }),
            || true,
            |line, bg| {
                dl_called.borrow_mut().push((line.to_string(), bg));
                Ok(())
            },
        );
        assert_eq!(dl["ok"], true);
        assert!(dl_called.borrow()[0].0.starts_with("EXT_DOWNLOAD "));
        assert!(dl_called.borrow()[0].1);

        let batch_called = std::cell::RefCell::new(Vec::new());
        let batch = handle_nmh_message_with(
            &json!({
                "type": "download_batch",
                "urls": [
                    "https://example.com/1.zip",
                    { "url": "http://example.com/2.zip", "filename": "two.zip" }
                ]
            }),
            || true,
            |line, bg| {
                batch_called.borrow_mut().push((line.to_string(), bg));
                Ok(())
            },
        );
        assert_eq!(batch["ok"], true);
        assert_eq!(batch["count"], 2);
        assert!(batch_called.borrow()[0]
            .0
            .starts_with("EXT_DOWNLOAD_BATCH "));
        assert!(batch_called.borrow()[0].1);

        // Invalid batch sizes and schemes rejected without relay
        for bad in [
            json!({ "type": "download_batch", "urls": [] }),
            json!({ "type": "download_batch", "urls": ["ftp://example.com/a.zip"] }),
            json!({
                "type": "download_batch",
                "urls": (0..101).map(|i| format!("https://example.com/{}.zip", i)).collect::<Vec<_>>()
            }),
        ] {
            let res = handle_nmh_message_with(
                &bad,
                || true,
                |_, _| panic!("invalid batch must not relay"),
            );
            assert_eq!(res["ok"], false);
        }

        let grab = handle_nmh_message_with(
            &json!({ "type": "grab_media", "pageUrl": "https://example.com/watch" }),
            || true,
            |line, bg| {
                assert!(line.starts_with("EXT_GRAB_MEDIA "));
                assert!(bg);
                Ok(())
            },
        );
        assert_eq!(grab["ok"], true);

        let bad_grab = handle_nmh_message_with(
            &json!({ "type": "grab_media", "url": "file:///etc/passwd" }),
            || true,
            |_, _| panic!("invalid grab_media must not relay"),
        );
        assert_eq!(bad_grab["ok"], false);
    }

    #[test]
    fn test_validate_chrome_origins() {
        let valid = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
        assert_eq!(validate_chrome_origin(valid).unwrap(), valid);
        assert_eq!(
            validate_chrome_origin("CHROME-EXTENSION://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP/").unwrap(),
            valid
        );
        assert!(
            validate_chrome_origin("chrome-extension://abcdefghijklmnopabcdefghijklmnop").is_err()
        );
        assert!(validate_chrome_origin("chrome-extension://short/").is_err());
        assert!(
            validate_chrome_origin("chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/").is_err()
        );
        assert!(validate_chrome_origin("https://example.com/").is_err());
        assert!(
            validate_chrome_origin("moz-extension://12345678-1234-5678-9abc-def012345678/")
                .is_err()
        );

        let deduped =
            validate_chrome_origins(vec![valid.to_string(), "".to_string(), valid.to_string()])
                .unwrap();
        assert_eq!(deduped, vec![valid.to_string()]);
    }

    #[cfg(unix)]
    #[test]
    fn test_wrapper_script_shell_escaping() {
        let script =
            build_unix_wrapper_script(Path::new("/home/user/My Apps/it's $(pdm)/PDM")).unwrap();
        assert!(script.starts_with("#!/bin/sh\nexec "));
        assert!(script.contains("'/home/user/My Apps/it'\\''s $(pdm)/PDM'"));
        assert!(script.ends_with(" --native-messaging-host \"$@\"\n"));
        assert!(shell_single_quote("bad\0path").is_err());
    }

    #[test]
    fn test_firefox_and_chrome_manifest_generation() {
        let host = Path::new("/home/user/.config/pdm/pdm-native-host.sh");
        let origins = vec!["chrome-extension://abcdefghijklmnopabcdefghijklmnop/".to_string()];

        let chrome = build_chromium_manifest(host, &origins);
        assert_eq!(chrome["name"], NATIVE_HOST_NAME);
        assert_eq!(chrome["type"], "stdio");
        assert_eq!(chrome["path"], host.to_string_lossy().as_ref());
        assert_eq!(
            chrome["allowed_origins"],
            json!([
                DEFAULT_CHROME_ALLOWED_ORIGINS[0],
                "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
            ])
        );
        assert!(chrome.get("args").is_none());
        assert!(chrome.get("allowed_extensions").is_none());

        let firefox = build_firefox_manifest(host);
        assert_eq!(firefox["name"], NATIVE_HOST_NAME);
        assert_eq!(firefox["type"], "stdio");
        assert_eq!(firefox["path"], host.to_string_lossy().as_ref());
        assert_eq!(firefox["allowed_extensions"], json!([FIREFOX_EXTENSION_ID]));
        assert!(firefox.get("args").is_none());
        assert!(firefox.get("allowed_origins").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn test_register_manifests_only_writes_existing_browsers() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_nmh_reg_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        let home_dir = temp_dir.join("home");
        let config_dir = temp_dir.join("config");
        fs::create_dir_all(home_dir.join(".config/google-chrome")).unwrap();
        fs::create_dir_all(home_dir.join(".mozilla")).unwrap();

        let origins = vec!["chrome-extension://abcdefghijklmnopabcdefghijklmnop/".to_string()];
        let written = register_manifests_for_home(
            &home_dir,
            &config_dir,
            Path::new("/opt/pdm/Purrfect Download Manager"),
            &origins,
        )
        .unwrap();

        assert_eq!(written.len(), 2);
        let chrome_manifest = home_dir
            .join(".config/google-chrome/NativeMessagingHosts")
            .join(NMH_MANIFEST_FILENAME);
        let firefox_manifest = home_dir
            .join(".mozilla/native-messaging-hosts")
            .join(NMH_MANIFEST_FILENAME);
        let vivaldi_manifest = home_dir
            .join(".config/vivaldi/NativeMessagingHosts")
            .join(NMH_MANIFEST_FILENAME);
        assert!(chrome_manifest.is_file());
        assert!(firefox_manifest.is_file());
        assert!(!vivaldi_manifest.exists());

        let wrapper = config_dir.join(NMH_WRAPPER_SCRIPT);
        assert!(wrapper.is_file());
        let mode = fs::metadata(&wrapper).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);

        let chrome_json: Value =
            serde_json::from_str(&fs::read_to_string(&chrome_manifest).unwrap()).unwrap();
        assert_eq!(
            chrome_json["allowed_origins"],
            json!([
                DEFAULT_CHROME_ALLOWED_ORIGINS[0],
                "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
            ])
        );
        assert!(chrome_json.get("args").is_none());

        let firefox_json: Value =
            serde_json::from_str(&fs::read_to_string(&firefox_manifest).unwrap()).unwrap();
        assert_eq!(
            firefox_json["allowed_extensions"],
            json!([FIREFOX_EXTENSION_ID])
        );
        assert!(firefox_json.get("args").is_none());

        let _ = fs::remove_dir_all(temp_dir);
    }
}
