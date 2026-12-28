use std::fs;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_shell::ShellExt;

use crate::bridge::{ensure_file_mode_0600, write_secure_file_0600};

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

pub(crate) fn start_aria2_daemon(
    app: &tauri::AppHandle,
    error_state: &Aria2ErrorState,
    secret_token: &str,
    conf_cleanup: &Arc<std::sync::Mutex<Option<std::path::PathBuf>>>,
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

    let port_arg = format!("--rpc-listen-port={}", aria2_port);

    let dir_arg = app
        .path()
        .download_dir()
        .ok()
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| format!("--dir={}", d.to_string_lossy()));

    let app_local_data_dir = app.path().app_local_data_dir().map_err(|err| {
        log::error!("Failed to resolve app_local_data_dir: {}", err);
        std::io::Error::other(err.to_string())
    })?;
    if !app_local_data_dir.exists() {
        fs::create_dir_all(&app_local_data_dir).map_err(|err| {
            log::error!(
                "Failed to create app_local_data_dir '{}': {}",
                app_local_data_dir.display(),
                err
            );
            err
        })?;
    }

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
        ensure_file_mode_0600(&session_file);
    }
    let session_arg = format!("--save-session={}", session_file.to_string_lossy());
    let input_file_arg = format!("--input-file={}", session_file.to_string_lossy());

    // Keep rpc-secret off process argv by writing it to a 0600 temp conf file.
    let current_pid = std::process::id();
    cleanup_stale_aria2_rpc_confs(&app_local_data_dir, current_pid);
    let rpc_conf_path = app_local_data_dir.join(format!("aria2-rpc-{}.conf", current_pid));
    let conf_contents = format!("rpc-secret={}\n", secret_token);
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
    let conf_arg = format!("--conf-path={}", rpc_conf_path.to_string_lossy());

    let stop_with_process_arg = format!("--stop-with-process={}", current_pid);

    let mut aria2_args: Vec<&str> = vec![
        "--enable-rpc",
        "--rpc-listen-all=false",
        &port_arg,
        "--check-certificate=true",
        "--file-allocation=falloc",
        "--save-session-interval=10",
        "--continue=true",
        "--split=32",
        "--max-connection-per-server=16",
        "--min-split-size=1M",
        "--disk-cache=64M",
        "--piece-length=1M",
        "--stream-piece-selector=inorder",
        &stop_with_process_arg,
        &session_arg,
        &input_file_arg,
        &conf_arg,
        "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    ];
    if let Some(ref d) = dir_arg {
        aria2_args.push(d.as_str());
    }

    // Try bundled pdm-aria2c sidecar only when present and non-empty; otherwise use system aria2c directly.
    let final_spawn = if crate::sidecars::has_usable_sidecar("pdm-aria2c") {
        let sidecar_spawn = app
            .shell()
            .sidecar("pdm-aria2c")
            .and_then(|cmd| cmd.args(aria2_args.clone()).spawn());
        match sidecar_spawn {
            Ok(child) => Ok(child),
            Err(err) => {
                log::warn!(
                    "Bundled pdm-aria2c sidecar spawn failed ({}), falling back to system aria2c...",
                    err
                );
                app.shell().command("aria2c").args(aria2_args).spawn()
            }
        }
    } else {
        log::info!("Bundled pdm-aria2c sidecar is empty/missing; using system aria2c");
        app.shell().command("aria2c").args(aria2_args).spawn()
    };

    let app_handle_for_events = app.clone();
    let error_state_for_events = error_state.clone();
    match final_spawn {
        Ok((mut rx, _child)) => {
            tauri::async_runtime::spawn(async move {
                let _child_keep_alive = _child;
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
                                if let Ok(mut guard) = error_state_for_events.0.lock() {
                                    *guard = Some(msg.to_string());
                                }
                                let _ = app_handle_for_events.emit("aria2-error", msg.to_string());
                            }
                        }
                        CommandEvent::Terminated(payload) => {
                            if payload.code != Some(0) {
                                let err_msg = format!(
                                    "aria2 daemon terminated unexpectedly with exit code: {:?}",
                                    payload.code
                                );
                                log::error!("{}", err_msg);
                                eprintln!("{}", err_msg);
                                if let Ok(mut guard) = error_state_for_events.0.lock() {
                                    *guard = Some(err_msg.clone());
                                }
                                let _ = app_handle_for_events.emit("aria2-error", err_msg);
                            }
                        }
                        CommandEvent::Error(err) => {
                            log::error!("aria2 process error: {}", err);
                            eprintln!("aria2 process error: {}", err);
                            if let Ok(mut guard) = error_state_for_events.0.lock() {
                                *guard = Some(err.clone());
                            }
                            let _ = app_handle_for_events.emit("aria2-error", err);
                        }
                        _ => {}
                    }
                }
            });
        }
        Err(err) => {
            let err_msg = format!(
                "Failed to spawn aria2 daemon: {}. Please ensure aria2 is installed via pacman -S aria2 or run pnpm setup.",
                err
            );
            log::error!("{}", err_msg);
            eprintln!("{}", err_msg);
            if let Ok(mut guard) = error_state.0.lock() {
                *guard = Some(err_msg.clone());
            }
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
}
