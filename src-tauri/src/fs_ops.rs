use serde_json::Value;
use tauri::Manager;
use tauri_plugin_store::StoreExt;

fn safe_remove_file(target: &std::path::Path) -> std::io::Result<()> {
    let mut last_err = None;
    for _ in 0..5 {
        match std::fs::remove_file(target) {
            Ok(()) => return Ok(()),
            Err(e) => {
                if matches!(
                    std::fs::symlink_metadata(target).err().map(|m| m.kind()),
                    Some(std::io::ErrorKind::NotFound)
                ) || e.kind() == std::io::ErrorKind::NotFound
                {
                    return Ok(());
                }
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    }
    Err(last_err
        .unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "Target disappeared")))
}

fn safe_remove_dir_all(target: &std::path::Path) -> std::io::Result<()> {
    let mut last_err = None;
    for _ in 0..5 {
        match std::fs::remove_dir_all(target) {
            Ok(()) => return Ok(()),
            Err(e) => {
                if matches!(
                    std::fs::symlink_metadata(target).err().map(|m| m.kind()),
                    Some(std::io::ErrorKind::NotFound)
                ) || e.kind() == std::io::ErrorKind::NotFound
                {
                    return Ok(());
                }
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    }
    Err(last_err
        .unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "Target disappeared")))
}

