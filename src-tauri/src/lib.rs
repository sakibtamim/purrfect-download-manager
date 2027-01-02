use std::fs;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{Manager, WindowEvent};
use tauri_plugin_store::StoreExt;

mod aria2;
mod bridge;
mod desktop;
mod diagnostics;
mod drives;
mod fs_ops;
pub mod native_messaging;
mod net_security;
mod proxy;
mod quarantine;
mod range_proxy;
mod scheduler;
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
    let aria2_lifecycle = aria2::Aria2Lifecycle::default();
    let aria2_lifecycle_for_setup = aria2_lifecycle.clone();
    let aria2_lifecycle_for_exit = aria2_lifecycle.clone();
    let scheduler_state = scheduler::BandwidthSchedulerState::default();
    let scheduler_state_for_setup = scheduler_state.clone();
    let scheduler_state_for_exit = scheduler_state.clone();
    let sidecar_registry = sidecars::SidecarProcessRegistry::default();
    let sidecar_registry_for_exit = sidecar_registry.clone();
    let sidecar_registry_for_cleanup = sidecar_registry.clone();
    let proxy_router_state = Arc::new(proxy::ProxyRouterState::default());
    let proxy_router_for_setup = Arc::clone(&proxy_router_state);
    let proxy_router_for_exit = Arc::clone(&proxy_router_state);
    let proxy_router_for_cleanup = Arc::clone(&proxy_router_state);
    let tray_lifecycle = Arc::new(desktop::TrayLifecycleState::default());
    let tray_lifecycle_for_events = Arc::clone(&tray_lifecycle);
    let tray_lifecycle_for_setup = Arc::clone(&tray_lifecycle);
    let tray_lifecycle_for_exit = Arc::clone(&tray_lifecycle);

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .on_window_event(move |window, event| match event {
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
                let store = app.store("settings.json").ok();
                let close_to_tray = store
                    .as_ref()
                    .and_then(|s| s.get("closeToTray"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let free_memory_in_tray = store
                    .as_ref()
                    .and_then(|s| s.get("freeMemoryInTray"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| {
                        tray_lifecycle_for_events
                            .free_memory_in_tray
                            .load(Ordering::Acquire)
                    });
                tray_lifecycle_for_events
                    .close_to_tray
                    .store(close_to_tray, Ordering::Release);
                tray_lifecycle_for_events
                    .free_memory_in_tray
                    .store(free_memory_in_tray, Ordering::Release);

                if close_to_tray {
                    let frontend_busy = tray_lifecycle_for_events
                        .frontend_busy
                        .load(Ordering::Acquire);
                    let is_exiting = tray_lifecycle_for_events.is_exiting.load(Ordering::Acquire);

                    if desktop::should_destroy_webview_in_tray(
                        close_to_tray,
                        free_memory_in_tray,
                        frontend_busy,
                        is_exiting,
                    ) {
                        // Mark WebView as not ready before teardown so incoming extension
                        // events and CLI actions buffer safely until the window is recreated.
                        if let Some(ext_state) =
                            app.try_state::<Arc<single_instance::PendingExtensionEventsState>>()
                        {
                            ext_state.mark_not_ready();
                        }
                        if let Some(startup_state) =
                            app.try_state::<single_instance::StartupActionState>()
                        {
                            startup_state.mark_not_ready();
                        }
                        tray_lifecycle_for_events.mark_unloading_for_tray();
                        if let Some(ww) = app.get_webview_window("main") {
                            #[cfg(target_os = "linux")]
                            {
                                use webkit2gtk::WebViewExt;
                                if let Err(err) = ww.with_webview(|platform_wv| {
                                    platform_wv.inner().terminate_web_process();
                                }) {
                                    log::warn!(
                                        "Failed to terminate WebKit web process on tray unload: {}",
                                        err
                                    );
                                }
                            }
                            let wv: &tauri::Webview = ww.as_ref();
                            if let Err(err) = wv.close() {
                                log::warn!("Failed to close main webview on tray unload: {}", err);
                            }
                        }
                    } else {
                        if let Err(err) = window.hide() {
                            log::warn!("Failed to hide window on close: {}", err);
                        }
                        api.prevent_close();
                    }
                } else {
                    desktop::request_app_exit(app);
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

            bridge::remove_legacy_bridge_config(app.handle());
            sidecars::prune_orphaned_cookie_files(app.handle());
            sidecars::prune_orphaned_proxy_config_files(app.handle());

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
            if let Ok(store) = app.store("settings.json") {
                if let Some(val) = store.get("closeToTray").and_then(|v| v.as_bool()) {
                    tray_lifecycle_for_setup
                        .close_to_tray
                        .store(val, Ordering::Release);
                }
                if let Some(val) = store.get("freeMemoryInTray").and_then(|v| v.as_bool()) {
                    tray_lifecycle_for_setup
                        .free_memory_in_tray
                        .store(val, Ordering::Release);
                }
            }
            app.manage(tray_lifecycle_for_setup);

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

            #[cfg(debug_assertions)]
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .build(),
            )?;

            let _tray = desktop::setup_tray(app)?;

            let secret_token = bridge::generate_ephemeral_token().map_err(|err| {
                log::error!("Failed to generate ephemeral token: {}", err);
                std::io::Error::other(err)
            })?;
            let error_state = aria2::Aria2ErrorState::default();
            app.manage(error_state.clone());
            app.manage(diagnostics::DiagnosticsLogBuffer::default());

            let initial_proxy_config = app
                .store("settings.json")
                .ok()
                .and_then(|store| store.get("proxyConfig"))
                .and_then(|v| proxy::parse_and_validate_proxy_config_json(&v).ok())
                .unwrap_or_default();
            match proxy::resolve_credentials_path(app.handle()) {
                Ok(cred_path) => {
                    proxy_router_for_setup.init_with_config(initial_proxy_config, cred_path);
                }
                Err(err) => {
                    log::warn!(
                        "Failed to resolve proxy credentials path; skipping initial proxy config: {}",
                        err
                    );
                }
            }
            app.manage(Arc::clone(&proxy_router_for_setup));

            let range_proxy_state =
                range_proxy::RangeProxyState::start_with_proxy(Arc::clone(&proxy_router_for_setup))
                    .map_err(|err| {
                        log::error!("Failed to start local HTTP range proxy: {}", err);
                        std::io::Error::other(err)
                    })?;
            app.manage(range_proxy_state);
            app.manage(sidecar_registry.clone());

            let initial_schedule = app
                .store("settings.json")
                .ok()
                .and_then(|store| store.get("bandwidthSchedule"));
            scheduler_state_for_setup
                .set_initial_config(scheduler::load_config_from_json(initial_schedule.as_ref()));
            app.manage(scheduler_state_for_setup.clone());

            let aria2_port = aria2::start_aria2_daemon(
                app.handle(),
                &error_state,
                &secret_token,
                &aria2_conf_for_setup,
                &aria2_lifecycle_for_setup,
                &scheduler_state_for_setup,
                &proxy_router_for_setup,
            )?;
            app.manage(aria2::Aria2Config {
                port: aria2_port,
                secret: secret_token.clone(),
            });
            scheduler::start_background_loop(
                app.handle().clone(),
                aria2_port,
                secret_token,
                aria2_lifecycle_for_setup.clone(),
                scheduler_state_for_setup,
            );

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fs_ops::delete_downloaded_file,
            fs_ops::delete_sidecar_fragments,
            fs_ops::check_downloaded_file_exists,
            fs_ops::open_file,
            fs_ops::reveal_in_folder,
            fs_ops::import_queue_file,
            fs_ops::export_queue_file,
            fs_ops::validate_download_folder,
            quarantine::mark_download_quarantine,
            desktop::raise_window,
            desktop::open_progress_window,
            desktop::execute_post_queue_action,
            single_instance::take_pending_startup_action,
            single_instance::take_pending_extension_events,
            desktop::update_tray_tooltip,
            desktop::set_taskbar_progress,
            desktop::sync_tray_autostart,
            desktop::set_free_memory_in_tray,
            desktop::set_tray_unload_busy,
            aria2::get_aria2_secret,
            aria2::get_aria2_config,
            aria2::get_aria2_error,
            aria2::add_download_guarded,
            native_messaging::get_native_messaging_status,
            net_security::fetch_public_url,
            drives::get_system_drives,
            register_range_proxy_target,
            sidecars::ytdlp_extract_info,
            sidecars::ytdlp_extract_playlist,
            sidecars::ytdlp_download_media_stream,
            sidecars::cancel_sidecar_task,
            sidecars::ffmpeg_mux,
            scheduler::update_bandwidth_schedule,
            scheduler::get_scheduler_status,
            scheduler::set_scheduler_override,
            scheduler::clear_scheduler_override,
            proxy::update_proxy_config,
            proxy::get_proxy_config_status,
            proxy::set_proxy_credential,
            proxy::delete_proxy_credential,
            proxy::resolve_aria2_proxy_options,
            diagnostics::get_diagnostics_report,
            diagnostics::update_ytdlp_managed,
            diagnostics::reset_ytdlp_managed,
            diagnostics::check_pdm_latest_release
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                if code.is_none()
                    && desktop::should_prevent_exit_for_tray(
                        tray_lifecycle_for_exit.is_exiting.load(Ordering::Acquire),
                        tray_lifecycle_for_exit
                            .keeping_alive_in_tray
                            .load(Ordering::Acquire),
                    )
                {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::Exit => {
                sidecar_registry_for_exit.kill_all();
                proxy_router_for_exit.shutdown_all_forwarders();
                scheduler_state_for_exit.notify_shutdown();
                aria2_lifecycle_for_exit.shutdown_and_kill();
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
            _ => {}
        });
    sidecar_registry_for_cleanup.kill_all();
    proxy_router_for_cleanup.shutdown_all_forwarders();
    scheduler_state.notify_shutdown();
    aria2_lifecycle.shutdown_and_kill();
    if let Ok(mut conf_opt) = aria2_conf_cleanup.lock() {
        if let Some(conf_path) = conf_opt.take() {
            let _ = fs::remove_file(conf_path);
        }
    }
    #[cfg(unix)]
    drop(single_instance_cleanup_guard);
}
