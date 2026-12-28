use std::fs;
use std::sync::Arc;
use tauri::{Manager, WindowEvent};
use tauri_plugin_store::StoreExt;

mod aria2;
mod bridge;
mod desktop;
mod drives;
mod fs_ops;
pub mod native_messaging;
mod net_security;
mod range_proxy;
mod sidecars;
mod single_instance;

use single_instance::SingleInstanceCommand;

#[tauri::command]
fn register_range_proxy_target(
    state: tauri::State<Arc<range_proxy::RangeProxyState>>,
    url: String,
    headers: Vec<String>,
) -> Result<String, String> {
    state.register_target(url, headers)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_cli_command = single_instance::parse_single_instance_command(std::env::args());

    #[cfg(unix)]
    let (single_instance_rx, single_instance_cleanup_guard) =
        match single_instance::init_single_instance(initial_cli_command) {
            single_instance::SingleInstanceStartup::ExitAlreadyRunning => return,
            single_instance::SingleInstanceStartup::Primary { rx, cleanup_guard } => {
                (rx, cleanup_guard)
            }
        };

    #[cfg(unix)]
    let cleanup_guard_for_run = single_instance_cleanup_guard.clone();
    let aria2_conf_cleanup: Arc<std::sync::Mutex<Option<std::path::PathBuf>>> =
        Arc::new(std::sync::Mutex::new(None));
    let aria2_conf_for_setup = Arc::clone(&aria2_conf_cleanup);
    let aria2_conf_for_exit = Arc::clone(&aria2_conf_cleanup);

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(true) => {
                #[cfg(target_os = "linux")]
                {
                    let _ = window.set_resizable(false);
                    let _ = window.set_resizable(true);
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() != "main" {
                    return;
                }
                let app = window.app_handle();
                let close_to_tray = app
                    .store("settings.json")
                    .ok()
                    .and_then(|store| store.get("closeToTray"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);

                if close_to_tray {
                    if let Err(err) = window.hide() {
                        log::warn!("Failed to hide window on close: {}", err);
                    }
                    api.prevent_close();
                } else {
                    app.exit(0);
                }
            }
            WindowEvent::Resized(_) if window.is_minimized().unwrap_or(false) => {
                if window.label() != "main" {
                    return;
                }
                let app = window.app_handle();
                let minimize_to_tray = app
                    .store("settings.json")
                    .ok()
                    .and_then(|store| store.get("minimizeToTray"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                if minimize_to_tray {
                    let _ = window.hide();
                }
            }
            _ => {}
        })
        .setup(move |app| {
            #[cfg(target_os = "linux")]
            {
                let enable_kwin_focus_rule = app
                    .store("settings.json")
                    .ok()
                    .and_then(|store| store.get("enableKwinFocusRule"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                desktop::ensure_linux_desktop_window_rules(enable_kwin_focus_rule);
            }

            let rust_config_dir = bridge::resolve_rust_config_dir(app.handle()).map_err(|err| {
                log::error!("{}", err);
                std::io::Error::other(err)
            })?;
            let legacy_allowed_ids = bridge::read_legacy_allowed_extension_ids(app.handle());
            let bridge_state = bridge::load_or_init_bridge_config(
                rust_config_dir.join("bridge-config.json"),
                legacy_allowed_ids,
            )
            .map_err(|err| {
                log::error!("Failed to initialize bridge config: {}", err);
                std::io::Error::other(err)
            })?;
            app.manage(Arc::clone(&bridge_state));

            if let Err(err) =
                native_messaging::register_native_messaging_manifests(app.handle(), None)
            {
                log::warn!("Failed to register native messaging manifests: {}", err);
            }

            app.manage(single_instance::StartupActionState::new(
                initial_cli_command,
            ));
            app.manage(Arc::new(
                single_instance::PendingExtensionEventsState::default(),
            ));

            #[cfg(unix)]
            if let Some(msg_rx) = single_instance_rx {
                let app_handle_for_ipc = app.handle().clone();
                std::thread::spawn(move || {
                    while let Ok(msg) = msg_rx.recv() {
                        desktop::handle_single_instance_message(&app_handle_for_ipc, msg);
                    }
                });
            }

            if initial_cli_command == SingleInstanceCommand::OpenFolder {
                desktop::open_downloads_folder(app.handle());
            }

            let start_minimized = app
                .store("settings.json")
                .ok()
                .and_then(|store| store.get("startMinimized"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let launch_background = initial_cli_command == SingleInstanceCommand::Background
                || std::env::args_os().any(|a| a == "--background");

            if (start_minimized || launch_background)
                && initial_cli_command != SingleInstanceCommand::New
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            let _tray = desktop::setup_tray(app)?;

            let secret_token = bridge::generate_ephemeral_token().map_err(|err| {
                log::error!("Failed to generate ephemeral token: {}", err);
                std::io::Error::other(err)
            })?;
            let error_state = aria2::Aria2ErrorState::default();
            app.manage(error_state.clone());

            let range_proxy_state = range_proxy::RangeProxyState::start().map_err(|err| {
                log::error!("Failed to start local HTTP range proxy: {}", err);
                std::io::Error::other(err)
            })?;
            app.manage(range_proxy_state);

            let aria2_port = aria2::start_aria2_daemon(
                app.handle(),
                &error_state,
                &secret_token,
                &aria2_conf_for_setup,
            )?;
            app.manage(aria2::Aria2Config {
                port: aria2_port,
                secret: secret_token,
            });

            bridge::spawn_extension_http_server(
                app.handle().clone(),
                Arc::clone(&bridge_state),
                aria2_port,
            );

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fs_ops::delete_downloaded_file,
            fs_ops::check_downloaded_file_exists,
            fs_ops::open_file,
            fs_ops::reveal_in_folder,
            desktop::raise_window,
            desktop::open_progress_window,
            single_instance::take_pending_startup_action,
            single_instance::take_pending_extension_events,
            desktop::update_tray_tooltip,
            desktop::set_taskbar_progress,
            desktop::sync_tray_autostart,
            aria2::get_aria2_secret,
            aria2::get_aria2_config,
            aria2::get_aria2_error,
            bridge::get_bridge_config,
            bridge::regenerate_bridge_token,
            bridge::set_allowed_extension_ids,
            native_messaging::get_native_messaging_status,
            native_messaging::register_native_messaging_origins,
            net_security::fetch_public_url,
            drives::get_system_drives,
            register_range_proxy_target,
            sidecars::ytdlp_extract_info,
            sidecars::ytdlp_download_media_stream,
            sidecars::ffmpeg_mux
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Ok(mut conf_opt) = aria2_conf_for_exit.lock() {
                    if let Some(conf_path) = conf_opt.take() {
                        let _ = fs::remove_file(conf_path);
                    }
                }
                #[cfg(unix)]
                if let Some(ref guard_arc) = cleanup_guard_for_run {
                    if let Ok(mut guard_opt) = guard_arc.lock() {
                        drop(guard_opt.take());
                    }
                }
            }
        });
    if let Ok(mut conf_opt) = aria2_conf_cleanup.lock() {
        if let Some(conf_path) = conf_opt.take() {
            let _ = fs::remove_file(conf_path);
        }
    }
    #[cfg(unix)]
    drop(single_instance_cleanup_guard);
}
