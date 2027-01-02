use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    window::{ProgressBarState, ProgressBarStatus},
    Emitter, Manager,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_shell::ShellExt;
use tauri_plugin_store::StoreExt;

use crate::fs_ops::{is_forbidden_download_root, is_sensitive_home_dotdir};
use crate::single_instance::{
    PendingExtensionEventsState, SingleInstanceCommand, SingleInstanceIpcMessage,
    StartupActionState,
};

pub(crate) struct TrayLifecycleState {
    pub(crate) close_to_tray: AtomicBool,
    pub(crate) free_memory_in_tray: AtomicBool,
    pub(crate) frontend_busy: AtomicBool,
    pub(crate) is_exiting: AtomicBool,
    pub(crate) keeping_alive_in_tray: AtomicBool,
}

impl Default for TrayLifecycleState {
    fn default() -> Self {
        Self {
            close_to_tray: AtomicBool::new(true),
            free_memory_in_tray: AtomicBool::new(false),
            frontend_busy: AtomicBool::new(false),
            is_exiting: AtomicBool::new(false),
            keeping_alive_in_tray: AtomicBool::new(false),
        }
    }
}

impl TrayLifecycleState {
    pub(crate) fn request_exit(&self) {
        self.is_exiting.store(true, Ordering::Release);
        self.keeping_alive_in_tray.store(false, Ordering::Release);
    }

    pub(crate) fn mark_unloading_for_tray(&self) {
        self.keeping_alive_in_tray.store(true, Ordering::Release);
    }

    pub(crate) fn mark_main_window_active(&self) {
        self.keeping_alive_in_tray.store(false, Ordering::Release);
    }
}

pub(crate) fn should_destroy_webview_in_tray(
    close_to_tray: bool,
    free_memory_in_tray: bool,
    frontend_busy: bool,
    is_exiting: bool,
) -> bool {
    close_to_tray && free_memory_in_tray && !frontend_busy && !is_exiting
}

pub(crate) fn should_prevent_exit_for_tray(is_exiting: bool, keeping_alive_in_tray: bool) -> bool {
    !is_exiting && keeping_alive_in_tray
}

pub(crate) fn request_app_exit(app: &tauri::AppHandle) {
    if let Some(tray_state) = app.try_state::<Arc<TrayLifecycleState>>() {
        tray_state.request_exit();
    }
    app.exit(0);
}

