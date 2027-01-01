use std::fs;
use std::path::{Component, Path, PathBuf};

use super::path_for_cli;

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

pub(super) struct ValidatedFfmpegAudio {
    pub(super) path: String,
    pub(super) language: String,
    pub(super) label: String,
    pub(super) is_default: bool,
}

pub(super) struct ValidatedFfmpegSubtitle {
    pub(super) path: String,
    pub(super) language: String,
    pub(super) label: String,
}

pub(super) fn validate_safe_file_name_component(name: &str) -> Result<String, String> {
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


pub(super) fn build_ffmpeg_mux_args(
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

