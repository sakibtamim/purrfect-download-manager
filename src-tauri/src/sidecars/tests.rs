use std::time::{Duration, Instant};

use super::*;
use std::fs;

#[test]
fn test_sidecar_filename_escapes_percent_and_append_bounded_line() {
    assert_eq!(
        sanitize_filesystem_filename("100% Complete.mp4").unwrap(),
        "100% Complete.mp4"
    );
    assert_eq!(
        sanitize_sidecar_filename("100% Complete.mp4").unwrap(),
        "100%% Complete.mp4"
    );
    assert_eq!(
        sanitize_sidecar_filename("%(title)s_100%.mp4").unwrap(),
        "%%(title)s_100%%.mp4"
    );
    assert_eq!(
        sanitize_filesystem_filename("%(title)s_100%.mp4").unwrap(),
        "%(title)s_100%.mp4"
    );
    // Verify off-by-one boundary: when buf.len() == max_bytes - 1, no trailing dangling '\n' is pushed
    let mut buf = "a".repeat(MAX_SIDECAR_OUTPUT_BYTES - 1);
    append_bounded_line(&mut buf, "overflow");
    assert_eq!(buf.len(), MAX_SIDECAR_OUTPUT_BYTES - 1);
    assert!(!buf.ends_with('\n'));
}

#[test]
fn test_sidecar_filename_and_format_id_sanitization() {
    assert_eq!(
        sanitize_sidecar_filename("video-title.mp4").unwrap(),
        "video-title.mp4"
    );
    assert_eq!(
        sanitize_sidecar_filename("Wait.. What.mp4").unwrap(),
        "Wait.. What.mp4"
    );
    assert_eq!(
        sanitize_sidecar_filename("--concat:/etc/passwd\0.mp4").unwrap(),
        "concatetcpasswd.mp4"
    );
    assert_eq!(
        sanitize_filesystem_filename("Bad*Name?<Test>:\"|file.mp4. ").unwrap(),
        "BadNameTestfile.mp4"
    );
    assert_eq!(
        resolve_ytdlp_download_filename(None).unwrap(),
        "%(title)s.%(ext)s"
    );
    assert_eq!(
        resolve_ytdlp_download_filename(Some("   ")).unwrap(),
        "%(title)s.%(ext)s"
    );
    assert!(sanitize_sidecar_filename(".").is_err());
    assert!(sanitize_sidecar_filename("..").is_err());
    assert!(sanitize_sidecar_filename("---").is_err());
    assert!(sanitize_sidecar_filename("\0\r\n").is_err());

    assert_eq!(validate_format_id("137+140").unwrap(), "137+140");
    assert_eq!(validate_format_id("best_mp4.1").unwrap(), "best_mp4.1");
    assert!(validate_format_id("-exec").is_err());
    assert!(validate_format_id("137;rm -rf /").is_err());
    assert!(validate_format_id(&"a".repeat(65)).is_err());
}

#[test]
fn test_build_ytdlp_proxy_env_sets_all_vars_and_clears_no_proxy() {
    let env = build_ytdlp_proxy_env("http://127.0.0.1:43210", "tok-secret-123");
    let expected = "http://pdm:tok-secret-123@127.0.0.1:43210";
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        let pair = env.iter().find(|(k, _)| k == key);
        assert_eq!(pair.map(|(_, v)| v.as_str()), Some(expected));
    }
    for key in ["NO_PROXY", "no_proxy"] {
        let pair = env.iter().find(|(k, _)| k == key);
        assert_eq!(pair.map(|(_, v)| v.as_str()), Some(""));
    }

    // Ensure token never appears in CLI args for extract/playlist/download builders
    let extract_args = build_ytdlp_extract_args_with_options(
        "https://example.com/watch?v=1",
        false,
        &YtdlpExtractOptions::default(),
    );
    assert!(!extract_args
        .iter()
        .any(|a| a.contains("tok-secret-123") || a == "--proxy"));
    let dl_args = build_ytdlp_download_args_with_options(
        "https://example.com/video.m3u8",
        Path::new("/tmp"),
        "video.mp4",
        None,
        false,
        &YtdlpDownloadOptions::default(),
    );
    assert!(!dl_args
        .iter()
        .any(|a| a.contains("tok-secret-123") || a == "--proxy"));
    let playlist_args = build_ytdlp_playlist_args_with_options(
        "https://example.com/playlist?list=1",
        Some(10),
        false,
        &YtdlpExtractOptions::default(),
    )
    .expect("playlist args");
    assert!(!playlist_args
        .iter()
        .any(|a| a.contains("tok-secret-123") || a == "--proxy"));
}