#[tauri::command]
pub fn set_free_memory_in_tray(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    if let Some(tray_state) = app.try_state::<Arc<TrayLifecycleState>>() {
        tray_state
            .free_memory_in_tray
            .store(enabled, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub fn set_tray_unload_busy(app: tauri::AppHandle, busy: bool) -> Result<(), String> {
    if let Some(tray_state) = app.try_state::<Arc<TrayLifecycleState>>() {
        tray_state.frontend_busy.store(busy, Ordering::Release);
    }
    Ok(())
}

pub(crate) fn ensure_main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window("main") {
        if let Some(tray_state) = app.try_state::<Arc<TrayLifecycleState>>() {
            tray_state.mark_main_window_active();
        }
        return Some(window);
    }

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .or_else(|| app.config().app.windows.first())?
        .clone();

    match tauri::WebviewWindowBuilder::from_config(app, &config).and_then(|builder| builder.build())
    {
        Ok(window) => {
            if let Some(tray_state) = app.try_state::<Arc<TrayLifecycleState>>() {
                tray_state.mark_main_window_active();
            }
            Some(window)
        }
        Err(err) => {
            log::error!("Failed to recreate main window: {}", err);
            None
        }
    }
}

#[tauri::command]
pub fn set_taskbar_progress(
    window: tauri::WebviewWindow,
    progress: Option<u64>,
    status: Option<String>,
) -> Result<(), String> {
    let progress_status = match status.as_deref() {
        Some("error") => Some(ProgressBarStatus::Error),
        Some("indeterminate") => Some(ProgressBarStatus::Indeterminate),
        Some("paused") => Some(ProgressBarStatus::Paused),
        Some("none") => Some(ProgressBarStatus::None),
        _ => Some(ProgressBarStatus::Normal),
    };

    let state = ProgressBarState {
        progress,
        status: progress_status,
    };

    window.set_progress_bar(state).map_err(|e| e.to_string())
}

struct TrayStatusItem(MenuItem<tauri::Wry>);
struct TrayStartOnBootItem(CheckMenuItem<tauri::Wry>);

#[tauri::command]
pub fn sync_tray_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    if let Some(item) = app.try_state::<TrayStartOnBootItem>() {
        let _ = item.0.set_checked(enabled);
    }
    Ok(())
}

#[tauri::command]
pub fn update_tray_tooltip(app: tauri::AppHandle, tooltip: String) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip.clone()));
    }
    if let Some(item) = app.menu().and_then(|m| m.get("status")) {
        let _ = item.as_menuitem().map(|mi| mi.set_text(tooltip.clone()));
    }
    if let Some(status_item) = app.try_state::<TrayStatusItem>() {
        let _ = status_item.0.set_text(tooltip);
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn activate_linux_window(app_handle: &tauri::AppHandle) {
    if let Some(window) = ensure_main_window(app_handle) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_always_on_top(false);
        // Tao/WebKitGTK Wayland surface hitbox refresh
        let _ = window.set_resizable(false);
        let _ = window.set_resizable(true);
        let _ = window.set_focus();
    }

    let is_kde = std::env::var("XDG_CURRENT_DESKTOP")
        .map(|d| d.to_uppercase().contains("KDE"))
        .unwrap_or(false);

    if is_kde {
        std::thread::spawn(|| {
            let script_content = r#"
for (var i = 0; i < workspace.windowList().length; i++) {
    var w = workspace.windowList()[i];
    if (w.resourceClass === 'PurrfectDownloadManager' || w.resourceClass === 'purrfect-download-manager' || (w.caption && w.caption.indexOf('Purrfect Download Manager') !== -1)) {
        w.minimized = false;
        workspace.activeWindow = w;
        break;
    }
}
"#;
            static RAISE_SCRIPT_COUNTER: std::sync::atomic::AtomicU64 =
                std::sync::atomic::AtomicU64::new(0);
            let runtime_dir = std::env::var("XDG_RUNTIME_DIR")
                .ok() // agyis: no-mutant
                .map(std::path::PathBuf::from) // agyis: no-mutant
                .filter(|p| p.is_dir()) // agyis: no-mutant
                .unwrap_or_else(std::env::temp_dir); // agyis: no-mutant
            let seq = RAISE_SCRIPT_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let temp_path =
                runtime_dir.join(format!("pdm_raise_{}_{}.js", std::process::id(), seq));

            // Use atomic create_new with 0o600 mode to eliminate symlink races and restrict access
            use std::os::unix::fs::OpenOptionsExt;
            let write_result = fs::OpenOptions::new()
                .write(true) // agyis: no-mutant
                .create_new(true) // agyis: no-mutant
                .mode(0o600) // agyis: no-mutant
                .open(&temp_path) // agyis: no-mutant
                .and_then(|mut f| {
                    use std::io::Write;
                    f.write_all(script_content.as_bytes()) // agyis: no-mutant
                });

            if write_result.is_ok() {
                let temp_path_str = temp_path.to_string_lossy().to_string();
                let load_output = std::process::Command::new("qdbus6")
                    .args([
                        "org.kde.KWin",
                        "/Scripting",
                        "org.kde.kwin.Scripting.loadScript",
                        &temp_path_str,
                    ])
                    .output();

                if let Ok(output) = load_output {
                    let script_id = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    let valid_script_id =
                        !script_id.is_empty() && script_id.bytes().all(|b| b.is_ascii_digit());
                    if valid_script_id {
                        let _ = std::process::Command::new("qdbus6")
                            .args([
                                "org.kde.KWin",
                                &format!("/Scripting/Script{}", script_id),
                                "org.kde.kwin.Script.run",
                            ])
                            .status();
                    }
                    let _ = std::process::Command::new("qdbus6")
                        .args(["org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.start"])
                        .status();

                    std::thread::sleep(std::time::Duration::from_millis(200));

                    if valid_script_id {
                        let _ = std::process::Command::new("qdbus6")
                            .args([
                                "org.kde.KWin",
                                "/Scripting",
                                "org.kde.kwin.Scripting.unloadScript",
                                &script_id,
                            ])
                            .status();
                    }
                    let _ = std::process::Command::new("qdbus6")
                        .args([
                            "org.kde.KWin",
                            "/Scripting",
                            "org.kde.kwin.Scripting.unloadScript",
                            &temp_path_str,
                        ])
                        .status();
                }
                let _ = fs::remove_file(temp_path);
            }
        });
    }
}

pub(crate) fn activate_app_window(app_handle: &tauri::AppHandle) {
    show_or_activate_main_window(app_handle);
}

fn is_safe_downloads_folder_candidate(
    dir: &std::path::Path,
    home_dir: Option<&std::path::Path>,
) -> bool {
    if dir.as_os_str().is_empty() || !dir.is_absolute() {
        return false;
    }
    if dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    if let Ok(canon) = dir.canonicalize() {
        return !is_forbidden_download_root(&canon, home_dir);
    }
    let Some(existing_ancestor) = dir.ancestors().skip(1).find(|anc| anc.exists()) else {
        return false;
    };
    let Ok(canon_ancestor) = existing_ancestor.canonicalize() else {
        return false;
    };
    if is_forbidden_download_root(&canon_ancestor, home_dir) {
        return false;
    }
    // Also reject sensitive dotdirs even before they exist on disk
    if let Ok(rel) = dir.strip_prefix(existing_ancestor) {
        let joined = canon_ancestor.join(rel);
        if is_sensitive_home_dotdir(&joined, home_dir) {
            return false;
        }
    }
    true
}

pub(crate) fn resolve_safe_downloads_folder(
    configured_dir: Option<std::path::PathBuf>,
    system_download_dir: Option<std::path::PathBuf>,
    home_dir: Option<&std::path::Path>,
) -> Option<std::path::PathBuf> {
    if let Some(conf) = configured_dir {
        if is_safe_downloads_folder_candidate(&conf, home_dir) {
            let _ = fs::create_dir_all(&conf);
            if let Ok(canon) = conf.canonicalize() {
                if canon.is_dir() && !is_forbidden_download_root(&canon, home_dir) {
                    return Some(canon);
                }
            }
        }
    }
    if let Some(sys) = system_download_dir {
        if is_safe_downloads_folder_candidate(&sys, home_dir) {
            let _ = fs::create_dir_all(&sys);
            if let Ok(canon) = sys.canonicalize() {
                if canon.is_dir() && !is_forbidden_download_root(&canon, home_dir) {
                    return Some(canon);
                }
            }
        }
    }
    None
}