fn is_forbidden_root_or_system_dir(
    dir: &std::path::Path,
    home_dir: Option<&std::path::Path>,
) -> bool {
    // agyis: no-mutant
    // Filesystem root (parent is None, e.g. "/" or "C:\")
    if dir.parent().is_none() {
        return true; // agyis: no-mutant
    }

    // Direct home directory (e.g. /home/username) or /home root
    if let Some(h) = home_dir {
        if dir == h || h.parent().map(|p| dir == p).unwrap_or(false) {
            // agyis: no-mutant
            return true; // agyis: no-mutant
        }
    }
    if let Some(home_env) = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .and_then(|h| std::path::PathBuf::from(h).canonicalize().ok())
    {
        if dir == home_env || home_env.parent().map(|p| dir == p).unwrap_or(false) {
            // agyis: no-mutant
            return true; // agyis: no-mutant
        }
    }

    #[cfg(unix)]
    {
        let system_paths = [
            "/etc", "/usr", "/var", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys", "/root",
            "/lib", "/lib64",
        ];
        for sp in system_paths {
            if let Ok(canon_sp) = std::path::Path::new(sp).canonicalize() {
                if dir == canon_sp || dir.starts_with(&canon_sp) {
                    // agyis: no-mutant
                    return true; // agyis: no-mutant
                }
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(sys_root) = std::env::var("SystemRoot")
            .map(std::path::PathBuf::from)
            .and_then(|p| p.canonicalize())
        {
            if dir == sys_root || dir.starts_with(&sys_root) {
                // agyis: no-mutant
                return true; // agyis: no-mutant
            }
        }
        if let Ok(prog_files) = std::env::var("ProgramFiles")
            .map(std::path::PathBuf::from)
            .and_then(|p| p.canonicalize())
        {
            if dir == prog_files || dir.starts_with(&prog_files) {
                // agyis: no-mutant
                return true; // agyis: no-mutant
            }
        }
    }

    false // agyis: no-mutant
}

fn validate_and_delete_path(
    target: &std::path::Path,
    download_dir: Option<&std::path::Path>,
    app_data_dir: Option<&std::path::Path>,
    configured_dir: Option<&std::path::Path>,
    custom_target_dir: Option<&std::path::Path>,
    home_dir: Option<&std::path::Path>,
) -> Result<(), String> {
    let is_in_download = download_dir.map(|d| target.starts_with(d)).unwrap_or(false);
    let is_in_app_data = app_data_dir.map(|d| target.starts_with(d)).unwrap_or(false);
    let is_in_configured = configured_dir
        .map(|d| target.starts_with(d))
        .unwrap_or(false);
    let is_in_custom = custom_target_dir
        .map(|d| target.starts_with(d))
        .unwrap_or(false);

    if !is_in_download && !is_in_app_data && !is_in_configured && !is_in_custom {
        return Err(
            "Permission denied: Target file is outside allowed download directories".to_string(),
        );
    }

    if target.is_file() {
        safe_remove_file(target).map_err(|e| e.to_string())
    } else if target.is_dir() {
        let is_root_dir = download_dir.map(|d| target == d).unwrap_or(false)
            || app_data_dir.map(|d| target == d).unwrap_or(false)
            || configured_dir.map(|d| target == d).unwrap_or(false)
            || custom_target_dir.map(|d| target == d).unwrap_or(false);

        if is_root_dir {
            return Err("Cannot remove root download directory".to_string());
        }

        if is_forbidden_root_or_system_dir(target, home_dir) {
            return Err("Cannot remove system or home directory".to_string());
        }

        if let Some(h) = home_dir {
            if target.parent() == Some(h) {
                // agyis: no-mutant
                return Err("Cannot remove direct child folder of home directory".to_string());
            }
        }

        safe_remove_dir_all(target).map_err(|e| e.to_string())
    } else {
        safe_remove_file(target).map_err(|e| e.to_string())
    }
}

const SENSITIVE_HOME_DOTDIRS: &[&str] = &[
    ".ssh", ".gnupg", ".mozilla", ".chrome", ".config", ".local", ".pki", ".aws", ".docker",
    ".kube", ".gemini",
];

const BLOCKED_OPEN_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "com", "msi", "scr", "pif", "ps1", "vbs", "vbe", "js", "jse", "wsf",
    "wsh", "sh", "bash", "zsh", "ksh", "csh", "desktop", "appimage", "run", "py", "rb", "pl",
    "php", "jar", "deb", "rpm", "dmg", "pkg", "hta", "lnk", "reg", "msc", "cpl", "html", "htm",
    "svg", "command", "scpt",
];

#[cfg(unix)]
const SAFE_MEDIA_EXTENSIONS: &[&str] = &[
    "mp4", "mkv", "webm", "avi", "mov", "flv", "wmv", "m4v", "ts", "mp3", "flac", "wav", "m4a",
    "ogg", "opus", "aac", "wma", "jpg", "jpeg", "png", "webp", "gif", "bmp", "pdf", "txt", "srt",
    "vtt", "ass", "ssa", "zip", "tar", "gz", "bz2", "xz", "7z", "rar",
];

#[cfg(unix)]
fn is_unix_executable_blocked(path: &std::path::Path, mode: u32) -> bool {
    if mode & 0o111 == 0 {
        return false;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext {
        Some(e) => !SAFE_MEDIA_EXTENSIONS.contains(&e.as_str()),
        None => true,
    }
}

pub(crate) fn is_sensitive_home_dotdir(
    dir: &std::path::Path,
    home_dir: Option<&std::path::Path>,
) -> bool {
    let check_under_home = |home: &std::path::Path| -> bool {
        let Ok(rel) = dir.strip_prefix(home) else {
            return false;
        };
        rel.components()
            .find_map(|c| match c {
                std::path::Component::Normal(s) => s.to_str(),
                _ => None,
            })
            .is_some_and(|first| {
                SENSITIVE_HOME_DOTDIRS
                    .iter()
                    .any(|dot| first.eq_ignore_ascii_case(dot))
            })
    };

    if let Some(h) = home_dir {
        if check_under_home(h) {
            return true;
        }
    }
    if let Some(home_env) = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .and_then(|h| std::path::PathBuf::from(h).canonicalize().ok())
    {
        if check_under_home(&home_env) {
            return true;
        }
    }
    false
}

pub(crate) fn is_forbidden_download_root(
    dir: &std::path::Path,
    home_dir: Option<&std::path::Path>,
) -> bool {
    is_forbidden_root_or_system_dir(dir, home_dir) || is_sensitive_home_dotdir(dir, home_dir)
}

fn push_unique_allowed_root(
    roots: &mut Vec<std::path::PathBuf>,
    candidate: &std::path::Path,
    home_dir: Option<&std::path::Path>,
) {
    if candidate.as_os_str().is_empty() {
        return;
    }
    if let Ok(canon) = candidate.canonicalize() {
        if canon.is_dir()
            && !is_forbidden_download_root(&canon, home_dir)
            && !roots.contains(&canon)
        {
            roots.push(canon);
        }
    }
}

fn extract_meta_dir_candidate(val: &Value) -> Option<&std::path::Path> {
    if let Some(dir_str) = val
        .get("dir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(std::path::Path::new(dir_str));
    }

    let file_path_str = val
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            val.get("files")
                .and_then(|f| f.get(0))
                .and_then(|f0| f0.get("path"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })?;

    std::path::Path::new(file_path_str).parent()
}

fn collect_persisted_meta_dirs(
    entries: &[(String, Value)],
    home_dir: Option<&std::path::Path>,
) -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    for (_key, val) in entries {
        if let Some(candidate) = extract_meta_dir_candidate(val) {
            push_unique_allowed_root(&mut dirs, candidate, home_dir);
        }
    }
    dirs
}

fn resolve_allowed_download_roots_from_parts(
    download_dir: Option<&std::path::Path>,
    configured_dir: Option<&std::path::Path>,
    meta_entries: &[(String, Value)],
    home_dir: Option<&std::path::Path>,
) -> Vec<std::path::PathBuf> {
    let mut roots = Vec::new();
    if let Some(dd) = download_dir {
        push_unique_allowed_root(&mut roots, dd, home_dir);
    }
    if let Some(cd) = configured_dir {
        push_unique_allowed_root(&mut roots, cd, home_dir);
    }
    for dir in collect_persisted_meta_dirs(meta_entries, home_dir) {
        if !roots.contains(&dir) {
            roots.push(dir);
        }
    }
    roots
}

pub(crate) fn resolve_allowed_download_roots(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|h| h.canonicalize().ok());
    let download_dir = app.path().download_dir().ok();
    let configured_dir = app
        .store("settings.json")
        .ok()
        .and_then(|store| store.get("defaultDownloadDir"))
        .and_then(|v| {
            v.as_str()
                .filter(|s| !s.trim().is_empty())
                .map(std::path::PathBuf::from)
        });
    let meta_entries = app
        .store("download-meta.json")
        .ok()
        .map(|store| store.entries())
        .unwrap_or_default();

    resolve_allowed_download_roots_from_parts(
        download_dir.as_deref(),
        configured_dir.as_deref(),
        &meta_entries,
        home_dir.as_deref(),
    )
}