#[test]
fn test_temp_proxy_config_file_permissions_and_drop() {
    let proxy = crate::proxy::ResolvedProxy {
        id: "test-p".to_string(),
        protocol: crate::proxy::ProxyProtocol::Http,
        host: "1.2.3.4".to_string(),
        port: 8080,
        username: Some("alice".to_string()),
        password: Some("s3cr3t".to_string()),
        allow_local_proxy: false,
    };
    assert!(
        TempProxyConfigFile::create_for_proxy(None, &proxy).is_err(),
        "TempProxyConfigFile must fail closed when app_local_data_dir is unavailable"
    );
    let base_dir = std::env::temp_dir().join(format!(
        "pdm-proxy-tmp-test-{}",
        crate::bridge::generate_ephemeral_token().unwrap()
    ));
    let path = {
        let tmp = TempProxyConfigFile::create_for_proxy_in_base_dir(&base_dir, &proxy)
            .expect("create temp cfg");
        let p = tmp.path().to_path_buf();
        assert!(p.exists());
        assert!(p.starts_with(base_dir.join("proxy-tmp")));
        let content = fs::read_to_string(&p).expect("read temp cfg");
        assert!(content.contains("--proxy http://alice:s3cr3t@1.2.3.4:8080"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        p
    };
    assert!(
        !path.exists(),
        "TempProxyConfigFile must be removed on Drop"
    );
    let _ = fs::remove_dir_all(&base_dir);
}

#[test]
fn test_validate_ytdlp_stream_url_allows_registered_range_proxy_only() {
    let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
    let proxy_url = proxy
        .register_target(
            "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137".to_string(),
            vec![],
        )
        .expect("register");
    let token = proxy_url.rsplit('/').next().unwrap().to_string();

    assert!(validate_ytdlp_stream_url(&proxy_url, Some(&token), &proxy).is_ok());
    assert!(validate_ytdlp_stream_url(&proxy_url, Some("wrong-token"), &proxy).is_err());
    assert!(validate_ytdlp_stream_url(&proxy_url, None, &proxy).is_err());
    assert!(validate_ytdlp_stream_url("https://cdn.example.com/v.mp4", None, &proxy).is_ok());
}

#[test]
fn test_ffmpeg_mux_path_language_and_arg_validation() {
    let temp_dir = std::env::temp_dir().join(format!("pdm_test_sidecars_{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp_dir);
    let allowed_dir = temp_dir.join("downloads");
    let foreign_dir = temp_dir.join("foreign");
    fs::create_dir_all(&allowed_dir).unwrap();
    fs::create_dir_all(&foreign_dir).unwrap();

    let allowed_canon = allowed_dir.canonicalize().unwrap();
    let allowed_roots = vec![allowed_canon.clone()];

    let v_file = allowed_dir.join("video.mp4");
    let a_file = allowed_dir.join("audio.m4a");
    let foreign_file = foreign_dir.join("evil.mp4");
    fs::write(&v_file, b"v").unwrap();
    fs::write(&a_file, b"a").unwrap();
    fs::write(&foreign_file, b"e").unwrap();

    assert!(validate_ffmpeg_input_file(&v_file.to_string_lossy(), &allowed_roots).is_ok());
    assert!(validate_ffmpeg_input_file(&foreign_file.to_string_lossy(), &allowed_roots).is_err());
    assert!(validate_ffmpeg_input_file("relative.mp4", &allowed_roots).is_err());
    assert!(validate_ffmpeg_input_file("file:///etc/passwd", &allowed_roots).is_err());

    let final_ok = allowed_dir.join("final.mp4");
    let final_bad_dash = allowed_dir.join("-flag.mp4");
    let final_colon = allowed_dir.join("Part 1: Intro.video.mp4");
    let final_outside = foreign_dir.join("out.mp4");
    assert!(validate_ffmpeg_output_path(&final_ok.to_string_lossy(), &allowed_roots).is_ok());
    assert!(
        validate_ffmpeg_output_path(&final_bad_dash.to_string_lossy(), &allowed_roots).is_err()
    );
    #[cfg(not(windows))]
    {
        let colon_input = allowed_dir.join("Part 1: Intro.video.mp4");
        fs::write(&colon_input, b"vc").unwrap();
        assert!(validate_ffmpeg_input_file(&colon_input.to_string_lossy(), &allowed_roots).is_ok());
        assert!(
            validate_ffmpeg_output_path(&final_colon.to_string_lossy(), &allowed_roots).is_ok()
        );
    }
    #[cfg(windows)]
    assert!(validate_ffmpeg_output_path(&final_colon.to_string_lossy(), &allowed_roots).is_err());
    assert!(validate_ffmpeg_output_path(&final_outside.to_string_lossy(), &allowed_roots).is_err());

    assert_eq!(validate_ffmpeg_language(Some("eng")).unwrap(), "eng");
    assert_eq!(validate_ffmpeg_language(Some("und")).unwrap(), "und");
    assert!(validate_ffmpeg_language(Some("english")).is_err());
    assert!(validate_ffmpeg_language(Some("en1")).is_err());
    assert_eq!(
        sanitize_ffmpeg_label(Some(" English\r\n\0HD ")),
        "EnglishHD"
    );

    let args = build_ffmpeg_mux_args(
        &v_file.to_string_lossy(),
        &[
            ValidatedFfmpegAudio {
                path: a_file.to_string_lossy().into_owned(),
                language: "eng".to_string(),
                label: "English".to_string(),
                is_default: true,
            },
            ValidatedFfmpegAudio {
                path: a_file.to_string_lossy().into_owned(),
                language: "spa".to_string(),
                label: "Spanish".to_string(),
                is_default: false,
            },
        ],
        &[],
        &final_ok.to_string_lossy(),
    );
    assert!(args.starts_with(&[
        "-nostdin".to_string(),
        "-nostats".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
        "-protocol_whitelist".to_string(),
        "file".to_string(),
        "-y".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
    ]));
    let wl_pos = args
        .iter()
        .position(|a| a == "-protocol_whitelist")
        .unwrap();
    let input_pos = args.iter().position(|a| a == "-i").unwrap();
    assert!(wl_pos < input_pos);
    assert_eq!(args[wl_pos + 1], "file");
    assert!(args.contains(&"-disposition:a:0".to_string()));
    assert!(args.contains(&"language=eng".to_string()));
    assert!(args.contains(&"title=Spanish".to_string()));

    // Subtitle muxing: MP4 -> mov_text, MKV -> srt, preserving -protocol_whitelist file
    let s_file = allowed_dir.join("en.srt");
    fs::write(&s_file, b"1\n00:00:00,000 --> 00:00:01,000\nhi\n").unwrap();
    let sub_inputs = vec![ValidatedFfmpegSubtitle {
        path: s_file.to_string_lossy().into_owned(),
        language: "eng".to_string(),
        label: "English".to_string(),
    }];
    let mp4_sub_args = build_ffmpeg_mux_args(
        &v_file.to_string_lossy(),
        &[ValidatedFfmpegAudio {
            path: a_file.to_string_lossy().into_owned(),
            language: "und".to_string(),
            label: String::new(),
            is_default: true,
        }],
        &sub_inputs,
        &final_ok.to_string_lossy(),
    );
    assert!(mp4_sub_args
        .windows(2)
        .any(|w| w == ["-protocol_whitelist", "file"]));
    assert!(mp4_sub_args.windows(2).any(|w| w == ["-map", "2:s:0"]));
    assert!(mp4_sub_args.windows(2).any(|w| w == ["-c:s", "mov_text"]));
    assert!(mp4_sub_args
        .windows(2)
        .any(|w| w == ["-metadata:s:s:0", "language=eng"]));
    assert!(mp4_sub_args
        .windows(2)
        .any(|w| w == ["-metadata:s:s:0", "title=English"]));

    let final_mkv = allowed_dir.join("final.mkv");
    let mkv_sub_args = build_ffmpeg_mux_args(
        &v_file.to_string_lossy(),
        &[ValidatedFfmpegAudio {
            path: a_file.to_string_lossy().into_owned(),
            language: "und".to_string(),
            label: String::new(),
            is_default: true,
        }],
        &sub_inputs,
        &final_mkv.to_string_lossy(),
    );
    assert!(mkv_sub_args
        .windows(2)
        .any(|w| w == ["-protocol_whitelist", "file"]));
    assert!(mkv_sub_args.windows(2).any(|w| w == ["-c:s", "srt"]));

    let final_webm = allowed_dir.join("final.webm");
    let webm_sub_args = build_ffmpeg_mux_args(
        &v_file.to_string_lossy(),
        &[ValidatedFfmpegAudio {
            path: a_file.to_string_lossy().into_owned(),
            language: "und".to_string(),
            label: String::new(),
            is_default: true,
        }],
        &sub_inputs,
        &final_webm.to_string_lossy(),
    );
    assert!(webm_sub_args
        .windows(2)
        .any(|w| w == ["-protocol_whitelist", "file"]));
    assert!(webm_sub_args.windows(2).any(|w| w == ["-c:s", "webvtt"]));

    let _ = fs::remove_dir_all(temp_dir);
}

#[test]
fn test_ytdlp_subtitle_and_embed_flags_and_injection_rejection() {
    assert_eq!(validate_subtitle_lang("en").unwrap(), "en");
    assert_eq!(validate_subtitle_lang("en-US").unwrap(), "en-US");
    assert_eq!(validate_subtitle_lang("zh_Hans").unwrap(), "zh_Hans");
    assert!(validate_subtitle_lang("-exec").is_err());
    assert!(validate_subtitle_lang("en,fr;rm").is_err());
    assert!(validate_subtitle_lang("en fr").is_err());
    assert!(validate_subtitle_lang("../en").is_err());
    assert!(validate_subtitle_lang("").is_err());
    assert!(validate_subtitle_lang(&"a".repeat(21)).is_err());

    let langs = vec!["en".to_string(), "es-MX".to_string(), "en".to_string()];
    let opts = YtdlpDownloadOptions {
        subtitle_langs: Some(&langs),
        include_auto_subs: true,
        embed_subs: true,
        embed_chapters: true,
        embed_thumbnail: true,
        ..Default::default()
    };
    let args = build_ytdlp_download_args_with_options(
        "https://example.com/playlist.m3u8",
        Path::new("/tmp/dl"),
        "out.mp4",
        Some("137"),
        false,
        &opts,
    );
    assert!(args.iter().any(|a| a == "--write-subs"));
    assert!(args.iter().any(|a| a == "--write-auto-subs"));
    assert!(args.windows(2).any(|w| w == ["--sub-langs", "en,es-MX"]));
    assert!(args
        .windows(2)
        .any(|w| w == ["--sub-format", "srt/vtt/best"]));
    assert!(args.iter().any(|a| a == "--embed-subs"));
    assert!(args.iter().any(|a| a == "--embed-chapters"));
    assert!(args.iter().any(|a| a == "--embed-thumbnail"));
    let dash_pos = args.iter().position(|a| a == "--").unwrap();
    let sub_pos = args.iter().position(|a| a == "--sub-langs").unwrap();
    assert!(sub_pos < dash_pos);

    // Without subtitle_langs, no --write-subs / --embed-subs emitted
    let no_sub_opts = YtdlpDownloadOptions {
        embed_subs: true,
        ..Default::default()
    };
    let no_sub_args = build_ytdlp_download_args_with_options(
        "https://example.com/playlist.m3u8",
        Path::new("/tmp/dl"),
        "out.mp4",
        None,
        false,
        &no_sub_opts,
    );
    assert!(!no_sub_args.iter().any(|a| a == "--write-subs"));
    assert!(!no_sub_args.iter().any(|a| a == "--embed-subs"));
}

#[test]
fn test_ytdlp_fallback_decision_and_outcome_selection() {
    let sidecar_ok = Ok(SidecarExecOutput {
        code: 0,
        stdout: "{\"id\":\"ok\"}".to_string(),
        stderr: String::new(),
    });
    assert!(!should_fallback_to_system_ytdlp(&sidecar_ok));
    assert_eq!(
        select_ytdlp_outcome(Some(sidecar_ok.clone()), None),
        sidecar_ok
    );

    // Non-zero sidecar exit does NOT trigger fallback (avoids masking HTTP 404 / video unavailable)
    let sidecar_nonzero = Ok(SidecarExecOutput {
        code: 1,
        stdout: String::new(),
        stderr: "ERROR: Signature extraction failed".to_string(),
    });
    assert!(!should_fallback_to_system_ytdlp(&sidecar_nonzero));
    let sys_ok = Ok(SidecarExecOutput {
        code: 0,
        stdout: "{\"id\":\"sys\"}".to_string(),
        stderr: String::new(),
    });
    assert_eq!(
        select_ytdlp_outcome(Some(sidecar_nonzero.clone()), Some(sys_ok.clone())),
        sys_ok
    );

    // Spawn error also triggers fallback
    let sidecar_spawn_err: Result<SidecarExecOutput, String> = Err("sidecar missing".to_string());
    assert!(should_fallback_to_system_ytdlp(&sidecar_spawn_err));
    assert_eq!(
        select_ytdlp_outcome(Some(sidecar_spawn_err.clone()), Some(sys_ok.clone())),
        sys_ok
    );

    // Timeouts and stdout overflows do NOT trigger a duplicate fallback run
    let sidecar_timeout: Result<SidecarExecOutput, String> =
        Err("pdm-yt-dlp timed out after 60s".to_string());
    assert!(!should_fallback_to_system_ytdlp(&sidecar_timeout));
    let sidecar_overflow: Result<SidecarExecOutput, String> =
        Err("pdm-yt-dlp stdout exceeded maximum allowed size (16 MiB)".to_string());
    assert!(!should_fallback_to_system_ytdlp(&sidecar_overflow));

    // When both fail, informative combined error is returned
    let sys_nonzero = Ok(SidecarExecOutput {
        code: 2,
        stdout: String::new(),
        stderr: "ERROR: Video unavailable".to_string(),
    });
    let err_both_nonzero =
        select_ytdlp_outcome(Some(sidecar_nonzero.clone()), Some(sys_nonzero)).unwrap_err();
    assert!(err_both_nonzero.contains("Video unavailable"));
    assert!(err_both_nonzero.contains("Signature extraction failed"));

    let err_sys_missing = select_ytdlp_outcome(
        Some(sidecar_nonzero),
        Some(Err("Failed to spawn yt-dlp: NotFound".to_string())),
    )
    .unwrap_err();
    assert!(err_sys_missing.contains("Signature extraction failed"));
    assert!(err_sys_missing.contains("NotFound"));

    // Node runtime arg inclusion and --no-playlist enforcement
    let with_node = build_ytdlp_extract_args_with_node(
        "https://www.youtube.com/watch?v=1&list=RD1&start_radio=1",
        true,
    );
    assert!(with_node.windows(2).any(|w| w == ["--js-runtimes", "node"]));
    let extract_dash = with_node.iter().position(|a| a == "--").unwrap();
    let extract_no_pl = with_node
        .iter()
        .position(|a| a == "--no-playlist")
        .expect("extract args must include --no-playlist");
    assert!(extract_no_pl < extract_dash);

    let without_node =
        build_ytdlp_extract_args_with_node("https://www.youtube.com/watch?v=1", false);
    assert!(!without_node.iter().any(|a| a == "--js-runtimes"));
    assert!(without_node.iter().any(|a| a == "--no-playlist"));

    let dl_with_node = build_ytdlp_download_args_with_node(
        "https://example.com/v.mp4",
        Path::new("/tmp/dl"),
        "out.mp4",
        Some("137"),
        true,
    );
    assert!(dl_with_node
        .windows(2)
        .any(|w| w == ["--js-runtimes", "node"]));
    let dl_dash = dl_with_node.iter().position(|a| a == "--").unwrap();
    let dl_no_pl = dl_with_node
        .iter()
        .position(|a| a == "--no-playlist")
        .expect("download args must include --no-playlist");
    assert!(dl_no_pl < dl_dash);
}

#[test]
fn test_parse_proc_children_pids_filters_invalid_and_self() {
    let parsed = parse_proc_children_pids("0 1 42 1000 abc -5 2048", 1000);
    assert_eq!(parsed, vec![42, 2048]);
}

#[test]
fn test_prune_orphaned_cookie_files_removes_only_pdm_jars() {
    let temp_dir =
        std::env::temp_dir().join(format!("pdm_test_cookie_prune_{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp_dir);
    fs::create_dir_all(&temp_dir).unwrap();

    let orphan = temp_dir.join("pdm-ytdlp-cookies-deadbeef.txt");
    let keep = temp_dir.join("unrelated-file.txt");
    fs::write(&orphan, b"stale").unwrap();
    fs::write(&keep, b"keep").unwrap();

    prune_orphaned_cookie_files_in_dir(&temp_dir);
    assert!(!orphan.exists());
    assert!(keep.exists());

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_prune_orphaned_proxy_config_files_removes_only_pdm_confs() {
    let temp_dir =
        std::env::temp_dir().join(format!("pdm_test_proxy_prune_{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp_dir);
    fs::create_dir_all(&temp_dir).unwrap();

    let orphan = temp_dir.join("pdm-ytdlp-proxy-deadbeef.conf");
    let keep = temp_dir.join("unrelated-file.conf");
    fs::write(&orphan, b"--proxy http://127.0.0.1:8080\n").unwrap();
    fs::write(&keep, b"keep").unwrap();

    #[cfg(unix)]
    let symlink_path = {
        let link = temp_dir.join("pdm-ytdlp-proxy-link.conf");
        std::os::unix::fs::symlink(&keep, &link).unwrap();
        link
    };

    prune_orphaned_proxy_config_files_in_dir(&temp_dir);
    assert!(!orphan.exists());
    assert!(keep.exists());
    #[cfg(unix)]
    assert!(fs::symlink_metadata(&symlink_path).is_ok());

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_should_use_bundled_ffmpeg_location_checks_sibling_ffprobe() {
    let temp_dir = std::env::temp_dir().join(format!("pdm_test_ffmpeg_loc_{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp_dir);
    fs::create_dir_all(&temp_dir).unwrap();

    let ffmpeg = temp_dir.join("pdm-ffmpeg");
    assert!(!should_use_bundled_ffmpeg_location(&ffmpeg, false));

    fs::write(&ffmpeg, b"#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&ffmpeg, fs::Permissions::from_mode(0o755)).unwrap();
    }

    // No sibling ffprobe: omit if system ffmpeg/ffprobe exists, use otherwise.
    assert!(!should_use_bundled_ffmpeg_location(&ffmpeg, true));
    assert!(should_use_bundled_ffmpeg_location(&ffmpeg, false));

    let ffprobe = temp_dir.join("ffprobe");
    fs::write(&ffprobe, b"#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
    }

    // With sibling ffprobe: use bundled ffmpeg even when system ffmpeg exists.
    assert!(should_use_bundled_ffmpeg_location(&ffmpeg, true));
    assert!(should_use_bundled_ffmpeg_location(&ffmpeg, false));

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_is_usable_sidecar_binary_rejects_empty_stub_and_missing() {
    let temp_dir =
        std::env::temp_dir().join(format!("pdm_test_sidecar_usable_{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp_dir);
    fs::create_dir_all(&temp_dir).unwrap();

    let missing = temp_dir.join("missing-bin");
    assert!(!is_usable_sidecar_binary(&missing));

    let empty_stub = temp_dir.join("empty-stub");
    fs::write(&empty_stub, b"").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&empty_stub, fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(!is_usable_sidecar_binary(&empty_stub));

    let real_bin = temp_dir.join("real-bin");
    fs::write(&real_bin, b"#!/bin/sh\necho ok\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&real_bin, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(!is_usable_sidecar_binary(&real_bin));
        fs::set_permissions(&real_bin, fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(is_usable_sidecar_binary(&real_bin));

    let _ = fs::remove_dir_all(temp_dir);
}

#[test]
fn test_format_system_only_ytdlp_error_is_clean() {
    let err_missing = select_ytdlp_outcome(
        None,
        Some(Err(
            "Failed to spawn yt-dlp: No such file or directory (os error 2)".to_string(),
        )),
    )
    .unwrap_err();
    assert_eq!(
            err_missing,
            "yt-dlp is not installed on this system. Install yt-dlp (and nodejs/deno for YouTube) to download streaming media."
        );
    assert!(!err_missing.to_ascii_lowercase().contains("sidecar"));

    let err_nonzero = select_ytdlp_outcome(
        None,
        Some(Ok(SidecarExecOutput {
            code: 1,
            stdout: String::new(),
            stderr: "ERROR: [youtube] No supported JavaScript runtime could be found".to_string(),
        })),
    )
    .unwrap_err();
    assert!(err_nonzero.starts_with("yt-dlp failed (code 1): "));
    assert!(!err_nonzero.to_ascii_lowercase().contains("sidecar"));
    assert!(err_nonzero.contains("nodejs or deno"));

    let huge_stderr = "E".repeat(1200);
    let err_huge = select_ytdlp_outcome(
        None,
        Some(Ok(SidecarExecOutput {
            code: 2,
            stdout: String::new(),
            stderr: huge_stderr,
        })),
    )
    .unwrap_err();
    assert!(err_huge.starts_with("yt-dlp failed (code 2): "));
    assert!(err_huge.ends_with("..."));
    assert!(err_huge.len() < 600);
}

#[test]
fn test_cookie_domain_for_host_scoping() {
    assert_eq!(
        cookie_domain_for_host("www.facebook.com").unwrap(),
        (".facebook.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("x.com").unwrap(),
        (".x.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("mobile.twitter.com").unwrap(),
        (".twitter.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("www.instagram.com").unwrap(),
        (".instagram.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("www.youtube.com").unwrap(),
        (".youtube.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("old.reddit.com").unwrap(),
        (".reddit.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("www.tiktok.com").unwrap(),
        (".tiktok.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("player.vimeo.com").unwrap(),
        (".vimeo.com".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("www.twitch.tv").unwrap(),
        (".twitch.tv".to_string(), true)
    );
    assert_eq!(
        cookie_domain_for_host("www.dailymotion.com").unwrap(),
        (".dailymotion.com".to_string(), true)
    );
    // Unlisted domains and multi-tenant suffixes MUST stay host-only
    assert_eq!(
        cookie_domain_for_host("alice.github.io").unwrap(),
        ("alice.github.io".to_string(), false)
    );
    assert_eq!(
        cookie_domain_for_host("shop.com.bd").unwrap(),
        ("shop.com.bd".to_string(), false)
    );
    assert_eq!(
        cookie_domain_for_host("bucket.s3.amazonaws.com").unwrap(),
        ("bucket.s3.amazonaws.com".to_string(), false)
    );
    assert_eq!(
        cookie_domain_for_host("www.bbc.co.uk").unwrap(),
        ("www.bbc.co.uk".to_string(), false)
    );
    assert_eq!(
        cookie_domain_for_host("evil-x.com").unwrap(),
        ("evil-x.com".to_string(), false)
    );
    assert_eq!(
        cookie_domain_for_host("127.0.0.1").unwrap(),
        ("127.0.0.1".to_string(), false)
    );
    assert_eq!(
        cookie_domain_for_host("[::1]").unwrap(),
        ("::1".to_string(), false)
    );
    assert!(cookie_domain_for_host("localhost").is_err());
    assert!(cookie_domain_for_host("sub.localhost").is_err());
    assert!(cookie_domain_for_host("printer.local").is_err());
    assert!(cookie_domain_for_host("intranet").is_err());
    assert!(cookie_domain_for_host("").is_err());
}

#[test]
fn test_format_netscape_cookies_sanitizes_and_bounds() {
    let https_url = reqwest::Url::parse("https://mobile.x.com/user/status/123").unwrap();
    let jar = format_netscape_cookies(
            "auth_token=abc123; __Host-csrf=tok99; ct0=xyz=456==; bad\nline=1; tab\tval=2; cr\r=3; nul\0=4; =empty; noeq; ok=final",
            &https_url,
        )
        .unwrap()
        .expect("cookie jar");
    let lines: Vec<&str> = jar.lines().collect();
    assert_eq!(lines[0], "# Netscape HTTP Cookie File");
    assert_eq!(lines[1], ".x.com\tTRUE\t/\tTRUE\t0\tauth_token\tabc123");
    assert_eq!(
        lines[2],
        "mobile.x.com\tFALSE\t/\tTRUE\t0\t__Host-csrf\ttok99"
    );
    assert_eq!(lines[3], ".x.com\tTRUE\t/\tTRUE\t0\tct0\txyz=456==");
    assert_eq!(lines[4], ".x.com\tTRUE\t/\tTRUE\t0\tok\tfinal");
    assert_eq!(lines.len(), 5);

    let gh_url = reqwest::Url::parse("https://alice.github.io/video").unwrap();
    let gh_jar = format_netscape_cookies("sid=gh", &gh_url)
        .unwrap()
        .expect("gh cookie jar");
    assert_eq!(
        gh_jar,
        "# Netscape HTTP Cookie File\nalice.github.io\tFALSE\t/\tTRUE\t0\tsid\tgh\n"
    );

    let ip_http_url = reqwest::Url::parse("http://127.0.0.1:8080/video").unwrap();
    let ip_jar = format_netscape_cookies("sid=hello", &ip_http_url)
        .unwrap()
        .expect("ip cookie jar");
    assert_eq!(
        ip_jar,
        "# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tsid\thello\n"
    );

    assert_eq!(
        format_netscape_cookies("   ; =noval ; bad\tpair=1", &https_url).unwrap(),
        None
    );

    let oversized = format!("tok={}", "a".repeat(MAX_COOKIE_HEADER_BYTES));
    assert!(format_netscape_cookies(&oversized, &https_url).is_err());
}

#[test]
fn test_build_ytdlp_extract_args_with_options_and_crlf_stripping() {
    let cookie_path = Path::new("/tmp/pdm-ytdlp-cookies-test.txt");
    let opts = YtdlpExtractOptions {
        cookies_path: Some(cookie_path),
        proxy_config_path: None,
        user_agent: Some("MyBrowser/1.0\r\nX-Injected: bad\0"),
        referrer: Some("https://x.com/user/status/1\r\nEvil: 1"),
    };
    let args = build_ytdlp_extract_args_with_options("https://x.com/user/status/1", false, &opts);
    let dash_dash = args.iter().position(|a| a == "--").unwrap();
    let cookies_pos = args.iter().position(|a| a == "--cookies").unwrap();
    let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
    let ref_pos = args.iter().position(|a| a == "--referer").unwrap();

    assert!(cookies_pos < dash_dash);
    assert!(ua_pos < dash_dash);
    assert!(ref_pos < dash_dash);
    assert_eq!(args[cookies_pos + 1], path_for_cli(cookie_path));
    assert_eq!(args[ua_pos + 1], "MyBrowser/1.0X-Injected: bad");
    assert_eq!(args[ref_pos + 1], "https://x.com/user/status/1Evil: 1");

    // Ensure raw Cookie header is never placed on argv
    assert!(!args
        .iter()
        .any(|a| a.to_ascii_lowercase().contains("cookie:")));

    // Default helper still appends `-- <url>` without auth flags
    let default_args = build_ytdlp_extract_args("https://x.com/user/status/1");
    assert!(default_args.ends_with(&["--".to_string(), "https://x.com/user/status/1".to_string(),]));
    assert!(!default_args.iter().any(|a| a == "--cookies"));

    // Leading-dash header values are omitted to prevent flag injection
    let bad_opts = YtdlpExtractOptions {
        cookies_path: None,
        proxy_config_path: None,
        user_agent: Some("--exec=bad"),
        referrer: Some("-flag"),
    };
    let plain =
        build_ytdlp_extract_args_with_options("https://x.com/user/status/1", false, &bad_opts);
    assert!(!plain.iter().any(|a| a == "--cookies"));
    assert!(!plain.iter().any(|a| a == "--user-agent"));
    assert!(!plain.iter().any(|a| a == "--referer"));
    assert_eq!(
        sanitize_extract_header_value(Some(&"u".repeat(2048)))
            .unwrap()
            .len(),
        MAX_EXTRACT_HEADER_VALUE_BYTES
    );
    // All ASCII control chars are stripped and whitespace is collapsed
    assert_eq!(
        sanitize_extract_header_value(Some("  Agent/1.0\x1b[31m\x07\x7f   Extra\tTab  ")),
        Some("Agent/1.0[31m ExtraTab".to_string())
    );
}

#[test]
fn test_temp_cookie_file_permissions_and_drop_cleanup() {
    let guard = TempCookieFile::create(b"# Netscape HTTP Cookie File\n").unwrap();
    let path = guard.path().to_path_buf();
    assert!(path.exists());
    assert!(path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("pdm-ytdlp-cookies-") && n.ends_with(".txt")));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    drop(guard);
    assert!(!path.exists());
}

#[test]
fn test_validate_task_id_strict_pattern() {
    assert_eq!(validate_task_id("task_1-ABC").unwrap(), "task_1-ABC");
    assert_eq!(validate_task_id(&"a".repeat(64)).unwrap().len(), 64);
    assert!(validate_task_id("").is_err());
    assert!(validate_task_id("   ").is_err());
    assert!(validate_task_id(&"a".repeat(65)).is_err());
    assert!(validate_task_id("task:1").is_err());
    assert!(validate_task_id("task/1").is_err());
    assert!(validate_task_id("task 1").is_err());
    assert!(validate_task_id("task\n1").is_err());
}

#[test]
fn test_sidecar_process_registry_lifecycle() {
    let registry = SidecarProcessRegistry::default();
    assert!(!registry.is_registered("missing"));
    assert!(!registry.cancel("missing"));

    let guard = RegistryCleanupGuard {
        registry: &registry,
        task_id: "never-inserted".to_string(),
        token: 999,
    };
    drop(guard);
    assert!(!registry.is_registered("never-inserted"));

    // Stale cleanup guard for run #1 must NOT evict resumed run #2 sharing the same task_id.
    let tok1 = registry.insert_token_only("shared-task");
    let tok2 = registry.insert_token_only("shared-task");
    assert_ne!(tok1, tok2);
    {
        let stale_guard = RegistryCleanupGuard {
            registry: &registry,
            task_id: "shared-task".to_string(),
            token: tok1,
        };
        drop(stale_guard);
    }
    assert!(registry.is_registered("shared-task"));
    assert!(registry.take_child_for_token("shared-task", tok1).is_none());

    // Matching guard for run #2 removes the entry cleanly.
    {
        let current_guard = RegistryCleanupGuard {
            registry: &registry,
            task_id: "shared-task".to_string(),
            token: tok2,
        };
        drop(current_guard);
    }
    assert!(!registry.is_registered("shared-task"));

    // kill_all on empty registry is safe and idempotent.
    registry.kill_all();
}

#[test]
fn test_should_fallback_to_system_ytdlp_blocks_cancel_and_stall() {
    assert!(!should_fallback_to_system_ytdlp(&Err(
        "Download cancelled".to_string()
    )));
    assert!(!should_fallback_to_system_ytdlp(&Err(
        "pdm-yt-dlp stalled (no output for 120s)".to_string()
    )));
    assert!(!should_fallback_to_system_ytdlp(&Err(
        "yt-dlp timed out after 60s".to_string()
    )));
    assert!(!should_fallback_to_system_ytdlp(&Err(
        "stdout exceeded maximum allowed size".to_string()
    )));
    assert!(should_fallback_to_system_ytdlp(&Err(
        "Failed to spawn pdm-yt-dlp: No such file or directory".to_string()
    )));
}

#[test]
fn test_build_ytdlp_download_args_with_options() {
    let cookie_path = Path::new("/tmp/pdm-ytdlp-cookies-dl.txt");
    let ffmpeg_path = Path::new("/opt/pdm/pdm-ffmpeg");
    let out_dir = Path::new("/tmp/downloads");
    let opts = YtdlpDownloadOptions {
        cookies_path: Some(cookie_path),
        user_agent: Some("TestUA/1.0\r\nBad: 1"),
        referrer: Some("https://example.com/watch"),
        ffmpeg_location: Some(ffmpeg_path),
        ..Default::default()
    };
    let args = build_ytdlp_download_args_with_options(
        "https://cdn.example.com/live/master.m3u8",
        out_dir,
        "stream.mp4",
        Some("best"),
        false,
        &opts,
    );
    let dash_dash = args.iter().position(|a| a == "--").unwrap();
    assert!(args.contains(&"--newline".to_string()));
    assert!(args.contains(&"--progress-template".to_string()));
    assert!(args.contains(&YTDLP_PROGRESS_TEMPLATE.to_string()));
    assert!(args.contains(&"--merge-output-format".to_string()));
    assert!(args.contains(&"mp4".to_string()));
    assert!(args.contains(&"--continue".to_string()));
    let ffmpeg_pos = args.iter().position(|a| a == "--ffmpeg-location").unwrap();
    assert_eq!(args[ffmpeg_pos + 1], path_for_cli(ffmpeg_path));
    let cookies_pos = args.iter().position(|a| a == "--cookies").unwrap();
    assert!(cookies_pos < dash_dash);
    assert_eq!(args[cookies_pos + 1], path_for_cli(cookie_path));
    let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
    assert_eq!(args[ua_pos + 1], "TestUA/1.0Bad: 1");
    let ref_pos = args.iter().position(|a| a == "--referer").unwrap();
    assert_eq!(args[ref_pos + 1], "https://example.com/watch");
    assert!(!args
        .iter()
        .any(|a| a.to_ascii_lowercase().contains("cookie:")));
}

#[test]
fn test_build_ytdlp_playlist_args_with_options_and_cap_validation() {
    let cookie_path = Path::new("/tmp/pdm-ytdlp-cookies-pl.txt");
    let opts = YtdlpExtractOptions {
        cookies_path: Some(cookie_path),
        proxy_config_path: None,
        user_agent: Some("PlaylistUA/1.0\r\nBad: 1"),
        referrer: Some("https://www.youtube.com/playlist?list=PL123"),
    };

    // Default cap is 50
    let default_args = build_ytdlp_playlist_args_with_options(
        "https://www.youtube.com/playlist?list=PL123",
        None,
        false,
        &YtdlpExtractOptions::default(),
    )
    .expect("default playlist args");
    assert!(default_args
        .windows(2)
        .any(|w| w == ["--playlist-end", "50"]));
    assert!(default_args.iter().any(|a| a == "--flat-playlist"));
    assert!(default_args.iter().any(|a| a == "--dump-single-json"));
    assert!(default_args.iter().any(|a| a == "--no-warnings"));
    assert!(default_args.iter().any(|a| a == "--no-exec"));
    assert!(!default_args.iter().any(|a| a == "--js-runtimes"));
    assert!(!default_args.iter().any(|a| a == "--cookies"));
    assert!(default_args.ends_with(&[
        "--".to_string(),
        "https://www.youtube.com/playlist?list=PL123".to_string()
    ]));

    // Explicit cap with options and cookie file hygiene
    let args = build_ytdlp_playlist_args_with_options(
        "https://www.youtube.com/playlist?list=PL123",
        Some(200),
        true,
        &opts,
    )
    .expect("valid playlist args");
    let dash_dash = args.iter().position(|a| a == "--").unwrap();
    let cookies_pos = args.iter().position(|a| a == "--cookies").unwrap();
    let ua_pos = args.iter().position(|a| a == "--user-agent").unwrap();
    let ref_pos = args.iter().position(|a| a == "--referer").unwrap();
    let end_pos = args.iter().position(|a| a == "--playlist-end").unwrap();
    assert!(end_pos < dash_dash);
    assert_eq!(args[end_pos + 1], "200");
    assert!(cookies_pos < dash_dash);
    assert_eq!(args[cookies_pos + 1], path_for_cli(cookie_path));
    assert!(ua_pos < dash_dash);
    assert_eq!(args[ua_pos + 1], "PlaylistUA/1.0Bad: 1");
    assert!(ref_pos < dash_dash);
    assert!(args.windows(2).any(|w| w == ["--js-runtimes", "node"]));
    assert!(!args
        .iter()
        .any(|a| a.to_ascii_lowercase().contains("cookie:")));

    // Boundary rejections
    assert!(build_ytdlp_playlist_args_with_options(
        "https://www.youtube.com/playlist?list=PL123",
        Some(0),
        false,
        &YtdlpExtractOptions::default(),
    )
    .is_err());
    assert!(build_ytdlp_playlist_args_with_options(
        "https://www.youtube.com/playlist?list=PL123",
        Some(201),
        false,
        &YtdlpExtractOptions::default(),
    )
    .is_err());
    assert!(build_ytdlp_playlist_args_with_options(
        "https://www.youtube.com/playlist?list=PL123",
        Some(1),
        false,
        &YtdlpExtractOptions::default(),
    )
    .is_ok());
}

#[test]
fn test_resolve_ytdlp_binary_order_managed_bundled_system() {
    let unique = format!(
        "pdm-ytdlp-order-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let dir = std::env::temp_dir().join(unique);
    fs::create_dir_all(&dir).unwrap();

    let make_exec = |name: &str| {
        let p = dir.join(name);
        fs::write(&p, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        }
        p
    };

    let managed = make_exec("managed-yt-dlp");
    let bundled = make_exec("bundled-yt-dlp");
    let system = make_exec("system-yt-dlp");

    // All three present -> managed wins
    assert_eq!(
        resolve_ytdlp_binary_order(Some(&managed), Some(&bundled), Some(&system)),
        YtdlpBinarySource::Managed(managed.clone())
    );

    // Managed absent -> bundled wins
    assert_eq!(
        resolve_ytdlp_binary_order(None, Some(&bundled), Some(&system)),
        YtdlpBinarySource::Bundled(bundled.clone())
    );

    // Only system present -> system wins
    assert_eq!(
        resolve_ytdlp_binary_order(None, None, Some(&system)),
        YtdlpBinarySource::System(system.clone())
    );

    // None present -> missing
    assert_eq!(
        resolve_ytdlp_binary_order(None, None, None),
        YtdlpBinarySource::Missing
    );

    // Symlinked managed override must be ignored
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let link = dir.join("managed-link");
        std::os::unix::fs::symlink(&system, &link).unwrap();
        assert!(!is_valid_managed_binary(&link));
        assert_eq!(
            resolve_ytdlp_binary_order(Some(&link), Some(&bundled), Some(&system)),
            YtdlpBinarySource::Bundled(bundled.clone())
        );

        // Group/world-writable managed override (0o777) must be rejected
        let writable = dir.join("managed-writable");
        fs::write(&writable, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
        fs::set_permissions(&writable, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(!is_valid_managed_binary(&writable));
        assert_eq!(
            resolve_ytdlp_binary_order(Some(&writable), Some(&bundled), Some(&system)),
            YtdlpBinarySource::Bundled(bundled.clone())
        );

        // Managed binary inside a symlinked parent bin/ directory must be rejected
        let real_bin = dir.join("real-bin");
        fs::create_dir_all(&real_bin).unwrap();
        let inside_real = real_bin.join("yt-dlp");
        fs::write(&inside_real, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
        fs::set_permissions(&inside_real, fs::Permissions::from_mode(0o755)).unwrap();
        let link_bin = dir.join("link-bin");
        std::os::unix::fs::symlink(&real_bin, &link_bin).unwrap();
        let via_symlink_dir = link_bin.join("yt-dlp");
        assert!(!is_valid_managed_binary(&via_symlink_dir));
        assert_eq!(
            resolve_ytdlp_binary_order(Some(&via_symlink_dir), Some(&bundled), Some(&system)),
            YtdlpBinarySource::Bundled(bundled.clone())
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_parse_ytdlp_version_and_prefer_system_when_gte_managed() {
    assert_eq!(parse_ytdlp_version("2025.01.26\n"), Some(vec![2025, 1, 26]));
    assert_eq!(
        parse_ytdlp_version("2025.01.26.232954"),
        Some(vec![2025, 1, 26, 232954])
    );
    // Reject incomplete or non-numeric suffixed tokens (fail closed)
    assert_eq!(parse_ytdlp_version("2025.01"), None);
    assert_eq!(parse_ytdlp_version("2025.01.26.dev0"), None);
    assert_eq!(parse_ytdlp_version("2025.01.26rc1"), None);
    assert_eq!(parse_ytdlp_version(""), None);

    // System >= managed -> prefer system
    assert!(should_prefer_system_ytdlp(
        Some(&[2025, 1, 26]),
        Some(&[2025, 2, 1])
    ));
    assert!(should_prefer_system_ytdlp(
        Some(&[2025, 1, 26]),
        Some(&[2025, 1, 26])
    ));
    assert!(should_prefer_system_ytdlp(
        Some(&[2025, 1, 26]),
        Some(&[2025, 1, 26, 232954])
    ));
    // Older system -> keep managed
    assert!(!should_prefer_system_ytdlp(
        Some(&[2025, 2, 1]),
        Some(&[2025, 1, 26])
    ));
    assert!(!should_prefer_system_ytdlp(
        Some(&[2025, 1, 26, 232954]),
        Some(&[2025, 1, 26])
    ));
    // Unparsed version on either side -> fail closed to managed
    assert!(!should_prefer_system_ytdlp(Some(&[2025, 1, 26]), None));
    assert!(!should_prefer_system_ytdlp(None, Some(&[2025, 2, 1])));
    assert!(!should_prefer_system_ytdlp(None, None));
}

#[test]
fn test_resolve_ytdlp_binary_order_with_versions_and_absent_bundled() {
    let unique = format!(
        "pdm-ytdlp-ver-order-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let dir = std::env::temp_dir().join(unique);
    fs::create_dir_all(&dir).unwrap();

    let make_exec = |name: &str| {
        let p = dir.join(name);
        fs::write(&p, b"#!/bin/sh\necho 2025.01.01\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        }
        p
    };

    let managed = make_exec("managed-yt-dlp");
    let system = make_exec("system-yt-dlp");
    let absent_bundled = dir.join("missing-pdm-yt-dlp");

    // System newer than managed with absent bundled -> System
    assert_eq!(
        resolve_ytdlp_binary_order_with_versions(
            Some(&managed),
            Some(&absent_bundled),
            Some(&system),
            Some(&[2025, 1, 26]),
            Some(&[2025, 2, 1]),
        ),
        YtdlpBinarySource::System(system.clone())
    );

    // System equal to managed with absent bundled -> System (no stale shadowing)
    assert_eq!(
        resolve_ytdlp_binary_order_with_versions(
            Some(&managed),
            Some(&absent_bundled),
            Some(&system),
            Some(&[2025, 1, 26]),
            Some(&[2025, 1, 26]),
        ),
        YtdlpBinarySource::System(system.clone())
    );

    // Managed newer than system -> Managed
    assert_eq!(
        resolve_ytdlp_binary_order_with_versions(
            Some(&managed),
            Some(&absent_bundled),
            Some(&system),
            Some(&[2025, 2, 1]),
            Some(&[2025, 1, 26]),
        ),
        YtdlpBinarySource::Managed(managed.clone())
    );

    // Absent bundled + absent managed + present system -> System
    assert_eq!(
        resolve_ytdlp_binary_order_with_versions(
            None,
            Some(&absent_bundled),
            Some(&system),
            None,
            None,
        ),
        YtdlpBinarySource::System(system.clone())
    );

    // Absent bundled + absent managed + absent system -> Missing
    assert_eq!(
        resolve_ytdlp_binary_order_with_versions(None, Some(&absent_bundled), None, None, None),
        YtdlpBinarySource::Missing
    );

    // Absent bundled ffmpeg never forces --ffmpeg-location
    assert!(!should_use_bundled_ffmpeg_location(
        &dir.join("missing-pdm-ffmpeg"),
        true
    ));
    assert!(!should_use_bundled_ffmpeg_location(
        &dir.join("missing-pdm-ffmpeg"),
        false
    ));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_wait_for_signal_or_deadline() {
    use std::sync::{Condvar, Mutex};

    let signal = Arc::new((Mutex::new(false), Condvar::new()));
    let start = Instant::now();
    let completed = wait_for_signal_or_deadline(&signal, Duration::from_millis(60));
    assert!(!completed);
    assert!(start.elapsed() >= Duration::from_millis(50));

    let sig_for_thread = Arc::clone(&signal);
    let notifier = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(20));
        let (lock, cvar) = &*sig_for_thread;
        let mut done = lock.lock().unwrap();
        *done = true;
        cvar.notify_all();
    });
    assert!(wait_for_signal_or_deadline(&signal, Duration::from_secs(2)));
    notifier.join().unwrap();

    // Already signaled returns immediately.
    assert!(wait_for_signal_or_deadline(
        &signal,
        Duration::from_millis(1)
    ));
}

#[test]
fn test_ytdlp_all_builders_enforce_ignore_config_first_and_no_exec() {
    let proxy_cfg = Path::new("/tmp/pdm-proxy.conf");
    let extract_opts = YtdlpExtractOptions {
        proxy_config_path: Some(proxy_cfg),
        ..Default::default()
    };
    let extract_args =
        build_ytdlp_extract_args_with_options("https://example.com/v", false, &extract_opts);
    assert_eq!(
        extract_args.first().map(String::as_str),
        Some("--ignore-config")
    );
    let cfg_pos = extract_args
        .iter()
        .position(|a| a == "--config-location")
        .unwrap();
    let no_exec_pos = extract_args.iter().position(|a| a == "--no-exec").unwrap();
    let dash_pos = extract_args.iter().position(|a| a == "--").unwrap();
    assert!(0 < cfg_pos && cfg_pos < no_exec_pos && no_exec_pos < dash_pos);

    let playlist_args = build_ytdlp_playlist_args_with_options(
        "https://example.com/list",
        Some(10),
        false,
        &extract_opts,
    )
    .expect("playlist args");
    assert_eq!(
        playlist_args.first().map(String::as_str),
        Some("--ignore-config")
    );
    let pl_cfg_pos = playlist_args
        .iter()
        .position(|a| a == "--config-location")
        .unwrap();
    let pl_no_exec_pos = playlist_args.iter().position(|a| a == "--no-exec").unwrap();
    let pl_dash_pos = playlist_args.iter().position(|a| a == "--").unwrap();
    assert!(0 < pl_cfg_pos && pl_cfg_pos < pl_no_exec_pos && pl_no_exec_pos < pl_dash_pos);

    let dl_opts = YtdlpDownloadOptions {
        proxy_config_path: Some(proxy_cfg),
        ..Default::default()
    };
    let dl_args = build_ytdlp_download_args_with_options(
        "https://example.com/v.mp4",
        Path::new("/tmp/dl"),
        "out.mp4",
        Some("137"),
        false,
        &dl_opts,
    );
    assert_eq!(dl_args.first().map(String::as_str), Some("--ignore-config"));
    assert!(dl_args.iter().any(|a| a == "--windows-filenames"));
    assert!(dl_args.iter().any(|a| a == "--no-overwrites"));
    assert!(dl_args.iter().any(|a| a == "--no-simulate"));
    assert!(dl_args
        .windows(2)
        .any(|w| w == ["--print", "after_move:PDM_FILEPATH:%(filepath)s"]));
    let dl_cfg_pos = dl_args
        .iter()
        .position(|a| a == "--config-location")
        .unwrap();
    let dl_no_exec_pos = dl_args.iter().position(|a| a == "--no-exec").unwrap();
    let dl_dash_pos = dl_args.iter().position(|a| a == "--").unwrap();
    assert!(0 < dl_cfg_pos && dl_cfg_pos < dl_no_exec_pos && dl_no_exec_pos < dl_dash_pos);
}

#[test]
fn test_parse_ytdlp_printed_filepath_validates_root_and_regular_file() {
    let base = std::env::temp_dir().join(format!(
        "pdm_ytdlp_fp_test_{}",
        crate::bridge::generate_ephemeral_token().unwrap()
    ));
    let allowed = base.join("dl");
    let outside = base.join("outside");
    fs::create_dir_all(&allowed).unwrap();
    fs::create_dir_all(&outside).unwrap();

    let good = allowed.join("final.mp4");
    let bad = outside.join("evil.mp4");
    fs::write(&good, b"mp4").unwrap();
    fs::write(&bad, b"evil").unwrap();

    let roots = vec![allowed.canonicalize().unwrap()];
    let stdout_ok = format!(
        "PDM_PROGRESS:10|10|10|5|100%\nPDM_FILEPATH:{}\n",
        good.display()
    );
    assert_eq!(
        parse_ytdlp_printed_filepath(&stdout_ok, &roots),
        Some(path_for_cli(&good.canonicalize().unwrap()))
    );

    let stdout_outside = format!("PDM_FILEPATH:{}\n", bad.display());
    assert!(parse_ytdlp_printed_filepath(&stdout_outside, &roots).is_none());

    let stdout_trav = format!("PDM_FILEPATH:{}/../outside/evil.mp4\n", allowed.display());
    assert!(parse_ytdlp_printed_filepath(&stdout_trav, &roots).is_none());

    #[cfg(unix)]
    {
        let link = allowed.join("link.mp4");
        std::os::unix::fs::symlink(&good, &link).unwrap();
        let stdout_link = format!("PDM_FILEPATH:{}\n", link.display());
        assert!(parse_ytdlp_printed_filepath(&stdout_link, &roots).is_none());
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn test_ytdlp_builders_include_no_cache_dir_before_separator() {
    let extract_args = build_ytdlp_extract_args_with_options(
        "https://example.com/v",
        false,
        &YtdlpExtractOptions::default(),
    );
    let extract_nc = extract_args
        .iter()
        .position(|a| a == "--no-cache-dir")
        .expect("extract missing --no-cache-dir");
    assert!(extract_nc < extract_args.iter().position(|a| a == "--").unwrap());

    let playlist_args = build_ytdlp_playlist_args_with_options(
        "https://example.com/p",
        Some(5),
        false,
        &YtdlpExtractOptions::default(),
    )
    .expect("playlist args");
    let playlist_nc = playlist_args
        .iter()
        .position(|a| a == "--no-cache-dir")
        .expect("playlist missing --no-cache-dir");
    assert!(playlist_nc < playlist_args.iter().position(|a| a == "--").unwrap());

    let dl_args = build_ytdlp_download_args_with_options(
        "https://example.com/v.m3u8",
        Path::new("/tmp"),
        "v.mp4",
        None,
        false,
        &YtdlpDownloadOptions::default(),
    );
    let dl_nc = dl_args
        .iter()
        .position(|a| a == "--no-cache-dir")
        .expect("download missing --no-cache-dir");
    assert!(dl_nc < dl_args.iter().position(|a| a == "--").unwrap());
}

#[test]
fn test_progress_emit_throttle_caps_rate_and_flushes_transitions() {
    let mut throttle = ProgressEmitThrottle::new(PROGRESS_EMIT_MIN_INTERVAL);
    let mut emitted = Vec::new();
    let t0 = Instant::now();

    throttle.handle_line("PDM_PROGRESS:10|100|100|10|10%".to_string(), t0, |l| {
        emitted.push(l)
    });
    throttle.handle_line(
        "PDM_PROGRESS:20|100|100|10|20%".to_string(),
        t0 + Duration::from_millis(20),
        |l| emitted.push(l),
    );
    throttle.handle_line(
        "PDM_PROGRESS:30|100|100|10|30%".to_string(),
        t0 + Duration::from_millis(50),
        |l| emitted.push(l),
    );
    assert_eq!(emitted, vec!["PDM_PROGRESS:10|100|100|10|10%"]);

    // Once min interval elapses, next progress line emits immediately
    throttle.handle_line(
        "PDM_PROGRESS:40|100|100|10|40%".to_string(),
        t0 + Duration::from_millis(105),
        |l| emitted.push(l),
    );
    assert_eq!(
        emitted,
        vec![
            "PDM_PROGRESS:10|100|100|10|10%",
            "PDM_PROGRESS:40|100|100|10|40%",
        ]
    );

    // Coalesced progress flushes ahead of a status transition line
    throttle.handle_line(
        "PDM_PROGRESS:50|100|100|10|50%".to_string(),
        t0 + Duration::from_millis(120),
        |l| emitted.push(l),
    );
    throttle.handle_line(
        "[Merger] Merging formats into \"out.mp4\"".to_string(),
        t0 + Duration::from_millis(130),
        |l| emitted.push(l),
    );
    assert_eq!(
        emitted,
        vec![
            "PDM_PROGRESS:10|100|100|10|10%",
            "PDM_PROGRESS:40|100|100|10|40%",
            "PDM_PROGRESS:50|100|100|10|50%",
            "[Merger] Merging formats into \"out.mp4\"",
        ]
    );

    // Trailing pending progress flushes on EOF/completion
    throttle.handle_line(
        "PDM_PROGRESS:90|100|100|10|90%".to_string(),
        t0 + Duration::from_millis(140),
        |l| emitted.push(l),
    );
    throttle.flush(|l| emitted.push(l));
    assert_eq!(
        emitted.last().map(String::as_str),
        Some("PDM_PROGRESS:90|100|100|10|90%")
    );

    // Final progress lines bypass throttle immediately
    throttle.handle_line(
        "PDM_PROGRESS:100|100|100|10|100%".to_string(),
        t0 + Duration::from_millis(145),
        |l| emitted.push(l),
    );
    assert_eq!(
        emitted.last().map(String::as_str),
        Some("PDM_PROGRESS:100|100|100|10|100%")
    );
}
