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
    allowed_roots: &[std::path::PathBuf],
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
            || custom_target_dir.map(|d| target == d).unwrap_or(false)
            || allowed_roots.iter().any(|r| r.starts_with(target));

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
    "exe",
    "bat",
    "cmd",
    "com",
    "msi",
    "msix",
    "appx",
    "scr",
    "pif",
    "ps1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "sh",
    "bash",
    "zsh",
    "ksh",
    "csh",
    "desktop",
    "appimage",
    "run",
    "py",
    "rb",
    "pl",
    "php",
    "jar",
    "deb",
    "rpm",
    "dmg",
    "pkg",
    "hta",
    "lnk",
    "reg",
    "msc",
    "cpl",
    "html",
    "htm",
    "svg",
    "command",
    "scpt",
    "iso",
    "img",
    "vhd",
    "vhdx",
    "url",
    "docm",
    "xlsm",
    "pptm",
    "chm",
    "webloc",
    "applescript",
    "flatpakref",
];

fn is_dangerous_magic_bytes(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(b"\x7fELF") {
        return Some("ELF executable");
    }
    if head.starts_with(b"#!") {
        return Some("shebang script");
    }
    if head.starts_with(b"MZ") {
        return Some("Windows PE executable");
    }
    // Trim optional UTF-8 BOM and leading ASCII whitespace before checking [Desktop Entry]
    let trimmed = head.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(head);
    let trimmed = trimmed
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map(|idx| &trimmed[idx..])
        .unwrap_or(&[]);
    if trimmed.starts_with(b"[Desktop Entry]") {
        return Some("desktop entry");
    }
    None
}

fn sniff_file_dangerous_payload(path: &std::path::Path) -> Result<Option<&'static str>, String> {
    use std::io::Read;
    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = open_opts
        .open(path)
        .map_err(|e| format!("Failed to inspect file header: {}", e))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat file header: {}", e))?;
    if !meta.is_file() {
        return Err("Permission denied: Target path is not a regular file".to_string());
    }
    let mut head = [0u8; 64];
    let n = file
        .read(&mut head)
        .map_err(|e| format!("Failed to read file header: {}", e))?;
    Ok(is_dangerous_magic_bytes(&head[..n]))
}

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

fn is_in_app_data_dirs(dir: &std::path::Path, app_dirs: &[std::path::PathBuf]) -> bool {
    app_dirs.iter().any(|d| is_path_inside_dir(dir, d))
}

fn push_unique_allowed_root(
    roots: &mut Vec<std::path::PathBuf>,
    candidate: &std::path::Path,
    home_dir: Option<&std::path::Path>,
    app_dirs: &[std::path::PathBuf],
) {
    if candidate.as_os_str().is_empty() {
        return;
    }
    if let Ok(canon) = candidate.canonicalize() {
        if canon.is_dir()
            && !is_forbidden_download_root(&canon, home_dir)
            && !is_in_app_data_dirs(&canon, app_dirs)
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
    app_dirs: &[std::path::PathBuf],
) -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    for (_key, val) in entries {
        if let Some(candidate) = extract_meta_dir_candidate(val) {
            push_unique_allowed_root(&mut dirs, candidate, home_dir, app_dirs);
        }
    }
    dirs
}

fn collect_configured_routing_dirs(
    category_folders: Option<&Value>,
    folder_rules: Option<&Value>,
    roots: &mut Vec<std::path::PathBuf>,
    home_dir: Option<&std::path::Path>,
    app_dirs: &[std::path::PathBuf],
) {
    if let Some(Value::Object(map)) = category_folders {
        for val in map.values() {
            if let Some(dir_str) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                push_unique_allowed_root(roots, std::path::Path::new(dir_str), home_dir, app_dirs);
            }
        }
    }
    if let Some(Value::Array(rules)) = folder_rules {
        for rule in rules {
            if let Some(dir_str) = rule
                .get("targetDir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                push_unique_allowed_root(roots, std::path::Path::new(dir_str), home_dir, app_dirs);
            }
        }
    }
}

pub(crate) fn validate_download_folder_with_home(
    raw_path: &str,
    home_dir: Option<&std::path::Path>,
    app_dirs: &[std::path::PathBuf],
) -> Result<String, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Folder path cannot be empty.".to_string());
    }
    let canon = std::path::Path::new(trimmed)
        .canonicalize()
        .map_err(|e| format!("Folder does not exist or cannot be accessed: {}", e))?;
    if !canon.is_dir() {
        return Err("Selected path is not a directory.".to_string());
    }
    if is_forbidden_download_root(&canon, home_dir) || is_in_app_data_dirs(&canon, app_dirs) {
        return Err("Selected folder is a protected system or application directory.".to_string());
    }
    Ok(canon.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn validate_download_folder(
    app: tauri::AppHandle,
    path: String,
) -> Result<String, String> {
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|h| h.canonicalize().ok());
    let app_dirs = collect_app_data_dirs(&app);
    tauri::async_runtime::spawn_blocking(move || {
        validate_download_folder_with_home(&path, home_dir.as_deref(), &app_dirs)
    })
    .await
    .map_err(|e| format!("Folder validation task failed: {}", e))?
}

