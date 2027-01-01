    use std::fs;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::*;

    #[test]
    fn test_sha256_nist_vectors() {
        // Empty string
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // "abc"
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // Multi-block 448-bit padding boundary (56 bytes)
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // Streaming / chunked update across block boundaries
        let mut h = Sha256::new();
        let data = b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
        for chunk in data.chunks(7) {
            h.update(chunk);
        }
        assert_eq!(
            h.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // 1,000,000 'a' bytes (standard NIST FIPS 180-4 long vector)
        let mut big = Sha256::new();
        let chunk = [b'a'; 1024];
        let mut remaining = 1_000_000usize;
        while remaining > 0 {
            let n = remaining.min(chunk.len());
            big.update(&chunk[..n]);
            remaining -= n;
        }
        assert_eq!(
            big.finalize_hex(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn test_parse_sha256_sums_for_asset() {
        let valid_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let upper_hash = valid_hash.to_ascii_uppercase();
        let sums = format!(
            "# comment line\n\
             {}  yt-dlp_linux\n\
             {} *yt-dlp_macos\n\
             {}  ../yt-dlp_evil\n",
            valid_hash, upper_hash, valid_hash
        );

        assert_eq!(
            parse_sha256_sums_for_asset(&sums, "yt-dlp_linux").unwrap(),
            valid_hash
        );
        assert_eq!(
            parse_sha256_sums_for_asset(&sums, "yt-dlp_macos").unwrap(),
            valid_hash
        );
        assert!(parse_sha256_sums_for_asset(&sums, "yt-dlp.exe").is_err());
        assert!(parse_sha256_sums_for_asset(&sums, "../yt-dlp_evil").is_err());
        assert!(parse_sha256_sums_for_asset(&sums, "a/b").is_err());
        assert!(parse_sha256_sums_for_asset("notahash  yt-dlp_linux\n", "yt-dlp_linux").is_err());
        assert!(parse_sha256_sums_for_asset(
            &format!(
                "{}  yt-dlp_linux\n{}  yt-dlp_linux\n",
                valid_hash, "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
            ),
            "yt-dlp_linux"
        )
        .is_err());
    }

    #[test]
    fn test_redact_log_line() {
        let raw = "GET https://alice:s3cr3t@cdn.example.com/file.mp4?token=abc&sig=xyz\n\
                   Authorization: Bearer eyJhbGciOiJIUzI1NiJ9\n\
                   Proxy-Authorization: Basic YWJjOmRlZg==\n\
                   Cookie: session=supersecret; other=val2\n\
                   rpc-secret=myrpc123\n\
                   path=/home/sakib/Downloads/foo.bin";
        let redacted = redact_log_line(raw, Some("/home/sakib"));

        assert!(!redacted.contains("s3cr3t"), "got: {redacted}");
        assert!(!redacted.contains("token=abc"), "got: {redacted}");
        assert!(!redacted.contains("sig=xyz"), "got: {redacted}");
        assert!(
            !redacted.contains("eyJhbGciOiJIUzI1NiJ9"),
            "got: {redacted}"
        );
        assert!(!redacted.contains("YWJjOmRlZg=="), "got: {redacted}");
        assert!(!redacted.contains("supersecret"), "got: {redacted}");
        assert!(!redacted.contains("val2"), "got: {redacted}");
        assert!(!redacted.contains("myrpc123"), "got: {redacted}");
        assert!(!redacted.contains("/home/sakib"), "got: {redacted}");
        assert!(redacted.contains("<redacted>@cdn.example.com/file.mp4?<redacted>"));
        assert!(redacted.contains("Authorization: Bearer <redacted>"));
        assert!(redacted.contains("Proxy-Authorization: Basic <redacted>"));
        assert!(redacted.contains("Cookie: <redacted>"));
        assert!(redacted.contains("rpc-secret=<redacted>"));
        assert!(redacted.contains("~/Downloads/foo.bin"));

        // Must not corrupt sibling username prefix
        assert_eq!(
            redact_log_line("/home/sakib2/file", Some("/home/sakib")),
            "/home/sakib2/file"
        );

        // Digest header, comma-delimited signed URL query, hyphenated keys, CLI flags
        let extended = "GET https://cdn.example.com/v.mp4?sig=aaa,bbb;exp=123\n\
                        Authorization: Digest username=\"alice\", realm=\"app\", nonce=\"n999\", response=\"deadbeef\"\n\
                        x-api-key=superkey123 api-key: key456 access-token=acc789 refresh-token=ref000\n\
                        aria2c --rpc-secret s3cr3t --password pw123 --all-proxy-passwd px123";
        let ext_redacted = redact_log_line(extended, Some("/home/sakib"));
        for secret in [
            "aaa",
            "bbb",
            "exp=123",
            "alice",
            "n999",
            "deadbeef",
            "superkey123",
            "key456",
            "acc789",
            "ref000",
            "s3cr3t",
            "pw123",
            "px123",
        ] {
            assert!(
                !ext_redacted.contains(secret),
                "leaked {secret:?} in {ext_redacted}"
            );
        }
        assert!(ext_redacted.contains("v.mp4?<redacted>"));
        assert!(ext_redacted.contains("Authorization: Digest <redacted>"));
        assert!(ext_redacted.contains("--rpc-secret <redacted>"));
    }

    #[test]
    fn test_validate_ytdlp_release_download_url() {
        assert!(validate_ytdlp_release_download_url(
            "https://github.com/yt-dlp/yt-dlp/releases/download/2025.01.26/yt-dlp_linux"
        )
        .is_ok());
        assert!(validate_ytdlp_release_download_url(
            "https://github.com/yt-dlp/yt-dlp/releases/download/2025.01.26/SHA2-256SUMS"
        )
        .is_ok());
        // Reject wrong repository, wrong scheme, wrong host, or redirect-like userinfo
        assert!(validate_ytdlp_release_download_url(
            "https://github.com/evil/yt-dlp/releases/download/2025.01.26/yt-dlp_linux"
        )
        .is_err());
        assert!(validate_ytdlp_release_download_url(
            "http://github.com/yt-dlp/yt-dlp/releases/download/2025.01.26/yt-dlp_linux"
        )
        .is_err());
        assert!(validate_ytdlp_release_download_url(
            "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_remove_managed_ytdlp_rejects_symlinked_parent() {
        let unique = format!(
            "pdm-reset-symlink-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        let real_bin = dir.join("real-bin");
        fs::create_dir_all(&real_bin).unwrap();
        let victim = real_bin.join("yt-dlp");
        fs::write(&victim, b"do-not-delete").unwrap();
        let link_bin = dir.join("link-bin");
        std::os::unix::fs::symlink(&real_bin, &link_bin).unwrap();

        assert!(remove_managed_ytdlp_at(&link_bin.join("yt-dlp")).is_err());
        assert!(victim.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_diagnostics_log_buffer_ring_cap() {
        let buf = DiagnosticsLogBuffer::default();
        for i in 0..250 {
            buf.push_with_home("info", "test", &format!("entry {}", i), Some("/home/u"));
        }
        let entries = buf.entries();
        assert_eq!(entries.len(), MAX_LOG_ENTRIES);
        assert_eq!(entries.first().unwrap().message, "entry 50");
        assert_eq!(entries.last().unwrap().message, "entry 249");
    }

    #[test]
    fn test_is_newer_semver() {
        assert!(is_newer_semver("0.1.2", "0.1.3"));
        assert!(is_newer_semver("0.1.2", "v0.2.0"));
        assert!(is_newer_semver("v0.1.2", "1.0.0"));
        assert!(is_newer_semver("0.2.0-rc.1", "0.2.0"));
        assert!(is_newer_semver("0.2.0-alpha.2", "0.2.0-alpha.10"));
        assert!(!is_newer_semver("0.1.2", "0.1.2"));
        assert!(!is_newer_semver("0.2.0", "0.1.9"));
        assert!(!is_newer_semver("0.2.0", "0.2.0-rc.1"));
        assert!(!is_newer_semver("invalid", "1.0.0"));
    }

    #[test]
    fn test_is_allowed_github_host() {
        assert!(is_allowed_github_host("api.github.com"));
        assert!(is_allowed_github_host("API.GITHUB.COM."));
        assert!(is_allowed_github_host("github.com"));
        assert!(is_allowed_github_host("objects.githubusercontent.com"));
        assert!(is_allowed_github_host(
            "release-assets.githubusercontent.com"
        ));
        assert!(!is_allowed_github_host("api.github.com.evil.com"));
        assert!(!is_allowed_github_host(
            "release-assets.githubusercontent.com.evil.com"
        ));
        assert!(!is_allowed_github_host("evilgithub.com"));
        assert!(!is_allowed_github_host("127.0.0.1"));
        assert!(!is_allowed_github_host("localhost"));
    }

    #[test]
    fn test_version_parsers() {
        assert_eq!(
            parse_aria2_version_string("aria2 version 1.37.0\nCopyright"),
            Some("1.37.0".to_string())
        );
        assert_eq!(
            parse_ytdlp_version_string("2025.01.26\n"),
            Some("2025.01.26".to_string())
        );
        assert_eq!(
            parse_ffmpeg_version_string("ffmpeg version n7.1 Copyright (c) 2000-2024"),
            Some("n7.1".to_string())
        );
        assert_eq!(
            parse_node_version_string("v22.12.0\n"),
            Some("22.12.0".to_string())
        );
        assert_eq!(
            parse_deno_version_string("deno 2.1.4 (stable, release, x86_64)"),
            Some("2.1.4".to_string())
        );
    }

    #[test]
    fn test_format_timestamp_and_now_local_format() {
        assert_eq!(format_timestamp(0), "1970-01-01 00:00:00");
        assert_eq!(format_timestamp(1_700_000_000), "2023-11-14 22:13:20");

        let ts = now_local_timestamp();
        assert!(!ts.ends_with('Z'), "unexpected trailing Z in {ts:?}");
        assert!(!ts.contains('T'), "unexpected T separator in {ts:?}");
        let bytes = ts.as_bytes();
        assert_eq!(bytes.len(), 19, "expected YYYY-MM-DD HH:MM:SS, got {ts:?}");
        assert_eq!(bytes[4], b'-');
        assert_eq!(bytes[7], b'-');
        assert_eq!(bytes[10], b' ');
        assert_eq!(bytes[13], b':');
        assert_eq!(bytes[16], b':');
        for idx in [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18] {
            assert!(bytes[idx].is_ascii_digit(), "non-digit at {idx} in {ts:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_probe_timeout_kills_hung_subprocess() {
        let start = Instant::now();
        let res = run_probe_with_timeout(
            Path::new("/bin/sh"),
            &["-c", "sleep 10"],
            Duration::from_millis(200),
        );
        assert!(res.is_none());
        assert!(start.elapsed() < Duration::from_secs(3));
    }