pub(crate) fn open_downloads_folder(app: &tauri::AppHandle) {
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|h| h.canonicalize().ok());
    let configured_dir = app
        .store("settings.json")
        .ok()
        .and_then(|store| store.get("defaultDownloadDir"))
        .and_then(|v| {
            v.as_str()
                .filter(|s| !s.trim().is_empty())
                .map(std::path::PathBuf::from)
        });
    let sys_dir = app.path().download_dir().ok();

    if let Some(dir) = resolve_safe_downloads_folder(configured_dir, sys_dir, home_dir.as_deref()) {
        #[allow(deprecated)]
        let _ = app.shell().open(dir.to_string_lossy().to_string(), None);
    }
}

#[cfg(unix)]
pub(crate) fn handle_single_instance_command(app: &tauri::AppHandle, cmd: SingleInstanceCommand) {
    match cmd {
        SingleInstanceCommand::Show => {
            let app_clone = app.clone();
            let _ = app.run_on_main_thread(move || {
                show_or_activate_main_window(&app_clone);
            });
        }
        SingleInstanceCommand::New => {
            let mut should_emit = true;
            if let Some(state) = app.try_state::<StartupActionState>() {
                if let Ok(mut guard) = state.inner.lock() {
                    if !guard.frontend_ready {
                        guard.pending = Some(SingleInstanceCommand::New);
                        should_emit = false;
                    }
                }
            }
            if should_emit {
                let _ = app.emit("tray-new-download", ());
            }
            let app_clone = app.clone();
            let _ = app.run_on_main_thread(move || {
                show_or_activate_main_window(&app_clone);
            });
        }
        SingleInstanceCommand::OpenFolder => {
            open_downloads_folder(app);
        }
        SingleInstanceCommand::Background => {}
    }
}

#[cfg(unix)]
fn emit_or_queue_extension_event(app: &tauri::AppHandle, event: &str, payload: serde_json::Value) {
    if let Some(state) = app.try_state::<std::sync::Arc<PendingExtensionEventsState>>() {
        if !state.enqueue_if_not_ready(event, payload.clone()) {
            let app_clone = app.clone();
            let _ = app.run_on_main_thread(move || {
                show_or_activate_main_window(&app_clone);
            });
            return;
        }
    }
    let _ = app.emit(event, payload);
}

#[cfg(unix)]
pub(crate) fn handle_single_instance_message(
    app: &tauri::AppHandle,
    msg: SingleInstanceIpcMessage,
) {
    match msg {
        SingleInstanceIpcMessage::Command(cmd) => handle_single_instance_command(app, cmd),
        SingleInstanceIpcMessage::ExtDownload(payload) => {
            emit_or_queue_extension_event(app, "browser-download", payload);
        }
        SingleInstanceIpcMessage::ExtDownloadBatch(payload) => {
            emit_or_queue_extension_event(app, "browser-download-batch", payload);
        }
        SingleInstanceIpcMessage::ExtGrabMedia(payload) => {
            emit_or_queue_extension_event(app, "browser-grab-media", payload);
        }
    }
}

pub(crate) fn validate_progress_gid(gid: &str) -> Result<String, String> {
    if gid.is_empty() || gid.len() > 64 || !gid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid download GID: expected 1 to 64 hexadecimal characters".to_string());
    }
    Ok(gid.to_ascii_lowercase())
}

const MAX_PROGRESS_WINDOWS: usize = 4;