fn resolve_allowed_download_roots_from_parts(
    download_dir: Option<&std::path::Path>,
    configured_dir: Option<&std::path::Path>,
    category_folders: Option<&Value>,
    folder_rules: Option<&Value>,
    meta_entries: &[(String, Value)],
    home_dir: Option<&std::path::Path>,
    app_dirs: &[std::path::PathBuf],
) -> Vec<std::path::PathBuf> {
    let mut roots = Vec::new();
    if let Some(dd) = download_dir {
        push_unique_allowed_root(&mut roots, dd, home_dir, app_dirs);
    }
    if let Some(cd) = configured_dir {
        push_unique_allowed_root(&mut roots, cd, home_dir, app_dirs);
    }
    collect_configured_routing_dirs(
        category_folders,
        folder_rules,
        &mut roots,
        home_dir,
        app_dirs,
    );
    for dir in collect_persisted_meta_dirs(meta_entries, home_dir, app_dirs) {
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
    let app_dirs = collect_app_data_dirs(app);
    let download_dir = app.path().download_dir().ok();
    let (configured_dir, category_folders, folder_rules) = app
        .store("settings.json")
        .ok()
        .map(|store| {
            let cd = store.get("defaultDownloadDir").and_then(|v| {
                v.as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(std::path::PathBuf::from)
            });
            let cf = store.get("categoryFolders");
            let fr = store.get("folderRules");
            (cd, cf, fr)
        })
        .unwrap_or((None, None, None));
    let meta_entries = app
        .store("download-meta.json")
        .ok()
        .map(|store| store.entries())
        .unwrap_or_default();

    resolve_allowed_download_roots_from_parts(
        download_dir.as_deref(),
        configured_dir.as_deref(),
        category_folders.as_ref(),
        folder_rules.as_ref(),
        &meta_entries,
        home_dir.as_deref(),
        &app_dirs,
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

    if let Some(kind) = sniff_file_dangerous_payload(&canonical)? {
        return Err(format!(
            "Permission denied: Refusing to open file containing {} payload",
            kind
        ));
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
        .find(|r| target == r.as_path())
        .or_else(|| allowed_roots.iter().find(|r| target.starts_with(r)))
        .map(|r| r.as_path());
    let effective_custom_dir = safe_custom_dir.as_deref().or(matched_allowed_root);

    validate_and_delete_path(
        &target,
        download_dir.as_deref(),
        app_data_dir.as_deref(),
        safe_configured_dir.as_deref(), // agyis: no-mutant
        effective_custom_dir,           // agyis: no-mutant
        &allowed_roots,
        home_dir.as_deref(),
    )
}

const ALLOWED_SIDECAR_MEDIA_EXTS: &[&str] = &[
    "mp4", "webm", "m4a", "mkv", "aac", "opus", "ogg", "flac", "mp3", "wav", "ts", "m4s", "mov",
    "avi", "flv", "3gp", "m4v", "ogv",
];

const ALLOWED_SIDECAR_TEMP_EXTS: &[&str] = &["part", "ytdl", "temp"];

fn is_part_frag_part(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    lower
        .strip_prefix("part-frag")
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

fn is_part_frag_suffix(suffix: &str) -> bool {
    if suffix.is_empty() {
        return false;
    }
    let mut parts = suffix.split('.');
    let Some(first) = parts.next() else {
        return false;
    };
    if !is_part_frag_part(first) {
        return false;
    }
    parts.all(|p| {
        let lower = p.to_ascii_lowercase();
        !lower.is_empty() && ALLOWED_SIDECAR_TEMP_EXTS.contains(&lower.as_str())
    })
}

fn is_allowed_sidecar_fragment_suffix(suffix: &str) -> bool {
    if suffix.is_empty() {
        return false;
    }
    let mut parts = suffix.split('.');
    let Some(media_ext) = parts.next() else {
        return false;
    };
    let media_lower = media_ext.to_ascii_lowercase();
    if media_lower.is_empty() || !ALLOWED_SIDECAR_MEDIA_EXTS.contains(&media_lower.as_str()) {
        return false;
    }
    parts.all(|part| {
        let lower = part.to_ascii_lowercase();
        !lower.is_empty()
            && (ALLOWED_SIDECAR_TEMP_EXTS.contains(&lower.as_str()) || is_part_frag_part(&lower))
    })
}

fn is_matching_sidecar_fragment(entry_name: &str, file_name: &str, stem: &str) -> bool {
    if entry_name == file_name {
        return true;
    }
    if entry_name == format!("{}.part", file_name) || entry_name == format!("{}.ytdl", file_name) {
        return true;
    }
    if entry_name
        .strip_prefix(&format!("{}.", file_name))
        .is_some_and(is_part_frag_suffix)
    {
        return true;
    }
    if !stem.is_empty() {
        if entry_name
            .strip_prefix(&format!("{}.", stem))
            .is_some_and(is_part_frag_suffix)
        {
            return true;
        }
        let prefix = format!("{}.f", stem);
        if let Some(rest) = entry_name.strip_prefix(&prefix) {
            let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits_len > 0 && rest.as_bytes().get(digits_len) == Some(&b'.') {
                return is_allowed_sidecar_fragment_suffix(&rest[digits_len + 1..]);
            }
        }
    }
    false
}

pub(crate) fn delete_sidecar_fragments_in_roots(
    raw_path: &str,
    allowed_roots: &[std::path::PathBuf],
    home_dir: Option<&std::path::Path>,
) -> Result<usize, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid target path".to_string());
    }
    let p = std::path::Path::new(trimmed);
    if !p.is_absolute() {
        return Err("Permission denied: Target path must be absolute".to_string());
    }
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Permission denied: Target path must not contain '..'".to_string());
    }

    let parent = p
        .parent()
        .ok_or_else(|| "Target path must have a parent directory".to_string())?;
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Target path is missing filename".to_string())?;
    if file_name.is_empty()
        || file_name == "."
        || file_name == ".."
        || file_name.contains('/')
        || file_name.contains('\\')
    {
        return Err("Invalid target filename".to_string());
    }

    let canon_parent = match std::fs::canonicalize(parent) {
        Ok(cp) => cp,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(format!("Failed to resolve parent directory: {}", e)),
    };
    if !canon_parent.is_dir()
        || is_forbidden_download_root(&canon_parent, home_dir)
        || !allowed_roots
            .iter()
            .any(|root| canon_parent == *root || canon_parent.starts_with(root))
    {
        return Err(
            "Permission denied: Target directory is outside allowed download directories"
                .to_string(),
        );
    }

    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(file_name);

    let entries = std::fs::read_dir(&canon_parent)
        .map_err(|e| format!("Failed to read target directory: {}", e))?;

    let mut deleted = 0usize;
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let Some(entry_name) = entry_path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_matching_sidecar_fragment(entry_name, file_name, stem) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&entry_path) else {
            continue;
        };
        // Reject symlinks and non-regular files to stay strictly inside the canonical parent dir.
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            continue;
        }
        if safe_remove_file(&entry_path).is_ok() {
            deleted += 1;
        }
    }

    Ok(deleted)
}