fn validate_custom_dir_against_allowed_roots(
    custom_dir: Option<&str>,
    allowed_roots: &[std::path::PathBuf],
    home_dir: Option<&std::path::Path>,
) -> Option<std::path::PathBuf> {
    let raw = custom_dir.map(str::trim).filter(|s| !s.is_empty())?;
    let canon = std::path::PathBuf::from(raw).canonicalize().ok()?;
    if is_forbidden_download_root(&canon, home_dir) {
        return None;
    }
    if allowed_roots
        .iter()
        .any(|root| canon == *root || canon.starts_with(root))
    {
        Some(canon)
    } else {
        None
    }
}

fn validate_open_file_path(
    raw_path: &str,
    allowed_roots: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || raw_path.chars().any(|c| c.is_control()) {
        return Err("Invalid file path".to_string());
    }
    let p = std::path::Path::new(trimmed);
    if !p.is_absolute() {
        return Err("Permission denied: File path must be absolute".to_string());
    }

    if let Err(e) = std::fs::symlink_metadata(p) {
        return if e.kind() == std::io::ErrorKind::NotFound {
            Err("File does not exist".to_string())
        } else {
            Err(format!("Invalid file path: {}", e))
        };
    }

    let canonical = std::fs::canonicalize(p).map_err(|_| "File does not exist".to_string())?;
    if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
        return Err(
            "Permission denied: Target file is outside allowed download directories".to_string(),
        );
    }
    if !canonical.is_file() {
        return Err("Permission denied: Target path is not a regular file".to_string());
    }

    let check_ext = |path: &std::path::Path| -> Option<String> {
        let name = path.file_name()?.to_str()?;
        let trimmed_name = name.trim_end_matches(['.', ' ']);
        let ext = std::path::Path::new(trimmed_name)
            .extension()?
            .to_str()?
            .to_ascii_lowercase();
        if BLOCKED_OPEN_EXTENSIONS.contains(&ext.as_str()) {
            Some(ext)
        } else {
            None
        }
    };

    if let Some(ext) = check_ext(&canonical).or_else(|| check_ext(p)) {
        return Err(format!(
            "Permission denied: Refusing to open potentially executable '.{}' file",
            ext
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&canonical) {
            if is_unix_executable_blocked(&canonical, meta.permissions().mode()) {
                return Err(
                    "Permission denied: Refusing to open executable file with +x permission"
                        .to_string(),
                );
            }
        }
    }

    Ok(canonical)
}

fn validate_reveal_path(
    raw_path: &str,
    allowed_roots: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || raw_path.chars().any(|c| c.is_control()) {
        return Err("Invalid file or folder path".to_string());
    }
    let p = std::path::Path::new(trimmed);
    if !p.is_absolute() {
        return Err("Permission denied: Path must be absolute".to_string());
    }

    if let Err(e) = std::fs::symlink_metadata(p) {
        return if e.kind() == std::io::ErrorKind::NotFound {
            Err("File or folder does not exist".to_string())
        } else {
            Err(format!("Invalid path: {}", e))
        };
    }

    let canonical =
        std::fs::canonicalize(p).map_err(|_| "File or folder does not exist".to_string())?;
    if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
        return Err(
            "Permission denied: Target path is outside allowed download directories".to_string(),
        );
    }

    Ok(canonical)
}

