mod ffmpeg;
mod registry;
mod temp_files;
mod ytdlp;

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use tauri::{Emitter, Manager};

use tauri_plugin_http::reqwest;

use crate::net_security::{validate_public_url_dns, validate_public_url_syntax};
use crate::range_proxy::RangeProxyState;

use ffmpeg::{build_ffmpeg_mux_args, ValidatedFfmpegAudio, ValidatedFfmpegSubtitle};
pub(crate) use ffmpeg::{
    sanitize_ffmpeg_label, validate_ffmpeg_input_file, validate_ffmpeg_language,
    validate_ffmpeg_output_path, validate_subtitle_lang,
};
pub use ffmpeg::{FfmpegAudioInput, FfmpegSubtitleInput};

#[cfg(test)]
use registry::parse_proc_children_pids;
pub use registry::SidecarProcessRegistry;
#[cfg(test)]
use registry::{wait_for_signal_or_deadline, RegistryCleanupGuard};

#[cfg(test)]
use temp_files::MAX_COOKIE_HEADER_BYTES;
#[allow(unused_imports)]
pub(crate) use temp_files::{
    cookie_domain_for_host, format_netscape_cookies, prune_orphaned_cookie_files,
    prune_orphaned_cookie_files_in_dir, prune_orphaned_proxy_config_files,
    prune_orphaned_proxy_config_files_in_dir,
};
use temp_files::{TempCookieFile, TempProxyConfigFile};

#[cfg(test)]
use ytdlp::MAX_EXTRACT_HEADER_VALUE_BYTES;
#[cfg(test)]
use ytdlp::{
    append_bounded_line, select_ytdlp_outcome, should_fallback_to_system_ytdlp,
    ProgressEmitThrottle, MAX_SIDECAR_OUTPUT_BYTES, PROGRESS_EMIT_MIN_INTERVAL,
    YTDLP_PROGRESS_TEMPLATE,
};
#[cfg(test)]
pub(crate) use ytdlp::{
    build_ytdlp_download_args_with_node, build_ytdlp_extract_args,
    build_ytdlp_extract_args_with_node,
};
#[allow(unused_imports)]
pub(crate) use ytdlp::{
    build_ytdlp_download_args_with_options, build_ytdlp_extract_args_with_options,
    build_ytdlp_playlist_args_with_options, ensure_managed_bin_dir, has_usable_sidecar,
    is_usable_sidecar_binary, is_valid_managed_binary, managed_ytdlp_path, parse_ytdlp_version,
    resolve_sidecar_binary_path, resolve_trusted_system_ytdlp_path, resolve_ytdlp_binary_order,
    resolve_ytdlp_binary_order_with_versions, sanitize_extract_header_value,
    should_prefer_system_ytdlp, should_use_bundled_ffmpeg_location, validate_playlist_max_items,
    YtdlpBinarySource, YtdlpDownloadOptions, YtdlpExtractOptions, YTDLP_MANAGED_BIN_NAME,
};
use ytdlp::{
    build_ytdlp_proxy_env, cleared_ytdlp_proxy_env, concise_stderr, has_node_on_path,
    has_system_ffmpeg_and_ffprobe, run_sidecar_streaming, run_ytdlp_with_fallback,
};