#[tauri::command]
pub fn delete_sidecar_fragments(
    app: tauri::AppHandle,
    path: String,
    custom_dir: Option<String>,
) -> Result<usize, String> {
    if path.trim().is_empty() {
        return Ok(0);
    }
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|h| h.canonicalize().ok());
    let mut allowed_roots = resolve_allowed_download_roots(&app);
    if let Some(safe_custom) = validate_custom_dir_against_allowed_roots(
        custom_dir.as_deref(),
        &allowed_roots,
        home_dir.as_deref(),
    ) {
        if !allowed_roots.contains(&safe_custom) {
            allowed_roots.push(safe_custom);
        }
    }
    delete_sidecar_fragments_in_roots(&path, &allowed_roots, home_dir.as_deref())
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

pub const MAX_QUEUE_FILE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct QueueFileContent {
    pub name: String,
    pub content: String,
}

fn normalize_queue_format(format: &str) -> Result<&'static str, String> {
    match format.trim().to_ascii_lowercase().as_str() {
        "txt" => Ok("txt"),
        "json" => Ok("json"),
        _ => Err("Unsupported queue format. Expected 'txt' or 'json'.".to_string()),
    }
}

fn validate_queue_file_extension(
    path: &std::path::Path,
    expected_ext: Option<&str>,
) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or_else(|| "Queue file must have a .txt or .json extension.".to_string())?;
    if ext != "txt" && ext != "json" {
        return Err("Queue file must have a .txt or .json extension.".to_string());
    }
    if let Some(expected) = expected_ext {
        if ext != expected {
            return Err(format!("Queue file extension must be .{}.", expected));
        }
    }
    Ok(ext)
}

fn is_path_inside_dir(path: &std::path::Path, dir: &std::path::Path) -> bool {
    let canon_dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    path == canon_dir || path.starts_with(&canon_dir)
}

pub(crate) fn collect_app_data_dirs(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    for candidate in [
        app.path().app_local_data_dir().ok(),
        app.path().app_config_dir().ok(),
        app.path().app_data_dir().ok(),
    ]
    .into_iter()
    .flatten()
    {
        if !dirs.contains(&candidate) {
            dirs.push(candidate);
        }
    }
    dirs
}

fn is_direct_home_dir(dir: &std::path::Path, home_dir: Option<&std::path::Path>) -> bool {
    if let Some(h) = home_dir {
        if dir == h {
            return true;
        }
    }
    if let Some(home_env) = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .and_then(|h| std::path::PathBuf::from(h).canonicalize().ok())
    {
        if dir == home_env {
            return true;
        }
    }
    false
}