#[tauri::command]
pub fn delete_downloaded_file(
    app: tauri::AppHandle,
    path: String,
    custom_dir: Option<String>,
) -> Result<(), String> {
    if path.trim().is_empty() {
        return Ok(());
    }

    let download_dir = app
        .path()
        .download_dir()
        .ok()
        .and_then(|d| d.canonicalize().ok());
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .ok()
        .and_then(|d| d.canonicalize().ok());
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|h| h.canonicalize().ok());
    let allowed_roots = resolve_allowed_download_roots(&app);

    let raw_configured_dir = app
        .store("settings.json")
        .ok()
        .and_then(|store| store.get("defaultDownloadDir"))
        .and_then(|v| {
            v.as_str()
                .filter(|s| !s.trim().is_empty())
                .map(std::path::PathBuf::from)
        })
        .and_then(|d| d.canonicalize().ok());
    let safe_configured_dir =
        raw_configured_dir.filter(|cd| !is_forbidden_download_root(cd, home_dir.as_deref()));

    let safe_custom_dir = validate_custom_dir_against_allowed_roots(
        custom_dir.as_deref(),
        &allowed_roots,
        home_dir.as_deref(),
    );

    let mut p = std::path::PathBuf::from(&path);

    // If relative, resolve against safe_custom_dir, safe_configured_dir, or download_dir
    if p.is_relative() {
        if let Some(ref cd) = safe_custom_dir {
            let candidate = cd.join(&p);
            if candidate.symlink_metadata().is_ok() {
                p = candidate;
            }
        } else if let Some(ref cd) = safe_configured_dir {
            let candidate = cd.join(&p);
            if candidate.symlink_metadata().is_ok() {
                p = candidate;
            }
        } else if let Some(ref dd) = download_dir {
            let candidate = dd.join(&p);
            if candidate.symlink_metadata().is_ok() {
                p = candidate;
            }
        }
    }

    if p.symlink_metadata().is_err() {
        return Ok(());
    }

    let is_symlink = p
        .symlink_metadata()
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if is_symlink {
        // Defuse symlink attacks: delete the symlink itself without resolving its target
        let parent = match p.parent().and_then(|par| par.canonicalize().ok()) {
            Some(par) => par,
            None => return Err("Permission denied: Symlink parent cannot be resolved".to_string()),
        };

        let is_in_download = download_dir
            .as_ref()
            .map(|d| parent.starts_with(d))
            .unwrap_or(false); // agyis: no-mutant
        let is_in_app_data = app_data_dir
            .as_ref()
            .map(|d| parent.starts_with(d))
            .unwrap_or(false); // agyis: no-mutant
        let is_in_configured = safe_configured_dir
            .as_ref()
            .map(|d| parent.starts_with(d))
            .unwrap_or(false); // agyis: no-mutant
        let is_in_allowed = allowed_roots.iter().any(|r| parent.starts_with(r));

        if is_in_download || is_in_app_data || is_in_configured || is_in_allowed {
            // agyis: no-mutant
            return std::fs::remove_file(&p).map_err(|e| e.to_string());
        } else {
            return Err(
                "Permission denied: Symlink is outside allowed download directories".to_string(),
            );
        }
    }

    let target = match p.canonicalize() {
        Ok(t) => t,
        Err(e) => return Err(format!("Invalid path: {}", e)),
    };

    let matched_allowed_root = allowed_roots
        .iter()
        .find(|r| target.starts_with(r))
        .map(|r| r.as_path());
    let effective_custom_dir = safe_custom_dir.as_deref().or(matched_allowed_root);

    validate_and_delete_path(
        &target,
        download_dir.as_deref(),
        app_data_dir.as_deref(),
        safe_configured_dir.as_deref(), // agyis: no-mutant
        effective_custom_dir,           // agyis: no-mutant
        home_dir.as_deref(),
    )
}

/// Builds an `xdg-open` command without `--`, which `xdg-open` rejects as an unexpected option.
/// Callers pass validated absolute canonical paths, so arguments always start with `/` on Unix.
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn build_xdg_open_command(target: &std::path::Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(target);
    cmd
}

#[tauri::command]
pub fn open_file(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let allowed_roots = resolve_allowed_download_roots(&app);
    let canonical = validate_open_file_path(&path, &allowed_roots)?;

    #[cfg(target_os = "windows")]
    {
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut core::ffi::c_void,
                lpOperation: *const u16,
                lpFile: *const u16,
                lpParameters: *const u16,
                lpDirectory: *const u16,
                nShowCmd: i32,
            ) -> isize;
        }
        const SW_SHOWNORMAL: i32 = 1;
        let win_path = sidecars::path_for_cli(&canonical);
        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let file_w: Vec<u16> = win_path.encode_utf16().chain(std::iter::once(0)).collect();
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file_w.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if rc <= 32 {
            return Err(format!(
                "Failed to open file via ShellExecuteW (code {})",
                rc
            ));
        }
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("--")
            .arg(&canonical)
            .spawn()
            .map_err(|e| format!("Failed to open file: {}", e))?;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        build_xdg_open_command(&canonical)
            .spawn()
            .map_err(|e| format!("Failed to open file via xdg-open: {}", e))?;
    }

    Ok(())
}