async fn resolve_ytdlp_egress_proxy(
    app: &tauri::AppHandle,
    proxy_state: &Arc<crate::proxy::ProxyRouterState>,
    resolved_proxy: Option<&crate::proxy::ResolvedProxy>,
) -> Result<(Vec<(String, String)>, Option<TempProxyConfigFile>), String> {
    if let Some(p) = resolved_proxy {
        if p.protocol == crate::proxy::ProxyProtocol::Https {
            // Known zero-new-deps limitation: `yt-dlp` connects directly to HTTPS-upstream
            // proxies via `TempProxyConfigFile` because the loopback forwarder does not
            // bundle a TLS client for upstream proxy chaining. Host proxy/NO_PROXY env
            // vars are still cleared, and upstream DNS is validated here, but per-segment
            // local egress filtering is not applied for `ProxyProtocol::Https` upstreams.
            let host = p.host.clone();
            let port = p.port;
            let allow_local = p.allow_local_proxy;
            tauri::async_runtime::spawn_blocking(move || {
                crate::proxy::resolve_checked_upstream_addrs(&host, port, allow_local)
            })
            .await
            .map_err(|e| format!("Proxy DNS validation task failed: {}", e))??;
            return Ok((
                cleared_ytdlp_proxy_env(),
                Some(TempProxyConfigFile::create_for_proxy(Some(app), p)?),
            ));
        }
    }
    let state_arc = Arc::clone(proxy_state);
    let proxy_owned = resolved_proxy.cloned();
    let (proxy_url, token) = tauri::async_runtime::spawn_blocking(move || {
        state_arc.ensure_aria2_egress_proxy(proxy_owned.as_ref())
    })
    .await
    .map_err(|e| format!("Egress proxy startup task failed: {}", e))??;
    Ok((build_ytdlp_proxy_env(&proxy_url, &token), None))
}

const MAX_TASK_ID_LEN: usize = 64;
const MAX_FORMAT_ID_LEN: usize = 64;
const MAX_CONCURRENT_YTDLP_EXTRACTS: usize = 3;

static ACTIVE_YTDLP_EXTRACTS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

struct YtdlpExtractPermit;

impl YtdlpExtractPermit {
    fn try_acquire() -> Result<Self, String> {
        use std::sync::atomic::Ordering;
        loop {
            let current = ACTIVE_YTDLP_EXTRACTS.load(Ordering::Acquire);
            if current >= MAX_CONCURRENT_YTDLP_EXTRACTS {
                return Err(format!(
                    "Too many concurrent media extractions (max {}). Please wait and try again.",
                    MAX_CONCURRENT_YTDLP_EXTRACTS
                ));
            }
            if ACTIVE_YTDLP_EXTRACTS
                .compare_exchange(current, current + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Ok(Self);
            }
        }
    }
}