fn validate_queue_file_path(
    path: &std::path::Path,
    expected_ext: Option<&str>,
    app_dirs: &[std::path::PathBuf],
    home_dir: Option<&std::path::Path>,
) -> Result<std::path::PathBuf, String> {
    let raw = path.as_os_str().to_string_lossy();
    if raw.trim().is_empty() || raw.chars().any(|c| c.is_control()) {
        return Err("Invalid queue file path.".to_string());
    }
    if !path.is_absolute() {
        return Err("Queue file path must be absolute.".to_string());
    }
    let file_name = path
        .file_name()
        .ok_or_else(|| "Queue file path must point to a file.".to_string())?;
    validate_queue_file_extension(path, expected_ext)?;

    // Reject symlinks directly without following them.
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to access symbolic link for queue file.".to_string());
        }
        if !meta.file_type().is_file() {
            return Err("Queue file path must refer to a regular file.".to_string());
        }
    }

    let parent = path
        .parent()
        .ok_or_else(|| "Queue file path has no parent directory.".to_string())?;
    let canon_parent = parent
        .canonicalize()
        .map_err(|e| format!("Failed to resolve queue file directory: {}", e))?;

    let is_home_root = is_direct_home_dir(&canon_parent, home_dir);
    if !is_home_root && is_forbidden_download_root(&canon_parent, home_dir) {
        return Err(
            "Refusing to access queue file inside a restricted system directory.".to_string(),
        );
    }
    for app_dir in app_dirs {
        if is_path_inside_dir(&canon_parent, app_dir) || is_path_inside_dir(path, app_dir) {
            return Err(
                "Refusing to access queue file inside application data directory.".to_string(),
            );
        }
    }

    let safe_path = canon_parent.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&safe_path) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to access symbolic link for queue file.".to_string());
        }
        if !meta.file_type().is_file() {
            return Err("Queue file path must refer to a regular file.".to_string());
        }
    }
    if safe_path.exists() {
        let canon_file = safe_path
            .canonicalize()
            .map_err(|e| format!("Failed to resolve queue file path: {}", e))?;
        if is_forbidden_download_root(&canon_file, home_dir) {
            return Err("Refusing to access queue file at a restricted path.".to_string());
        }
        for app_dir in app_dirs {
            if is_path_inside_dir(&canon_file, app_dir) {
                return Err(
                    "Refusing to access queue file inside application data directory.".to_string(),
                );
            }
        }
    }

    Ok(safe_path)
}