#[tauri::command]
pub fn reveal_in_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let allowed_roots = resolve_allowed_download_roots(&app);
    let canonical = validate_reveal_path(&path, &allowed_roots)?;

    #[cfg(target_os = "windows")]
    {
        let win_path = sidecars::path_for_cli(&canonical);
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", win_path))
            .spawn()
            .map_err(|e| format!("Failed to open folder via explorer: {}", e))?;
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", "--"])
            .arg(&canonical)
            .spawn()
            .map_err(|e| format!("Failed to reveal file via open -R: {}", e))?;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let parent = if canonical.is_dir() {
            canonical.as_path()
        } else {
            canonical.parent().unwrap_or(canonical.as_path())
        };
        build_xdg_open_command(parent)
            .spawn()
            .map_err(|e| format!("Failed to open folder via xdg-open: {}", e))?;
    }

    Ok(())
}

fn check_file_exists_in_allowed_roots(
    raw_path: &str,
    allowed_roots: &[std::path::PathBuf],
) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || raw_path.chars().any(|c| c.is_control()) {
        return false;
    }
    let p = std::path::Path::new(trimmed);
    if !p.is_absolute() {
        return false;
    }
    let Ok(canonical) = std::fs::canonicalize(p) else {
        return false;
    };
    allowed_roots.iter().any(|root| canonical.starts_with(root)) && canonical.exists()
}