impl Drop for YtdlpExtractPermit {
    fn drop(&mut self) {
        ACTIVE_YTDLP_EXTRACTS.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpDownloadResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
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

pub(crate) fn sanitize_filesystem_filename(raw: &str) -> Result<String, String> {
    crate::bridge::sanitize_canonical_filename(raw)
}

pub(crate) fn parse_ytdlp_printed_filepath(
    stdout: &str,
    allowed_roots: &[PathBuf],
) -> Option<String> {
    const PREFIX: &str = "PDM_FILEPATH:";
    let raw = stdout
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix(PREFIX))?
        .trim();
    if raw.is_empty() || raw.chars().any(|c| c.is_control()) {
        return None;
    }
    let path = Path::new(raw);
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canon = fs::canonicalize(path).ok()?;
    if !canon.is_file() || !allowed_roots.iter().any(|root| canon.starts_with(root)) {
        return None;
    }
    Some(path_for_cli(&canon))
}

pub(crate) fn sanitize_sidecar_filename(raw: &str) -> Result<String, String> {
    let fs_name = sanitize_filesystem_filename(raw)?;
    // Escape '%' so yt-dlp does not interpret %(...)s output template directives.
    Ok(fs_name.replace('%', "%%"))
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

#[tauri::command]
pub async fn ytdlp_extract_info(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, Arc<crate::proxy::ProxyRouterState>>,
    video_url: String,
    cookies: Option<String>,
    user_agent: Option<String>,
    referrer: Option<String>,
) -> Result<String, String> {
    let _extract_permit = YtdlpExtractPermit::try_acquire()?;
    let parsed_syntax = validate_public_url_syntax(&video_url)?;
    let resolved_proxy = proxy_state.resolve_for_url(parsed_syntax.as_str())?;
    let parsed = if crate::net_security::should_validate_url_dns(resolved_proxy.as_ref()) {
        validate_public_http_url_with_dns(&video_url).await?
    } else {
        parsed_syntax
    };
    let (proxy_env, proxy_config_file) =
        resolve_ytdlp_egress_proxy(&app, proxy_state.inner(), resolved_proxy.as_ref()).await?;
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
    let output = run_ytdlp_with_fallback(&app, &args, &proxy_env, None).await;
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
    let _extract_permit = YtdlpExtractPermit::try_acquire()?;
    let validated_cap = validate_playlist_max_items(max_items)?;
    let parsed_syntax = validate_public_url_syntax(&url)?;
    let resolved_proxy = proxy_state.resolve_for_url(parsed_syntax.as_str())?;
    let parsed = if crate::net_security::should_validate_url_dns(resolved_proxy.as_ref()) {
        validate_public_http_url_with_dns(&url).await?
    } else {
        parsed_syntax
    };
    let (proxy_env, proxy_config_file) =
        resolve_ytdlp_egress_proxy(&app, proxy_state.inner(), resolved_proxy.as_ref()).await?;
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
    let output = run_ytdlp_with_fallback(&app, &args, &proxy_env, None).await;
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
    if !using_range_proxy && crate::net_security::should_validate_url_dns(resolved_proxy.as_ref()) {
        let parsed_for_dns = validated_url.clone();
        tauri::async_runtime::spawn_blocking(move || validate_public_url_dns(&parsed_for_dns))
            .await
            .map_err(|e| format!("DNS validation task failed: {}", e))??;
    }
    let (proxy_env, proxy_config_file) = if using_range_proxy {
        (cleared_ytdlp_proxy_env(), None)
    } else {
        resolve_ytdlp_egress_proxy(&app, proxy_state.inner(), resolved_proxy.as_ref()).await?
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
    let resolved_fs_filename = filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_filesystem_filename)
        .transpose()?;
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
        &proxy_env,
        Some((
            &validated_task_id,
            "ytdlp-download-progress",
            Some(&registry),
        )),
    )
    .await;
    drop(cookie_file);
    drop(proxy_config_file);

    let fallback_path = resolved_fs_filename.map(|name| path_for_cli(&canon_dir.join(name)));

    match res {
        Ok(out) => {
            let final_path = if out.code == 0 {
                parse_ytdlp_printed_filepath(&out.stdout, std::slice::from_ref(&canon_dir))
                    .or_else(|| fallback_path.clone())
            } else {
                fallback_path
            };
            if out.code == 0 {
                if let Some(ref p) = final_path {
                    if let Err(err) = crate::quarantine::apply_download_quarantine(
                        Path::new(p),
                        validated_url.as_str(),
                        referrer.as_deref(),
                    ) {
                        log::warn!("Failed to apply quarantine metadata to '{}': {}", p, err);
                    }
                }
            }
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
                path: final_path,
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
#[allow(clippy::too_many_arguments)]
pub async fn ffmpeg_mux(
    app: tauri::AppHandle,
    task_id: String,
    v_path: String,
    audio_inputs: Vec<FfmpegAudioInput>,
    subtitle_inputs: Option<Vec<FfmpegSubtitleInput>>,
    final_path: String,
    source_url: Option<String>,
    referrer_url: Option<String>,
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

    if out.code == 0 {
        let explicit_source = source_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let explicit_ref = referrer_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (propagated_source, propagated_ref) = if explicit_source.is_none() {
            crate::quarantine::read_xdg_xattr_urls(Path::new(&safe_v_path))
        } else {
            (None, None)
        };
        let effective_source = explicit_source
            .or(propagated_source.as_deref())
            .unwrap_or("");
        let effective_ref = explicit_ref.or(propagated_ref.as_deref());
        if let Err(err) = crate::quarantine::apply_download_quarantine(
            Path::new(&safe_final_path),
            effective_source,
            effective_ref,
        ) {
            log::warn!(
                "Failed to apply quarantine metadata to muxed output '{}': {}",
                safe_final_path,
                err
            );
        }
    }

    Ok(out.code)
}

#[cfg(test)]
mod tests;