fn read_bounded_queue_file(
    path: &std::path::Path,
    app_dirs: &[std::path::PathBuf],
    home_dir: Option<&std::path::Path>,
) -> Result<QueueFileContent, String> {
    use std::io::Read;

    let safe_path = validate_queue_file_path(path, None, app_dirs, home_dir)?;

    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW);
    }

    let file = open_opts
        .open(&safe_path)
        .map_err(|e| format!("Failed to open queue file: {}", e))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to inspect queue file: {}", e))?;
    if !meta.file_type().is_file() {
        return Err("Selected queue path is not a regular file.".to_string());
    }
    if meta.len() > MAX_QUEUE_FILE_BYTES as u64 {
        return Err("Queue file exceeds maximum allowed size of 2 MB.".to_string());
    }

    let mut buf = Vec::new();
    file.take((MAX_QUEUE_FILE_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read queue file: {}", e))?;
    if buf.len() > MAX_QUEUE_FILE_BYTES {
        return Err("Queue file exceeds maximum allowed size of 2 MB.".to_string());
    }

    let content =
        String::from_utf8(buf).map_err(|_| "Queue file must be valid UTF-8 text.".to_string())?;
    let name = safe_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("queue")
        .to_string();

    Ok(QueueFileContent { name, content })
}

fn write_bounded_queue_file(
    path: &std::path::Path,
    content: &str,
    format: &str,
    app_dirs: &[std::path::PathBuf],
    home_dir: Option<&std::path::Path>,
) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    let fmt = normalize_queue_format(format)?;
    if content.len() > MAX_QUEUE_FILE_BYTES {
        return Err("Queue export exceeds maximum allowed size of 2 MB.".to_string());
    }

    let safe_path = validate_queue_file_path(path, Some(fmt), app_dirs, home_dir)?;

    let parent = safe_path
        .parent()
        .ok_or_else(|| "Queue export path has no parent directory.".to_string())?;
    let tmp_name = format!(
        ".pdm-queue-{}-{}.tmp",
        std::process::id(),
        TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let tmp_path = parent.join(tmp_name);

    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }

    let write_res = (|| -> Result<(), String> {
        let mut file = open_opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temporary export file: {}", e))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("Failed to write queue export file: {}", e))?;
        file.flush()
            .map_err(|e| format!("Failed to flush queue export file: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync queue export file: {}", e))?;
        drop(file);

        // Re-check destination is not a symlink immediately before rename.
        if let Ok(meta) = std::fs::symlink_metadata(&safe_path) {
            if meta.file_type().is_symlink() {
                return Err("Refusing to overwrite a symbolic link.".to_string());
            }
            if !meta.file_type().is_file() {
                return Err("Queue export destination is not a regular file.".to_string());
            }
        }

        std::fs::rename(&tmp_path, &safe_path)
            .map_err(|e| format!("Failed to finalize queue export file: {}", e))?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

fn ensure_queue_export_extension(mut path: std::path::PathBuf, fmt: &str) -> std::path::PathBuf {
    if path.extension().is_none() {
        path.set_extension(fmt);
    }
    path
}

#[tauri::command]
pub async fn import_queue_file(app: tauri::AppHandle) -> Result<Option<QueueFileContent>, String> {
    use tauri_plugin_dialog::DialogExt;

    let app_dirs = collect_app_data_dirs(&app);
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|p| p.canonicalize().ok());

    tauri::async_runtime::spawn_blocking(move || {
        let Some(picked) = app
            .dialog()
            .file()
            .set_title("Import Download Queue")
            .add_filter("Queue files", &["txt", "json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };

        let path = picked
            .into_path()
            .map_err(|e| format!("Invalid selected queue file path: {}", e))?;
        read_bounded_queue_file(&path, &app_dirs, home_dir.as_deref()).map(Some)
    })
    .await
    .map_err(|e| format!("Queue import task failed: {}", e))?
}

#[tauri::command]
pub async fn export_queue_file(
    app: tauri::AppHandle,
    content: String,
    format: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;

    let fmt = normalize_queue_format(&format)?;
    if content.len() > MAX_QUEUE_FILE_BYTES {
        return Err("Queue export exceeds maximum allowed size of 2 MB.".to_string());
    }

    let app_dirs = collect_app_data_dirs(&app);
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .and_then(|p| p.canonicalize().ok());

    tauri::async_runtime::spawn_blocking(move || {
        let default_name = if fmt == "json" {
            "pdm-queue.json"
        } else {
            "pdm-queue.txt"
        };
        let label = if fmt == "json" {
            "JSON queue file"
        } else {
            "Text URL list"
        };

        let Some(picked) = app
            .dialog()
            .file()
            .set_title("Export Download Queue")
            .set_file_name(default_name)
            .add_filter(label, &[fmt])
            .blocking_save_file()
        else {
            return Ok(false);
        };

        let raw_path = picked
            .into_path()
            .map_err(|e| format!("Invalid queue export destination path: {}", e))?;
        let target_path = ensure_queue_export_extension(raw_path, fmt);
        write_bounded_queue_file(&target_path, &content, fmt, &app_dirs, home_dir.as_deref())?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("Queue export task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_dangerous_magic_bytes_and_expanded_blocked_extensions() {
        assert_eq!(
            is_dangerous_magic_bytes(b"\x7fELF\x02\x01"),
            Some("ELF executable")
        );
        assert_eq!(
            is_dangerous_magic_bytes(b"#!/bin/sh\n"),
            Some("shebang script")
        );
        assert_eq!(
            is_dangerous_magic_bytes(b"MZ\x90\x00"),
            Some("Windows PE executable")
        );
        assert_eq!(
            is_dangerous_magic_bytes(b"\xEF\xBB\xBF\n  [Desktop Entry]\n"),
            Some("desktop entry")
        );
        assert_eq!(is_dangerous_magic_bytes(b"%PDF-1.7\n"), None);
        assert_eq!(is_dangerous_magic_bytes(b"\x89PNG\r\n\x1a\n"), None);

        for ext in [
            "iso",
            "img",
            "vhd",
            "vhdx",
            "url",
            "docm",
            "xlsm",
            "pptm",
            "msix",
            "appx",
            "chm",
            "webloc",
            "applescript",
            "flatpakref",
        ] {
            assert!(
                BLOCKED_OPEN_EXTENSIONS.contains(&ext),
                "expected '.{}' to be in BLOCKED_OPEN_EXTENSIONS",
                ext
            );
        }
    }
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

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), &[], None);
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

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), &[], None);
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

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), &[], None);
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

        let res = validate_and_delete_path(&target, None, None, None, Some(&allowed), &[], None);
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
            &[],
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
            &[],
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
            None,
            None,
            &meta_entries,
            Some(&home_canon),
            &[],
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

    struct TempTestDir(std::path::PathBuf);

    impl TempTestDir {
        fn new(label: &str) -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "pdm_queue_test_{}_{}_{}",
                label,
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn test_queue_file_import_export_valid_roundtrip() {
        let tmp = TempTestDir::new("roundtrip");
        let home = tmp.0.join("home");
        let app_data = tmp.0.join("app_data");
        let docs = home.join("Documents");
        fs::create_dir_all(&docs).unwrap();
        fs::create_dir_all(&app_data).unwrap();
        let home_canon = home.canonicalize().unwrap();
        let app_dirs = vec![app_data.clone()];

        let txt_path = docs.join("links.TXT");
        write_bounded_queue_file(
            &txt_path,
            "https://example.com/a.zip\n",
            "txt",
            &app_dirs,
            Some(&home_canon),
        )
        .unwrap();
        let loaded_txt = read_bounded_queue_file(&txt_path, &app_dirs, Some(&home_canon)).unwrap();
        assert_eq!(loaded_txt.name, "links.TXT");
        assert_eq!(loaded_txt.content, "https://example.com/a.zip\n");

        let json_path = ensure_queue_export_extension(docs.join("queue"), "json");
        assert_eq!(json_path.extension().and_then(|e| e.to_str()), Some("json"));
        let json_payload = r#"{"version":1,"items":[{"url":"https://example.com/b.bin"}]}"#;
        write_bounded_queue_file(
            &json_path,
            json_payload,
            "JSON",
            &app_dirs,
            Some(&home_canon),
        )
        .unwrap();
        let loaded_json =
            read_bounded_queue_file(&json_path, &app_dirs, Some(&home_canon)).unwrap();
        assert_eq!(loaded_json.name, "queue.json");
        assert_eq!(loaded_json.content, json_payload);
    }

    #[test]
    fn test_queue_file_allows_direct_home_and_returns_canonical_path() {
        let tmp = TempTestDir::new("home_direct");
        let home = tmp.0.join("home");
        fs::create_dir_all(&home).unwrap();
        let home_canon = home.canonicalize().unwrap();

        let direct_home_file = home_canon.join("pdm-queue.json");
        let validated =
            validate_queue_file_path(&direct_home_file, Some("json"), &[], Some(&home_canon))
                .unwrap();
        assert_eq!(validated, direct_home_file);

        let payload = r#"{"version":1,"items":[]}"#;
        write_bounded_queue_file(&direct_home_file, payload, "json", &[], Some(&home_canon))
            .unwrap();
        let loaded = read_bounded_queue_file(&direct_home_file, &[], Some(&home_canon)).unwrap();
        assert_eq!(loaded.name, "pdm-queue.json");
        assert_eq!(loaded.content, payload);

        #[cfg(unix)]
        {
            let etc_file = std::path::Path::new("/etc/pdm-queue.json");
            assert!(
                validate_queue_file_path(etc_file, Some("json"), &[], Some(&home_canon)).is_err()
            );
        }
    }

    #[test]
    fn test_queue_file_rejects_bad_extensions_formats_and_size_caps() {
        let tmp = TempTestDir::new("limits");
        let docs = tmp.0.join("docs");
        fs::create_dir_all(&docs).unwrap();

        let bad_ext = docs.join("links.sh");
        fs::write(&bad_ext, "echo hi").unwrap();
        assert!(read_bounded_queue_file(&bad_ext, &[], None).is_err());
        assert!(write_bounded_queue_file(&bad_ext, "x", "txt", &[], None).is_err());
        assert!(write_bounded_queue_file(&docs.join("a.txt"), "x", "xml", &[], None).is_err());

        let oversized_path = docs.join("big.txt");
        let oversized = "a".repeat(MAX_QUEUE_FILE_BYTES + 1);
        assert!(write_bounded_queue_file(&oversized_path, &oversized, "txt", &[], None).is_err());
        assert!(!oversized_path.exists());

        fs::write(&oversized_path, oversized.as_bytes()).unwrap();
        assert!(read_bounded_queue_file(&oversized_path, &[], None).is_err());

        let invalid_utf8 = docs.join("bad_utf8.txt");
        fs::write(&invalid_utf8, [0xff_u8, 0xfe_u8]).unwrap();
        assert!(read_bounded_queue_file(&invalid_utf8, &[], None).is_err());
    }

    #[test]
    fn test_queue_file_rejects_all_app_dirs_and_forbidden_roots() {
        let tmp = TempTestDir::new("roots");
        let home = tmp.0.join("home");
        let app_local = home.join("app_local_data");
        let app_config = home.join("app_config");
        let app_roaming = home.join("app_roaming_data");
        let ssh_dir = home.join(".ssh");
        fs::create_dir_all(&app_local).unwrap();
        fs::create_dir_all(&app_config).unwrap();
        fs::create_dir_all(&app_roaming).unwrap();
        fs::create_dir_all(&ssh_dir).unwrap();
        let home_canon = home.canonicalize().unwrap();
        let app_dirs = vec![app_local.clone(), app_config.clone(), app_roaming.clone()];

        for blocked_dir in [&app_local, &app_config, &app_roaming, &ssh_dir] {
            let file_path = blocked_dir.join("queue.json");
            fs::write(&file_path, "{}").unwrap();
            assert!(
                read_bounded_queue_file(&file_path, &app_dirs, Some(&home_canon)).is_err(),
                "expected read to be blocked inside {:?}",
                blocked_dir
            );
            assert!(
                write_bounded_queue_file(&file_path, "{}", "json", &app_dirs, Some(&home_canon))
                    .is_err(),
                "expected write to be blocked inside {:?}",
                blocked_dir
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_queue_file_rejects_symlinks_on_import_and_export() {
        use std::os::unix::fs::symlink;

        let tmp = TempTestDir::new("symlink");
        let target = tmp.0.join("real.txt");
        let link = tmp.0.join("link.txt");
        fs::write(&target, "https://example.com/secret").unwrap();
        symlink(&target, &link).unwrap();

        assert!(read_bounded_queue_file(&link, &[], None).is_err());
        assert!(write_bounded_queue_file(&link, "overwrite", "txt", &[], None).is_err());
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "https://example.com/secret"
        );
    }

    #[test]
    fn test_delete_sidecar_fragments_same_dir_and_root_boundaries() {
        let tmp = TempTestDir::new("fragments");
        let dl_dir = tmp.0.join("downloads");
        let outside_dir = tmp.0.join("outside");
        fs::create_dir_all(&dl_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        let dl_canon = dl_dir.canonicalize().unwrap();

        let main_file = dl_dir.join("movie.mp4");
        let part_file = dl_dir.join("movie.mp4.part");
        let ytdl_file = dl_dir.join("movie.mp4.ytdl");
        let frag_file = dl_dir.join("movie.part-Frag42");
        let fmt_file = dl_dir.join("movie.f137.mp4");
        let fmt_part = dl_dir.join("movie.f140.m4a.part");
        let unrelated = dl_dir.join("other.mp4");
        let outside_target = outside_dir.join("movie.mp4");

        for f in [
            &main_file,
            &part_file,
            &ytdl_file,
            &frag_file,
            &fmt_file,
            &fmt_part,
            &unrelated,
            &outside_target,
        ] {
            fs::write(f, "data").unwrap();
        }

        // Outside root must be rejected
        assert!(delete_sidecar_fragments_in_roots(
            outside_target.to_str().unwrap(),
            std::slice::from_ref(&dl_canon),
            None
        )
        .is_err());
        assert!(outside_target.exists());

        // Parent traversal must be rejected
        let traversal = dl_dir.join("..").join("outside").join("movie.mp4");
        assert!(delete_sidecar_fragments_in_roots(
            traversal.to_str().unwrap(),
            std::slice::from_ref(&dl_canon),
            None
        )
        .is_err());

        // Valid same-dir cleanup deletes only matching fragments
        let deleted = delete_sidecar_fragments_in_roots(
            main_file.to_str().unwrap(),
            std::slice::from_ref(&dl_canon),
            None,
        )
        .unwrap();
        assert_eq!(deleted, 6);
        assert!(!main_file.exists());
        assert!(!part_file.exists());
        assert!(!ytdl_file.exists());
        assert!(!frag_file.exists());
        assert!(!fmt_file.exists());
        assert!(!fmt_part.exists());
        assert!(unrelated.exists());
    }

    #[test]
    fn test_is_matching_sidecar_fragment_restricts_extensions() {
        // Non-media user files with .f<digits>.<ext> must NOT be matched
        assert!(!is_matching_sidecar_fragment(
            "report.f2024.docx",
            "report.pdf",
            "report"
        ));
        assert!(!is_matching_sidecar_fragment(
            "report.f2024.json",
            "report.pdf",
            "report"
        ));
        assert!(!is_matching_sidecar_fragment(
            "report.f1.zip",
            "report.pdf",
            "report"
        ));
        assert!(!is_matching_sidecar_fragment(
            "frame.f1.png",
            "frame.mp4",
            "frame"
        ));
        assert!(!is_matching_sidecar_fragment(
            "video.f137.mp4.bak",
            "video.mp4",
            "video"
        ));
        assert!(!is_matching_sidecar_fragment(
            "video.mp4.part-Frag",
            "video.mp4",
            "video"
        ));
        assert!(!is_matching_sidecar_fragment(
            "video.mp4.part-FragX",
            "video.mp4",
            "video"
        ));
        assert!(!is_matching_sidecar_fragment(
            "video.part-FragBackup.docx",
            "video.mp4",
            "video"
        ));
        assert!(!is_matching_sidecar_fragment(
            "video.f137.mp4.part-FragX",
            "video.mp4",
            "video"
        ));

        // Known yt-dlp media + temp extensions MUST match
        assert!(is_matching_sidecar_fragment(
            "video.f137.mp4",
            "video.mp4",
            "video"
        ));
        assert!(is_matching_sidecar_fragment(
            "video.f251.webm",
            "video.mp4",
            "video"
        ));
        assert!(is_matching_sidecar_fragment(
            "video.f140.m4a.part",
            "video.mp4",
            "video"
        ));
        assert!(is_matching_sidecar_fragment(
            "video.f140.M4A.PART",
            "video.mp4",
            "video"
        ));
        assert!(is_matching_sidecar_fragment(
            "video.f137.mp4.part-Frag1",
            "video.mp4",
            "video"
        ));
        assert!(is_matching_sidecar_fragment(
            "video.f137.mp4.part-Frag1.part",
            "video.mp4",
            "video"
        ));
        assert!(is_matching_sidecar_fragment(
            "video.mp4.part-Frag12",
            "video.mp4",
            "video"
        ));
    }

    #[test]
    fn test_resolve_allowed_roots_includes_category_and_rule_dirs_and_rejects_forbidden() {
        let tmp = TempTestDir::new("routing_roots");
        let home = tmp.0.join("home");
        let downloads = home.join("Downloads");
        let work = downloads.join("Work");
        let videos = work.join("Videos");
        let archives = tmp.0.join("Archives");
        let rule_dir = tmp.0.join("RuleTarget");
        let ssh_dir = home.join(".ssh");
        let app_data = home.join("AppData").join("Local").join("PDM");
        fs::create_dir_all(&videos).unwrap();
        fs::create_dir_all(&archives).unwrap();
        fs::create_dir_all(&rule_dir).unwrap();
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::create_dir_all(&app_data).unwrap();
        let home_canon = home.canonicalize().unwrap();
        let dl_canon = downloads.canonicalize().unwrap();
        let work_canon = work.canonicalize().unwrap();
        let videos_canon = videos.canonicalize().unwrap();
        let archives_canon = archives.canonicalize().unwrap();
        let rule_canon = rule_dir.canonicalize().unwrap();
        let ssh_canon = ssh_dir.canonicalize().unwrap();
        let app_data_canon = app_data.canonicalize().unwrap();
        let app_dirs = vec![app_data_canon.clone()];

        let category_folders = serde_json::json!({
            "media": videos,
            "archives": archives,
            "software": ssh_dir,
            "documents": app_data,
            "other": "",
        });
        let folder_rules = serde_json::json!([
            { "id": "r1", "matchType": "domain", "pattern": "example.com", "targetDir": rule_dir, "enabled": true },
            { "id": "r2", "matchType": "extension", "pattern": "key", "targetDir": ssh_dir, "enabled": true },
            { "id": "r3", "matchType": "extension", "pattern": "bin", "targetDir": tmp.0.join("missing_dir"), "enabled": true },
            { "id": "r4", "matchType": "extension", "pattern": "cfg", "targetDir": app_data, "enabled": true }
        ]);

        let allowed_roots = resolve_allowed_download_roots_from_parts(
            Some(&downloads),
            None,
            Some(&category_folders),
            Some(&folder_rules),
            &[],
            Some(&home_canon),
            &app_dirs,
        );

        assert!(allowed_roots.contains(&dl_canon));
        assert!(allowed_roots.contains(&videos_canon));
        assert!(allowed_roots.contains(&archives_canon));
        assert!(allowed_roots.contains(&rule_canon));
        assert!(!allowed_roots.contains(&ssh_canon));
        assert!(!allowed_roots.contains(&app_data_canon));

        // Subfolder root guard: deleting ~/Downloads/Work/Videos must be rejected
        let res = validate_and_delete_path(
            &videos_canon,
            Some(&dl_canon),
            None,
            None,
            Some(&dl_canon),
            &allowed_roots,
            Some(&home_canon),
        );
        assert!(res.is_err());
        assert!(res
            .unwrap_err()
            .contains("Cannot remove root download directory"));
        assert!(videos_canon.exists());

        // Intermediate ancestor guard: deleting ~/Downloads/Work must also be rejected
        let ancestor_res = validate_and_delete_path(
            &work_canon,
            Some(&dl_canon),
            None,
            None,
            Some(&dl_canon),
            &allowed_roots,
            Some(&home_canon),
        );
        assert!(ancestor_res.is_err());
        assert!(ancestor_res
            .unwrap_err()
            .contains("Cannot remove root download directory"));
        assert!(work_canon.exists());
    }

    #[test]
    fn test_validate_download_folder_command_helper() {
        let tmp = TempTestDir::new("validate_dl_folder");
        let home = tmp.0.join("home");
        let valid_dir = home.join("Downloads").join("Media");
        let ssh_dir = home.join(".ssh");
        let app_config_dir = home.join("AppConfig").join("PDM");
        let app_config_sub = app_config_dir.join("nested");
        let regular_file = tmp.0.join("not_a_dir.txt");
        fs::create_dir_all(&valid_dir).unwrap();
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::create_dir_all(&app_config_sub).unwrap();
        fs::write(&regular_file, "hello").unwrap();
        let home_canon = home.canonicalize().unwrap();
        let app_dirs = vec![app_config_dir.canonicalize().unwrap()];

        assert!(validate_download_folder_with_home("", Some(&home_canon), &app_dirs).is_err());
        assert!(validate_download_folder_with_home(
            tmp.0.join("does_not_exist").to_str().unwrap(),
            Some(&home_canon),
            &app_dirs
        )
        .is_err());
        assert!(validate_download_folder_with_home(
            regular_file.to_str().unwrap(),
            Some(&home_canon),
            &app_dirs
        )
        .is_err());
        assert!(validate_download_folder_with_home(
            ssh_dir.to_str().unwrap(),
            Some(&home_canon),
            &app_dirs
        )
        .is_err());
        assert!(validate_download_folder_with_home(
            home.to_str().unwrap(),
            Some(&home_canon),
            &app_dirs
        )
        .is_err());
        assert!(validate_download_folder_with_home(
            app_config_dir.to_str().unwrap(),
            Some(&home_canon),
            &app_dirs
        )
        .is_err());
        assert!(validate_download_folder_with_home(
            app_config_sub.to_str().unwrap(),
            Some(&home_canon),
            &app_dirs
        )
        .is_err());

        let validated = validate_download_folder_with_home(
            valid_dir.to_str().unwrap(),
            Some(&home_canon),
            &app_dirs,
        )
        .unwrap();
        assert_eq!(
            validated,
            valid_dir.canonicalize().unwrap().to_string_lossy()
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let evil_link = tmp.0.join("link_to_ssh");
            symlink(&ssh_dir, &evil_link).unwrap();
            assert!(validate_download_folder_with_home(
                evil_link.to_str().unwrap(),
                Some(&home_canon),
                &app_dirs
            )
            .is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_delete_sidecar_fragments_skips_symlinks() {
        use std::os::unix::fs::symlink;

        let tmp = TempTestDir::new("fragments_symlink");
        let dl_dir = tmp.0.join("downloads");
        let outside_dir = tmp.0.join("outside");
        fs::create_dir_all(&dl_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        let dl_canon = dl_dir.canonicalize().unwrap();

        let outside_secret = outside_dir.join("secret.txt");
        fs::write(&outside_secret, "keep").unwrap();
        let symlink_part = dl_dir.join("clip.mp4.part");
        symlink(&outside_secret, &symlink_part).unwrap();

        let deleted = delete_sidecar_fragments_in_roots(
            dl_dir.join("clip.mp4").to_str().unwrap(),
            &[dl_canon],
            None,
        )
        .unwrap();
        assert_eq!(deleted, 0);
        assert!(symlink_part.symlink_metadata().is_ok());
        assert!(outside_secret.exists());
    }
}