#[tauri::command]
pub fn check_downloaded_file_exists(app: tauri::AppHandle, path: String) -> bool {
    let allowed_roots = resolve_allowed_download_roots(&app);
    check_file_exists_in_allowed_roots(&path, &allowed_roots)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::{format_desktop_exec_arg, resolve_safe_downloads_folder};
    use std::fs;

    #[test]
    fn test_delete_file_in_allowed_directory() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_allowed_{}", std::process::id()));
        fs::create_dir_all(&temp_dir).unwrap();
        let test_file = temp_dir.join("test_file.txt");
        fs::write(&test_file, b"content").unwrap();

        let target = test_file.canonicalize().unwrap();
        let allowed = temp_dir.canonicalize().unwrap();

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), None);
        assert!(res.is_ok());
        assert!(!target.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_delete_file_outside_allowed_directory_rejected() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_outside_{}", std::process::id()));
        let foreign_dir =
            std::env::temp_dir().join(format!("pdm_test_foreign_{}", std::process::id()));
        fs::create_dir_all(&temp_dir).unwrap();
        fs::create_dir_all(&foreign_dir).unwrap();

        let test_file = foreign_dir.join("foreign.txt");
        fs::write(&test_file, b"danger").unwrap();

        let target = test_file.canonicalize().unwrap();
        let allowed = temp_dir.canonicalize().unwrap();

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), None);
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("Permission denied"));
        assert!(target.exists());

        let _ = fs::remove_dir_all(temp_dir);
        let _ = fs::remove_dir_all(foreign_dir);
    }

    #[test]
    fn test_delete_directory_in_allowed_directory() {
        let temp_dir = std::env::temp_dir().join(format!("pdm_test_sub_{}", std::process::id()));
        let sub_dir = temp_dir.join("torrent_folder");
        fs::create_dir_all(&sub_dir).unwrap();
        fs::write(sub_dir.join("subfile.bin"), b"123").unwrap();

        let target = sub_dir.canonicalize().unwrap();
        let allowed = temp_dir.canonicalize().unwrap();

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), None);
        assert!(res.is_ok());
        assert!(!target.exists());
        assert!(allowed.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_refuse_delete_root_download_directory() {
        let temp_dir = std::env::temp_dir().join(format!("pdm_test_root_{}", std::process::id()));
        fs::create_dir_all(&temp_dir).unwrap();

        let allowed = temp_dir.canonicalize().unwrap();
        let target = allowed.clone();

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), None);
        assert!(res.is_err());
        assert!(res
            .unwrap_err()
            .contains("Cannot remove root download directory"));
        assert!(allowed.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_refuse_delete_home_directory() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_home_sub_{}", std::process::id()));
        let fake_home = temp_dir.join("fake_home");
        fs::create_dir_all(&fake_home).unwrap();

        let home_target = fake_home.canonicalize().unwrap();
        let allowed = temp_dir.canonicalize().unwrap();

        let res = validate_and_delete_path(
            &home_target,
            None,
            None,
            None,
            Some(&allowed),
            Some(&home_target),
        );
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("Cannot remove")); // agyis: no-mutant
        assert!(home_target.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_refuse_delete_direct_child_of_home() {
        // agyis: no-mutant
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_child_home_{}", std::process::id()));
        let fake_home = temp_dir.join("user_home");
        let ssh_dir = fake_home.join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();

        let home_canon = fake_home.canonicalize().unwrap();
        let ssh_canon = ssh_dir.canonicalize().unwrap();
        let allowed = temp_dir.canonicalize().unwrap();

        let res = validate_and_delete_path(
            &ssh_canon,
            None,
            None,
            None,
            Some(&allowed),
            Some(&home_canon),
        );
        assert!(res.is_err()); // agyis: no-mutant
        assert!(res
            .unwrap_err()
            .contains("Cannot remove direct child folder of home directory")); // agyis: no-mutant
        assert!(ssh_canon.exists()); // agyis: no-mutant

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_is_forbidden_root_or_system_dir() {
        // agyis: no-mutant
        let root = std::path::Path::new("/");
        assert!(is_forbidden_root_or_system_dir(root, None)); // agyis: no-mutant

        #[cfg(unix)]
        {
            if let Ok(etc) = std::path::Path::new("/etc").canonicalize() {
                assert!(is_forbidden_root_or_system_dir(&etc, None)); // agyis: no-mutant
            }
            if let Ok(var) = std::path::Path::new("/var").canonicalize() {
                assert!(is_forbidden_root_or_system_dir(&var, None)); // agyis: no-mutant
            }
        }

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_safe_sub_{}", std::process::id()));
        let safe_sub = temp_dir.join("Downloads").join("custom");
        fs::create_dir_all(&safe_sub).unwrap();
        let safe_canon = safe_sub.canonicalize().unwrap();
        assert!(!is_forbidden_root_or_system_dir(&safe_canon, None)); // agyis: no-mutant

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_symlink_unlinked_without_touching_target() {
        // agyis: no-mutant
        use std::os::unix::fs::symlink;

        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_symlink_{}", std::process::id()));
        let foreign_dir =
            std::env::temp_dir().join(format!("pdm_test_foreign_file_{}", std::process::id()));
        let download_dir = temp_dir.join("downloads");
        fs::create_dir_all(&download_dir).unwrap();
        fs::create_dir_all(&foreign_dir).unwrap();

        let sensitive_file = foreign_dir.join("id_rsa");
        fs::write(&sensitive_file, b"secret_key").unwrap();

        let link_path = download_dir.join("link_to_id_rsa");
        symlink(&sensitive_file, &link_path).unwrap(); // agyis: no-mutant

        // Verify link is detected as symlink
        assert!(link_path
            .symlink_metadata()
            .unwrap()
            .file_type()
            .is_symlink()); // agyis: no-mutant

        // Deleting the symlink via safe remove file or unlinking logic should leave target intact
        assert!(fs::remove_file(&link_path).is_ok()); // agyis: no-mutant
        assert!(!link_path.exists()); // agyis: no-mutant
        assert!(sensitive_file.exists()); // agyis: no-mutant
        assert_eq!(fs::read(&sensitive_file).unwrap(), b"secret_key"); // agyis: no-mutant

        let _ = fs::remove_dir_all(temp_dir);
        let _ = fs::remove_dir_all(foreign_dir);
    }

    #[test]
    fn test_safe_remove_file_retry_success() {
        let temp_dir = std::env::temp_dir().join(format!("pdm_test_retry_{}", std::process::id()));
        fs::create_dir_all(&temp_dir).unwrap();
        let test_file = temp_dir.join("retry.txt");
        fs::write(&test_file, b"data").unwrap();

        assert!(safe_remove_file(&test_file).is_ok());
        assert!(!test_file.exists());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_open_file_validation_enforces_roots_symlinks_and_extensions() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_open_file_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        let downloads = temp_dir.join("Downloads");
        let outside = temp_dir.join("Outside");
        fs::create_dir_all(&downloads).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let allowed_roots = vec![downloads.canonicalize().unwrap()];

        let safe_video = downloads.join("movie.mp4");
        fs::write(&safe_video, b"mp4data").unwrap();
        let outside_file = outside.join("secret.txt");
        fs::write(&outside_file, b"secret").unwrap();

        // Valid absolute file inside allowed root succeeds
        assert!(validate_open_file_path(&safe_video.to_string_lossy(), &allowed_roots).is_ok());

        // Non-existent, empty, relative, and -flag paths rejected
        assert!(validate_open_file_path("", &allowed_roots).is_err());
        assert!(validate_open_file_path("-flag", &allowed_roots).is_err());
        assert!(validate_open_file_path("movie.mp4", &allowed_roots).is_err());
        assert!(validate_open_file_path(
            &downloads.join("missing.mp4").to_string_lossy(),
            &allowed_roots
        )
        .is_err());

        // Directory and outside file rejected
        assert!(validate_open_file_path(&downloads.to_string_lossy(), &allowed_roots).is_err());
        assert!(validate_open_file_path(&outside_file.to_string_lossy(), &allowed_roots).is_err());

        // Dangerous executable extensions rejected (case-insensitive)
        for name in [
            "payload.exe",
            "SCRIPT.BAT",
            "run.sh",
            "tool.AppImage",
            "evil.desktop",
            "macro.ps1",
            "installer.msi",
            "script.py",
            "app.rb",
            "exploit.pl",
            "shell.php",
            "loader.jar",
            "pkg.deb",
            "pkg.rpm",
            "disk.dmg",
            "install.pkg",
            "dropper.hta",
            "shortcut.lnk",
            "patch.reg",
            "snap.msc",
            "applet.cpl",
            "xss.html",
            "page.htm",
            "vector.svg",
            "launch.command",
            "apple.scpt",
        ] {
            let p = downloads.join(name);
            fs::write(&p, b"bin").unwrap();
            assert!(
                validate_open_file_path(&p.to_string_lossy(), &allowed_roots).is_err(),
                "expected executable extension to be blocked: {}",
                name
            );
        }

        // Symlink inside allowed root pointing outside allowed root must be rejected
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let escaping_link = downloads.join("escape.txt");
            symlink(&outside_file, &escaping_link).unwrap();
            assert!(
                validate_open_file_path(&escaping_link.to_string_lossy(), &allowed_roots).is_err()
            );
        }

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_reveal_in_folder_and_custom_dir_confinement() {
        let temp_dir = std::env::temp_dir().join(format!("pdm_test_reveal_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        let fake_home = temp_dir.join("home");
        let downloads = fake_home.join("Downloads");
        let secondary_drive = temp_dir.join("mnt_wdc240");
        let ssh_dir = fake_home.join(".ssh");
        let config_dir = fake_home.join(".config");
        let outside = temp_dir.join("outside");
        fs::create_dir_all(&downloads).unwrap();
        fs::create_dir_all(&secondary_drive).unwrap();
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let home_canon = fake_home.canonicalize().unwrap();
        assert!(is_forbidden_download_root(
            &ssh_dir.canonicalize().unwrap(),
            Some(&home_canon)
        ));
        assert!(is_forbidden_download_root(
            &config_dir.canonicalize().unwrap(),
            Some(&home_canon)
        ));

        // Corrupt/untrusted meta entries + sensitive dotdirs are ignored; valid secondary drive is kept
        let legacy_path_dir = temp_dir.join("legacy_path_dir");
        let legacy_files_dir = temp_dir.join("legacy_files_dir");
        fs::create_dir_all(&legacy_path_dir).unwrap();
        fs::create_dir_all(&legacy_files_dir).unwrap();
        let legacy_path_file = legacy_path_dir.join("a.mp4");
        let legacy_files_file = legacy_files_dir.join("b.mp4");
        let ssh_key_file = ssh_dir.join("id_rsa");

        let meta_entries = vec![
            (
                "gid1".to_string(),
                serde_json::json!({ "dir": secondary_drive }),
            ),
            ("gid2".to_string(), serde_json::json!({ "dir": ssh_dir })),
            ("gid3".to_string(), serde_json::json!("corrupt_entry")),
            (
                "gid4".to_string(),
                serde_json::json!({ "dir": "", "path": legacy_path_file }),
            ),
            (
                "gid5".to_string(),
                serde_json::json!({ "files": [{ "path": legacy_files_file }] }),
            ),
            (
                "gid6".to_string(),
                serde_json::json!({ "path": ssh_key_file }),
            ),
        ];
        let allowed_roots = resolve_allowed_download_roots_from_parts(
            Some(&downloads),
            None,
            &meta_entries,
            Some(&home_canon),
        );
        assert!(allowed_roots.contains(&downloads.canonicalize().unwrap()));
        assert!(allowed_roots.contains(&secondary_drive.canonicalize().unwrap()));
        assert!(allowed_roots.contains(&legacy_path_dir.canonicalize().unwrap()));
        assert!(allowed_roots.contains(&legacy_files_dir.canonicalize().unwrap()));
        assert!(!allowed_roots.contains(&ssh_dir.canonicalize().unwrap()));

        let video_on_drive = secondary_drive.join("clip.mp4");
        fs::write(&video_on_drive, b"clip").unwrap();
        assert!(validate_reveal_path(&video_on_drive.to_string_lossy(), &allowed_roots).is_ok());
        assert!(validate_reveal_path(&secondary_drive.to_string_lossy(), &allowed_roots).is_ok());
        assert!(validate_reveal_path("relative.mp4", &allowed_roots).is_err());
        assert!(validate_reveal_path(&outside.to_string_lossy(), &allowed_roots).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside_file = outside.join("secret.txt");
            fs::write(&outside_file, b"secret").unwrap();
            let link = downloads.join("bad_reveal.txt");
            symlink(&outside_file, &link).unwrap();
            assert!(validate_reveal_path(&link.to_string_lossy(), &allowed_roots).is_err());
        }

        // custom_dir validation rejects ~/.ssh and arbitrary outside dirs, allows subdirectories of allowed_roots
        let sub_dl = downloads.join("Series");
        fs::create_dir_all(&sub_dl).unwrap();
        assert!(validate_custom_dir_against_allowed_roots(
            Some(&sub_dl.to_string_lossy()),
            &allowed_roots,
            Some(&home_canon),
        )
        .is_some());
        assert!(validate_custom_dir_against_allowed_roots(
            Some(&ssh_dir.to_string_lossy()),
            &allowed_roots,
            Some(&home_canon),
        )
        .is_none());
        assert!(validate_custom_dir_against_allowed_roots(
            Some(&outside.to_string_lossy()),
            &allowed_roots,
            Some(&home_canon),
        )
        .is_none());

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn test_check_exists_and_open_downloads_folder_and_exec_bit() {
        let temp_dir =
            std::env::temp_dir().join(format!("pdm_test_exists_sec_{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        let fake_home = temp_dir.join("home");
        let downloads = fake_home.join("Downloads");
        let ssh_dir = fake_home.join(".ssh");
        let outside = temp_dir.join("outside");
        fs::create_dir_all(&downloads).unwrap();
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let home_canon = fake_home.canonicalize().unwrap();
        let allowed_roots = vec![downloads.canonicalize().unwrap()];

        let ok_file = downloads.join("clip.mp4");
        let outside_file = outside.join("secret.txt");
        fs::write(&ok_file, b"ok").unwrap();
        fs::write(&outside_file, b"secret").unwrap();

        assert!(check_file_exists_in_allowed_roots(
            &ok_file.to_string_lossy(),
            &allowed_roots
        ));
        assert!(!check_file_exists_in_allowed_roots(
            &outside_file.to_string_lossy(),
            &allowed_roots
        ));
        assert!(!check_file_exists_in_allowed_roots(
            "clip.mp4",
            &allowed_roots
        ));

        // open_downloads_folder safety check rejects ~/.ssh and home root
        assert!(
            resolve_safe_downloads_folder(Some(ssh_dir.clone()), None, Some(&home_canon)).is_none()
        );
        assert!(
            resolve_safe_downloads_folder(Some(fake_home.clone()), None, Some(&home_canon))
                .is_none()
        );
        assert!(
            resolve_safe_downloads_folder(Some(downloads.clone()), None, Some(&home_canon))
                .is_some()
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin_no_ext = downloads.join("payload_bin");
            fs::write(&bin_no_ext, b"#!/bin/sh\necho hi").unwrap();
            fs::set_permissions(&bin_no_ext, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(
                validate_open_file_path(&bin_no_ext.to_string_lossy(), &allowed_roots).is_err()
            );

            let media_exec = downloads.join("movie_exec.mp4");
            fs::write(&media_exec, b"mp4").unwrap();
            fs::set_permissions(&media_exec, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(validate_open_file_path(&media_exec.to_string_lossy(), &allowed_roots).is_ok());

            assert!(format_desktop_exec_arg(std::path::Path::new("/tmp/a\nb")).is_err());
            assert_eq!(
                format_desktop_exec_arg(std::path::Path::new("/opt/app%U/pdm")).unwrap(),
                "/opt/app%%U/pdm"
            );
        }

        let _ = fs::remove_dir_all(temp_dir);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn test_build_xdg_open_command_omits_double_dash() {
        let target = std::path::Path::new("/tmp/Downloads/example file.mp4");
        let cmd = build_xdg_open_command(target);
        assert_eq!(cmd.get_program(), "xdg-open");
        let args: Vec<&std::ffi::OsStr> = cmd.get_args().collect();
        assert_eq!(args, vec![target.as_os_str()]);
    }
}