#[tauri::command]
pub fn open_progress_window(app: tauri::AppHandle, gid: String) -> Result<(), String> {
    let gid_lower = validate_progress_gid(&gid)?;
    let label = format!("progress-{}", gid_lower);

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let existing_count = app
        .webview_windows()
        .keys()
        .filter(|k| k.starts_with("progress-"))
        .count();
    if existing_count >= MAX_PROGRESS_WINDOWS {
        return Err(format!(
            "Maximum number of progress windows ({}) already open",
            MAX_PROGRESS_WINDOWS
        ));
    }
    let step = (existing_count % 8) as f64;
    let pos_x = 120.0 + step * 28.0;
    let pos_y = 120.0 + step * 28.0;

    let url = tauri::WebviewUrl::App(format!("progress?gid={}", gid_lower).into());
    tauri::WebviewWindowBuilder::new(&app, &label, url)
        .title("Download Progress")
        .inner_size(560.0, 320.0)
        .min_inner_size(460.0, 220.0)
        .position(pos_x, pos_y)
        .resizable(true)
        .decorations(false)
        .build()
        .map_err(|e| format!("Failed to open progress window: {}", e))?;

    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PostQueueAction {
    Quit,
    Sleep,
    Shutdown,
}

pub(crate) fn build_post_queue_command(
    action: PostQueueAction,
) -> Option<(&'static str, &'static [&'static str])> {
    match action {
        PostQueueAction::Quit => None,
        PostQueueAction::Sleep => {
            #[cfg(target_os = "linux")]
            {
                Some(("systemctl", &["suspend"]))
            }
            #[cfg(target_os = "macos")]
            {
                Some(("pmset", &["sleepnow"]))
            }
            #[cfg(target_os = "windows")]
            {
                Some(("rundll32.exe", &["powrprof.dll,SetSuspendState", "0,1,0"]))
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
            {
                None
            }
        }
        PostQueueAction::Shutdown => {
            #[cfg(target_os = "linux")]
            {
                Some(("systemctl", &["poweroff"]))
            }
            #[cfg(target_os = "macos")]
            {
                Some((
                    "osascript",
                    &["-e", "tell app \"System Events\" to shut down"],
                ))
            }
            #[cfg(target_os = "windows")]
            {
                Some(("shutdown", &["/s", "/t", "0"]))
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
            {
                None
            }
        }
    }
}

fn sanitize_command_output(raw: &[u8], max_chars: usize) -> String {
    let collapsed = String::from_utf8_lossy(raw)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.chars().count() <= max_chars {
        return collapsed;
    }
    let truncated: String = collapsed.chars().take(max_chars).collect();
    format!("{}...", truncated)
}

#[tauri::command]
pub async fn execute_post_queue_action(
    app: tauri::AppHandle,
    action: PostQueueAction,
) -> Result<(), String> {
    if action == PostQueueAction::Quit {
        request_app_exit(&app);
        return Ok(());
    }

    let (program, args) = build_post_queue_command(action)
        .ok_or_else(|| "Unsupported platform for this post-queue action".to_string())?;
    let action_name = match action {
        PostQueueAction::Quit => "quit",
        PostQueueAction::Sleep => "sleep",
        PostQueueAction::Shutdown => "shutdown",
    };

    tauri::async_runtime::spawn_blocking(move || {
        let run_command = |bin: &str| {
            let mut cmd = std::process::Command::new(bin);
            cmd.args(args);
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            cmd.output()
        };

        let output = match run_command(program) {
            Ok(out) => out,
            Err(err) if cfg!(target_os = "linux") && err.kind() == std::io::ErrorKind::NotFound => {
                run_command("/usr/bin/systemctl").map_err(|fallback_err| {
                    format!("Failed to invoke systemctl: {}", fallback_err)
                })?
            }
            Err(err) => return Err(format!("Failed to invoke {}: {}", program, err)),
        };

        if output.status.success() {
            Ok(())
        } else {
            const MAX_ERR_CHARS: usize = 256;
            let stderr = sanitize_command_output(&output.stderr, MAX_ERR_CHARS);
            let stdout = sanitize_command_output(&output.stdout, MAX_ERR_CHARS);
            let detail = if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                format!("exit status {}", output.status)
            };
            Err(format!(
                "Failed to run {} action ({}): {}",
                action_name, program, detail
            ))
        }
    })
    .await
    .map_err(|err| format!("Post-queue action task failed: {}", err))?
}

const RAISE_WINDOW_DEBOUNCE: std::time::Duration = std::time::Duration::from_millis(1500);
static LAST_RAISE_WINDOW: std::sync::Mutex<Option<std::time::Instant>> =
    std::sync::Mutex::new(None);

fn should_allow_raise_window(now: std::time::Instant) -> bool {
    let Ok(mut guard) = LAST_RAISE_WINDOW.lock() else {
        return true;
    };
    if let Some(prev) = *guard {
        if now.saturating_duration_since(prev) < RAISE_WINDOW_DEBOUNCE {
            return false;
        }
    }
    *guard = Some(now);
    true
}

#[tauri::command]
pub fn raise_window(app_handle: tauri::AppHandle) {
    if !should_allow_raise_window(std::time::Instant::now()) {
        return;
    }
    activate_app_window(&app_handle);
}

#[cfg(target_os = "linux")]
fn system_xdg_data_dirs() -> Vec<std::path::PathBuf> {
    let raw = std::env::var("XDG_DATA_DIRS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".to_string());
    raw.split(':')
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .collect()
}

#[cfg(target_os = "linux")]
fn paths_refer_to_same_dir(a: &std::path::Path, b: &std::path::Path) -> bool {
    if a == b {
        return true;
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

#[cfg(target_os = "linux")]
fn has_system_desktop_entry(
    data_dirs: &[std::path::PathBuf],
    user_data_dir: &std::path::Path,
) -> bool {
    let candidate_names = [
        "purrfect-download-manager.desktop",
        "Purrfect Download Manager.desktop",
        "PurrfectDownloadManager.desktop",
        "com.purrfectsoftwareltd.pdm.desktop",
    ];
    data_dirs
        .iter()
        .filter(|dir| !paths_refer_to_same_dir(dir, user_data_dir))
        .any(|dir| {
            let apps_dir = dir.join("applications");
            candidate_names
                .iter()
                .any(|name| apps_dir.join(name).is_file())
        })
}

#[cfg(target_os = "linux")]
fn is_pdm_generated_desktop_file(content: &str) -> bool {
    content.contains("Name=Purrfect Download Manager")
        && content.contains("Comment=Fast and aesthetic download manager")
        && (content.contains("StartupWMClass=PurrfectDownloadManager")
            || content.contains("Icon=PurrfectDownloadManager"))
}

#[cfg(target_os = "linux")]
pub(crate) fn format_desktop_exec_arg(path: &std::path::Path) -> Result<String, String> {
    let s = path.to_string_lossy();
    if s.chars().any(|c| c == '\n' || c == '\r' || c == '\0') {
        return Err("Executable path contains disallowed newline or NUL character".to_string());
    }
    let escaped_percent = s.replace('%', "%%");
    let needs_quoting = escaped_percent.chars().any(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\''
                    | '\\'
                    | '$'
                    | '`'
                    | '>'
                    | '<'
                    | '~'
                    | '|'
                    | '&'
                    | ';'
                    | '*'
                    | '?'
                    | '#'
                    | '('
                    | ')'
            )
    });
    if !needs_quoting {
        return Ok(escaped_percent);
    }
    let mut escaped = String::with_capacity(escaped_percent.len() + 2);
    escaped.push('"');
    for ch in escaped_percent.chars() {
        match ch {
            '"' | '$' | '`' | '\\' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped.push('"');
    Ok(escaped)
}

#[cfg(target_os = "linux")]
fn build_user_desktop_entry(exec_path: &std::path::Path, no_display: bool) -> Option<String> {
    let exec_str = format_desktop_exec_arg(exec_path).ok()?;
    let wm_class = exec_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty() && !s.chars().any(|c| c == '\n' || c == '\r' || c == '\0'))
        .unwrap_or("PurrfectDownloadManager");
    let no_display_line = if no_display { "NoDisplay=true\n" } else { "" };
    Some(format!(
        "[Desktop Entry]\n\
Name=Purrfect Download Manager\n\
Comment=Fast and aesthetic download manager\n\
Exec={exec_str}\n\
Icon=PurrfectDownloadManager\n\
Type=Application\n\
StartupWMClass={wm_class}\n\
Terminal=false\n\
{no_display_line}Categories=Network;FileTransfer;\n"
    ))
}

#[cfg(target_os = "linux")]
fn remove_stale_pdm_desktop_file(path: &std::path::Path) -> bool {
    if let Ok(content) = fs::read_to_string(path) {
        if is_pdm_generated_desktop_file(&content) {
            return fs::remove_file(path).is_ok();
        }
    }
    false
}

#[cfg(target_os = "linux")]
fn sync_linux_user_desktop_entry(
    user_data_dir: &std::path::Path,
    system_data_dirs: &[std::path::PathBuf],
    exec_path: Option<&std::path::Path>,
    is_debug_build: bool,
) -> bool {
    let apps_dir = user_data_dir.join("applications");
    let primary_desktop = apps_dir.join("PurrfectDownloadManager.desktop");
    let legacy_alias_desktop = apps_dir.join("com.purrfectsoftwareltd.pdm.desktop");

    let mut changed = false;

    if has_system_desktop_entry(system_data_dirs, user_data_dir) {
        // System package already installs a .desktop entry and hicolor icons;
        // remove any legacy user-space .desktop entries generated by older builds
        // so the application launcher does not display duplicate or broken entries.
        if remove_stale_pdm_desktop_file(&primary_desktop) {
            changed = true;
        }
        if remove_stale_pdm_desktop_file(&legacy_alias_desktop) {
            changed = true;
        }
        return changed;
    }

    // Running uninstalled (e.g. `pnpm dev:app` or standalone binary):
    // remove the duplicate com.purrfectsoftwareltd.pdm.desktop if present.
    if remove_stale_pdm_desktop_file(&legacy_alias_desktop) {
        changed = true;
    }

    let _ = fs::create_dir_all(&apps_dir);

    let icon_variants: [(&str, &[u8]); 3] = [
        (
            "icons/hicolor/128x128/apps",
            include_bytes!("../icons/128x128.png"),
        ),
        (
            "icons/hicolor/256x256/apps",
            include_bytes!("../icons/128x128@2x.png"),
        ),
        (
            "icons/hicolor/512x512/apps",
            include_bytes!("../icons/icon.png"),
        ),
    ];

    for (rel_path, bytes) in icon_variants {
        let target_dir = user_data_dir.join(rel_path);
        let _ = fs::create_dir_all(&target_dir);
        let _ = fs::write(target_dir.join("PurrfectDownloadManager.png"), bytes);
        let _ = fs::write(target_dir.join("com.purrfectsoftwareltd.pdm.png"), bytes);
    }

    if let Some(exe) = exec_path {
        let is_ephemeral_path = exe.starts_with("/tmp") || exe.starts_with("/var/tmp");
        let no_display = is_debug_build || is_ephemeral_path;
        if let Some(desktop_content) = build_user_desktop_entry(exe, no_display) {
            let needs_write = fs::read_to_string(&primary_desktop)
                .map(|existing| existing != desktop_content)
                .unwrap_or(true);
            if needs_write && fs::write(&primary_desktop, desktop_content).is_ok() {
                changed = true;
            }
        }
    } else if remove_stale_pdm_desktop_file(&primary_desktop) {
        changed = true;
    }

    changed
}

#[cfg(target_os = "linux")]
pub(crate) fn ensure_linux_desktop_window_rules(enable_kwin_focus_rule: bool) {
    let is_kde = std::env::var("XDG_CURRENT_DESKTOP")
        .map(|d| d.to_uppercase().contains("KDE"))
        .unwrap_or(false);

    std::thread::spawn(move || {
        let data_dir =
            if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
                std::path::PathBuf::from(xdg)
            } else if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
                std::path::PathBuf::from(home).join(".local/share")
            } else {
                return;
            };

        let system_dirs = system_xdg_data_dirs();
        let exec_path = std::env::var_os("APPIMAGE")
            .filter(|v| !v.is_empty())
            .and_then(|v| {
                let candidate = std::path::PathBuf::from(v);
                crate::native_messaging::validate_appimage_path(&candidate)
            })
            .or_else(|| std::env::current_exe().ok());

        let desktop_changed = sync_linux_user_desktop_entry(
            &data_dir,
            &system_dirs,
            exec_path.as_deref(),
            cfg!(debug_assertions),
        );

        if desktop_changed {
            let apps_dir = data_dir.join("applications");
            let _ = std::process::Command::new("kbuildsycoca6").status();
            let _ = std::process::Command::new("update-desktop-database")
                .arg(&apps_dir)
                .status();
        }

        // Only write global KWin rules when explicitly opted in by the user.
        if is_kde && enable_kwin_focus_rule {
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "Description",
                    "Purrfect Download Manager Focus Rule",
                ])
                .status();
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "wmclass",
                    "PurrfectDownloadManager|purrfect-download-manager",
                ])
                .status();
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "wmclassmatch",
                    "3",
                ])
                .status();
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "focusstealing",
                    "0",
                ])
                .status();
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "focusstealingrule",
                    "2",
                ])
                .status();
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "above",
                    "--delete",
                ])
                .status();
            let _ = std::process::Command::new("kwriteconfig6")
                .args([
                    "--file",
                    "kwinrulesrc",
                    "--group",
                    "pdm-focus",
                    "--key",
                    "aboverule",
                    "--delete",
                ])
                .status();

            let _ = std::process::Command::new("qdbus6")
                .args(["org.kde.KWin", "/KWin", "org.kde.KWin.reconfigure"])
                .status();
        }
    });
}

