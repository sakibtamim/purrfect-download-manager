mod log_buffer;
mod probe;
mod sha256;
mod ytdlp_updater;

use serde::{Deserialize, Serialize};

use crate::aria2::{Aria2Config, Aria2ErrorState};
use crate::native_messaging;
use crate::sidecars;

pub use log_buffer::{redact_log_line, DiagnosticLogEntry, DiagnosticsLogBuffer};
#[allow(unused_imports)]
pub use log_buffer::MAX_LOG_ENTRIES;
#[allow(unused_imports)]
pub use probe::{
    parse_aria2_version_string, parse_deno_version_string, parse_ffmpeg_version_string,
    parse_node_version_string, parse_ytdlp_version_string,
};
#[allow(unused_imports)]
pub(crate) use probe::run_probe_with_timeout;
#[allow(unused_imports)]
pub use sha256::Sha256;
#[cfg(test)]
pub use sha256::sha256_hex;
#[allow(unused_imports)]
pub use ytdlp_updater::{
    is_allowed_host, is_newer_semver, parse_sha256_sums_for_asset, select_ytdlp_asset_name,
};
#[cfg(test)]
pub use ytdlp_updater::is_allowed_github_host;

use log_buffer::current_home_dir;
use probe::{
    probe_aria2_diagnostic, probe_deno_diagnostic, probe_ffmpeg_diagnostic,
    probe_node_diagnostic, probe_ytdlp_diagnostic,
};
#[cfg(test)]
use log_buffer::{format_timestamp, now_local_timestamp};
#[cfg(test)]
use ytdlp_updater::{remove_managed_ytdlp_at, validate_ytdlp_release_download_url};

// ============================================================================
// Serializable Report / Result Types
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BinarySource {
    Managed,
    Bundled,
    System,
    Missing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryDiagnostic {
    pub name: String,
    pub source: BinarySource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMessagingSummary {
    pub registered: bool,
    pub host_name: String,
    pub manifest_count: usize,
    pub extra_origin_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpManagedOverrideStatus {
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsReport {
    pub app_version: String,
    pub platform: String,
    pub arch: String,
    pub aria2_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aria2_error: Option<String>,
    pub binaries: Vec<BinaryDiagnostic>,
    pub native_messaging: NativeMessagingSummary,
    pub ytdlp_managed_override: YtdlpManagedOverrideStatus,
    pub logs: Vec<DiagnosticLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpUpdateResult {
    pub version: String,
    pub path: String,
    pub sha256: String,
    pub source: BinarySource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdmReleaseCheck {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
}


// ============================================================================
// Tauri IPC Commands
// ============================================================================

#[tauri::command]
pub async fn get_diagnostics_report(
    app: tauri::AppHandle,
    aria2_cfg: tauri::State<'_, Aria2Config>,
    aria2_error: tauri::State<'_, Aria2ErrorState>,
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<DiagnosticsReport, String> {
    let aria2_port = aria2_cfg.port;
    let home = current_home_dir();
    let redacted_error = aria2_error
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .map(|msg| redact_log_line(&msg, home.as_deref()));

    let nm_summary = match native_messaging::get_native_messaging_status(app.clone()) {
        Ok(status) => NativeMessagingSummary {
            registered: status.registered,
            host_name: status.host_name,
            manifest_count: status.manifest_paths.len(),
            extra_origin_count: status.extra_origins.len(),
        },
        Err(err) => {
            log_buf.push(
                "warn",
                "diagnostics",
                &format!("Native messaging probe failed: {}", err),
            );
            NativeMessagingSummary {
                registered: false,
                host_name: String::new(),
                manifest_count: 0,
                extra_origin_count: 0,
            }
        }
    };

    let managed_ytdlp_candidate = sidecars::managed_ytdlp_path(&app);
    let (binaries, ytdlp_managed_override) = tauri::async_runtime::spawn_blocking(move || {
        let aria2_diag = probe_aria2_diagnostic();
        let (ytdlp_diag, ytdlp_override) =
            probe_ytdlp_diagnostic(managed_ytdlp_candidate.as_deref());
        let ffmpeg_diag = probe_ffmpeg_diagnostic();
        let node_diag = probe_node_diagnostic();
        let mut bins = vec![aria2_diag, ytdlp_diag, ffmpeg_diag, node_diag];
        if let Some(deno_diag) = probe_deno_diagnostic() {
            bins.push(deno_diag);
        }
        (bins, ytdlp_override)
    })
    .await
    .map_err(|e| format!("Diagnostics probe task failed: {}", e))?;

    Ok(DiagnosticsReport {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        aria2_port,
        aria2_error: redacted_error,
        binaries,
        native_messaging: nm_summary,
        ytdlp_managed_override,
        logs: log_buf.entries(),
    })
}



#[tauri::command]
pub async fn update_ytdlp_managed(
    app: tauri::AppHandle,
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<YtdlpUpdateResult, String> {
    ytdlp_updater::update_ytdlp_managed_impl(app, log_buf).await
}

#[tauri::command]
pub async fn reset_ytdlp_managed(
    app: tauri::AppHandle,
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<bool, String> {
    ytdlp_updater::reset_ytdlp_managed_impl(app, log_buf).await
}

#[tauri::command]
pub async fn check_pdm_latest_release(
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<PdmReleaseCheck, String> {
    ytdlp_updater::check_pdm_latest_release_impl(log_buf).await
}

#[cfg(test)]
mod tests;