pub(crate) fn show_or_activate_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "linux")]
    activate_linux_window(app);

    #[cfg(not(target_os = "linux"))]
    if let Some(window) = ensure_main_window(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_always_on_top(false);
        let _ = window.set_focus();
    }
}

pub(crate) fn setup_tray(app: &mut tauri::App) -> tauri::Result<tauri::tray::TrayIcon<tauri::Wry>> {
    let status_i = MenuItem::with_id(
        app,
        "status",
        "Purrfect Download Manager — Ready",
        false,
        None::<&str>,
    )?;
    app.manage(TrayStatusItem(status_i.clone()));
    let show_i = MenuItem::with_id(app, "show", "Open Dashboard", true, None::<&str>)?;
    let new_download_i =
        MenuItem::with_id(app, "new-download", "New Download", true, None::<&str>)?;
    let pause_all_i = MenuItem::with_id(app, "pause-all", "Pause All", true, None::<&str>)?;
    let resume_all_i = MenuItem::with_id(app, "resume-all", "Resume All", true, None::<&str>)?;
    let open_downloads_i = MenuItem::with_id(
        app,
        "open-downloads",
        "Open Downloads Folder",
        true,
        None::<&str>,
    )?;

    let autostart_manager = app.autolaunch();
    let is_autostart = autostart_manager.is_enabled().unwrap_or(false);
    let start_on_boot_i = CheckMenuItem::with_id(
        app,
        "start-on-boot",
        "Launch at Startup",
        true,
        is_autostart,
        None::<&str>,
    )?;
    app.manage(TrayStartOnBootItem(start_on_boot_i.clone()));

    let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;

    let menu = Menu::with_items(
        app,
        &[
            &status_i,
            &separator,
            &show_i,
            &separator,
            &new_download_i,
            &separator,
            &pause_all_i,
            &resume_all_i,
            &separator,
            &open_downloads_i,
            &start_on_boot_i,
            &separator,
            &quit_i,
        ],
    )?;

    let mut tray_builder = TrayIconBuilder::with_id("main");
    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    } else {
        log::warn!("Default window icon unavailable; building tray icon without explicit icon");
    }

    tray_builder
        .menu(&menu)
        .on_menu_event({
            let start_on_boot_i = start_on_boot_i.clone();
            move |app, event| match event.id.as_ref() {
                "quit" => request_app_exit(app),
                "show" => show_or_activate_main_window(app),
                "new-download" => {
                    let mut should_emit = true;
                    if let Some(state) = app.try_state::<StartupActionState>() {
                        if let Ok(mut guard) = state.inner.lock() {
                            if !guard.frontend_ready {
                                guard.pending = Some(SingleInstanceCommand::New);
                                should_emit = false;
                            }
                        }
                    }
                    if should_emit {
                        let _ = app.emit("tray-new-download", ());
                    }
                    show_or_activate_main_window(app);
                }
                "pause-all" => {
                    if app.get_webview_window("main").is_none() {
                        if let Some(cfg) = app.try_state::<crate::aria2::Aria2Config>() {
                            crate::aria2::send_global_control_rpc(
                                cfg.port,
                                cfg.secret.clone(),
                                "aria2.pauseAll",
                            );
                        }
                    } else {
                        let _ = app.emit("tray-pause-all", ());
                    }
                }
                "resume-all" => {
                    if app.get_webview_window("main").is_none() {
                        if let Some(cfg) = app.try_state::<crate::aria2::Aria2Config>() {
                            crate::aria2::send_global_control_rpc(
                                cfg.port,
                                cfg.secret.clone(),
                                "aria2.unpauseAll",
                            );
                        }
                    } else {
                        let _ = app.emit("tray-resume-all", ());
                    }
                }
                "open-downloads" => open_downloads_folder(app),
                "start-on-boot" => {
                    let autostart_manager = app.autolaunch();
                    let current = autostart_manager.is_enabled().unwrap_or(false);
                    let new_state = !current;
                    let success = if current {
                        autostart_manager.disable().is_ok()
                    } else {
                        autostart_manager.enable().is_ok()
                    };
                    if success {
                        let _ = start_on_boot_i.set_checked(new_state);
                        let _ = app.emit("tray-autostart-changed", new_state);
                    }
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    if window.is_visible().unwrap_or(false) {
                        let _ = window.hide();
                    } else {
                        show_or_activate_main_window(tray.app_handle());
                    }
                } else {
                    show_or_activate_main_window(tray.app_handle());
                }
            }
        })
        .build(app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn test_resolve_downloads_folder_custom_preferred() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_custom_dl_{}", std::process::id()));
        let custom = temp_dir.join("custom_downloads");
        let sys = temp_dir.join("sys_downloads");
        fs::create_dir_all(&sys).unwrap();

        let resolved = resolve_safe_downloads_folder(Some(custom.clone()), Some(sys.clone()), None);
        assert_eq!(resolved, Some(custom.canonicalize().unwrap()));
        assert!(custom.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_resolve_downloads_folder_fallback_to_system() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_fallback_dl_{}", std::process::id()));
        let sys = temp_dir.join("sys_downloads");
        fs::create_dir_all(&sys).unwrap();

        let resolved = resolve_safe_downloads_folder(None, Some(sys.clone()), None);
        assert_eq!(resolved, Some(sys.canonicalize().unwrap()));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_resolve_downloads_folder_creates_nonexistent_system_dir() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_sys_create_{}", std::process::id()));
        let sys = temp_dir.join("future_system_downloads");
        assert!(!sys.exists());

        let resolved = resolve_safe_downloads_folder(None, Some(sys.clone()), None);
        assert_eq!(resolved, Some(sys.canonicalize().unwrap()));
        assert!(sys.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_sync_linux_desktop_removes_stale_entries_when_system_desktop_exists() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_sys_desktop_{}", std::process::id()));
        let user_data = temp_dir.join("user_share");
        let user_apps = user_data.join("applications");
        let sys_data = temp_dir.join("sys_share");
        let sys_apps = sys_data.join("applications");
        fs::create_dir_all(&user_apps).unwrap();
        fs::create_dir_all(&sys_apps).unwrap();

        fs::write(
            sys_apps.join("purrfect-download-manager.desktop"),
            "[Desktop Entry]\nName=Purrfect Download Manager\n",
        )
        .unwrap();

        let stale_content =
            build_user_desktop_entry(std::path::Path::new("PurrfectDownloadManager"), false)
                .unwrap();
        let primary = user_apps.join("PurrfectDownloadManager.desktop");
        let alias = user_apps.join("com.purrfectsoftwareltd.pdm.desktop");
        let unrelated = user_apps.join("other-app.desktop");
        fs::write(&primary, &stale_content).unwrap();
        fs::write(&alias, &stale_content).unwrap();
        fs::write(&unrelated, "[Desktop Entry]\nName=Other App\n").unwrap();

        let changed = sync_linux_user_desktop_entry(
            &user_data,
            std::slice::from_ref(&sys_data),
            Some(std::path::Path::new("/usr/bin/purrfect-download-manager")),
            false,
        );

        assert!(changed);
        assert!(!primary.exists());
        assert!(!alias.exists());
        assert!(unrelated.exists());

        // Second run should be a no-op
        let changed_again = sync_linux_user_desktop_entry(
            &user_data,
            &[sys_data],
            Some(std::path::Path::new("/usr/bin/purrfect-download-manager")),
            false,
        );
        assert!(!changed_again);

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_sync_linux_desktop_uninstalled_uses_real_exec_and_hides_debug() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_dev_desktop_{}", std::process::id()));
        let user_data = temp_dir.join("user_share");
        let sys_data = temp_dir.join("empty_sys_share");
        fs::create_dir_all(&sys_data).unwrap();

        let dev_exe = std::path::Path::new("/home/user/My Projects/PurrfectDownloadManager");
        let changed = sync_linux_user_desktop_entry(
            &user_data,
            std::slice::from_ref(&sys_data),
            Some(dev_exe),
            true,
        );
        assert!(changed);

        let primary = user_data.join("applications/PurrfectDownloadManager.desktop");
        let alias = user_data.join("applications/com.purrfectsoftwareltd.pdm.desktop");
        assert!(primary.exists());
        assert!(!alias.exists());

        let content = fs::read_to_string(&primary).unwrap();
        assert!(content.contains("Exec=\"/home/user/My Projects/PurrfectDownloadManager\""));
        assert!(content.contains("NoDisplay=true"));

        // Idempotent on repeat call
        assert!(!sync_linux_user_desktop_entry(
            &user_data,
            &[sys_data],
            Some(dev_exe),
            true
        ));

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_sync_linux_desktop_ignores_user_data_dir_in_xdg_data_dirs_and_matches_bin_wmclass() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_xdg_self_{}", std::process::id()));
        let user_data = temp_dir.join("user_share");
        let empty_sys = temp_dir.join("empty_sys_share");
        fs::create_dir_all(&user_data).unwrap();
        fs::create_dir_all(&empty_sys).unwrap();

        let custom_exe = std::path::Path::new("/opt/pdm/purrfect-download-manager");
        // Simulate XDG_DATA_DIRS containing user_data itself
        let sys_dirs = vec![user_data.clone(), empty_sys];
        let changed = sync_linux_user_desktop_entry(&user_data, &sys_dirs, Some(custom_exe), false);
        assert!(changed);

        let primary = user_data.join("applications/PurrfectDownloadManager.desktop");
        assert!(primary.exists());
        let content = fs::read_to_string(&primary).unwrap();
        assert!(content.contains("StartupWMClass=purrfect-download-manager"));
        assert!(!content.contains("NoDisplay=true"));

        // Second run must keep the entry instead of treating it as a system entry and deleting it
        let changed_again =
            sync_linux_user_desktop_entry(&user_data, &sys_dirs, Some(custom_exe), false);
        assert!(!changed_again);
        assert!(primary.exists());

        // When a real system desktop entry appears later, even custom WMClass entry is cleaned up
        let real_sys = temp_dir.join("real_sys");
        fs::create_dir_all(real_sys.join("applications")).unwrap();
        fs::write(
            real_sys.join("applications/purrfect-download-manager.desktop"),
            "[Desktop Entry]\nName=Purrfect Download Manager\n",
        )
        .unwrap();
        let cleaned = sync_linux_user_desktop_entry(
            &user_data,
            &[user_data.clone(), real_sys],
            Some(custom_exe),
            false,
        );
        assert!(cleaned);
        assert!(!primary.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_validate_progress_gid() {
        assert_eq!(validate_progress_gid("0").unwrap(), "0");
        assert_eq!(validate_progress_gid("deadbeef").unwrap(), "deadbeef");
        assert_eq!(
            validate_progress_gid("ABCDEF0123456789").unwrap(),
            "abcdef0123456789"
        );
        let max_gid = "a".repeat(64);
        assert_eq!(validate_progress_gid(&max_gid).unwrap(), max_gid);

        assert!(validate_progress_gid("").is_err());
        assert!(validate_progress_gid(&"a".repeat(65)).is_err());
        assert!(validate_progress_gid("../main").is_err());
        assert!(validate_progress_gid("abc-def").is_err());
        assert!(validate_progress_gid("xyz123").is_err());
        assert!(validate_progress_gid("abcd ").is_err());
    }

    #[test]
    fn test_post_queue_action_deserialize() {
        let quit: PostQueueAction = serde_json::from_str("\"quit\"").unwrap();
        let sleep: PostQueueAction = serde_json::from_str("\"sleep\"").unwrap();
        let shutdown: PostQueueAction = serde_json::from_str("\"shutdown\"").unwrap();
        assert_eq!(quit, PostQueueAction::Quit);
        assert_eq!(sleep, PostQueueAction::Sleep);
        assert_eq!(shutdown, PostQueueAction::Shutdown);
        assert!(serde_json::from_str::<PostQueueAction>("\"notify\"").is_err());
        assert!(serde_json::from_str::<PostQueueAction>("\"SHUTDOWN\"").is_err());
    }

    #[test]
    fn test_build_post_queue_command() {
        assert_eq!(build_post_queue_command(PostQueueAction::Quit), None);

        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                build_post_queue_command(PostQueueAction::Sleep),
                Some(("systemctl", &["suspend"][..]))
            );
            assert_eq!(
                build_post_queue_command(PostQueueAction::Shutdown),
                Some(("systemctl", &["poweroff"][..]))
            );
        }

        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                build_post_queue_command(PostQueueAction::Sleep),
                Some(("pmset", &["sleepnow"][..]))
            );
            assert_eq!(
                build_post_queue_command(PostQueueAction::Shutdown),
                Some((
                    "osascript",
                    &["-e", "tell app \"System Events\" to shut down"][..]
                ))
            );
        }

        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                build_post_queue_command(PostQueueAction::Sleep),
                Some((
                    "rundll32.exe",
                    &["powrprof.dll,SetSuspendState", "0,1,0"][..]
                ))
            );
            assert_eq!(
                build_post_queue_command(PostQueueAction::Shutdown),
                Some(("shutdown", &["/s", "/t", "0"][..]))
            );
        }
    }

    #[test]
    fn test_sanitize_command_output_collapses_and_bounds() {
        let short = sanitize_command_output(b"  permission\n\tdenied\nby polkit  ", 256);
        assert_eq!(short, "permission denied by polkit");

        let long_input = "a".repeat(300);
        let bounded = sanitize_command_output(long_input.as_bytes(), 256);
        assert_eq!(bounded.len(), 259);
        assert!(bounded.ends_with("..."));
    }

    #[test]
    fn test_raise_window_debounce() {
        let base = std::time::Instant::now();
        {
            let mut guard = LAST_RAISE_WINDOW.lock().unwrap();
            *guard = None;
        }
        assert!(should_allow_raise_window(base));
        assert!(!should_allow_raise_window(
            base + std::time::Duration::from_millis(500)
        ));
        assert!(should_allow_raise_window(
            base + RAISE_WINDOW_DEBOUNCE + std::time::Duration::from_millis(1)
        ));
    }

    #[test]
    fn test_should_destroy_webview_in_tray() {
        assert!(should_destroy_webview_in_tray(true, true, false, false));
        assert!(!should_destroy_webview_in_tray(false, true, false, false));
        assert!(!should_destroy_webview_in_tray(true, false, false, false));
        assert!(!should_destroy_webview_in_tray(true, true, true, false));
        assert!(!should_destroy_webview_in_tray(true, true, false, true));
        assert!(!should_destroy_webview_in_tray(false, false, false, false));
    }

    #[test]
    fn test_should_prevent_exit_for_tray() {
        assert!(should_prevent_exit_for_tray(false, true));
        assert!(!should_prevent_exit_for_tray(false, false));
        assert!(!should_prevent_exit_for_tray(true, true));
        assert!(!should_prevent_exit_for_tray(true, false));
    }

    #[test]
    fn test_tray_lifecycle_state_defaults_and_transitions() {
        let state = TrayLifecycleState::default();
        assert!(state.close_to_tray.load(Ordering::Acquire));
        assert!(!state.free_memory_in_tray.load(Ordering::Acquire));
        assert!(!state.frontend_busy.load(Ordering::Acquire));
        assert!(!state.is_exiting.load(Ordering::Acquire));
        assert!(!state.keeping_alive_in_tray.load(Ordering::Acquire));

        state.mark_unloading_for_tray();
        assert!(should_prevent_exit_for_tray(
            state.is_exiting.load(Ordering::Acquire),
            state.keeping_alive_in_tray.load(Ordering::Acquire),
        ));

        state.mark_main_window_active();
        assert!(!state.keeping_alive_in_tray.load(Ordering::Acquire));

        state.mark_unloading_for_tray();
        state.request_exit();
        assert!(state.is_exiting.load(Ordering::Acquire));
        assert!(!state.keeping_alive_in_tray.load(Ordering::Acquire));
    }
}
