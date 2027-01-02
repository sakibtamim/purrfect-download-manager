---
trigger: always_on
---

# Security Standards

## 1. Dependencies

- Check vulnerabilities when adding or upgrading packages (`pnpm audit`).
- Do not introduce new high/critical vulnerabilities.
- Prioritize security updates for core runtime dependencies.

## 2. Platform-Specific Concerns

- This project is a desktop application with a Tauri (Rust) backend:
  - Validate any filesystem access performed by Tauri commands and sidecars; avoid broad
    directory writes and enforce strict path sanitization.
  - Treat spawned sidecar binaries (`aria2c`, `yt-dlp`, `ffmpeg`) as untrusted inputs
    for command arguments—sanitize and validate all external inputs.
  - Communicate with the companion browser extension strictly via Native Messaging
    (`com.purrfectsoftwareltd.pdm`) over a single-instance owner-only (`0600`) Unix domain socket
    (zero localhost extension TCP port; keep `aria2c` JSON-RPC internal with an ephemeral per-session
    `--rpc-secret`).
  - Reject private/loopback/link-local targets during outbound URL fetches via DNS-resolving SSRF checks.

## 3. Secrets and Environment

- Never hardcode credentials, tokens, or secrets in source files.
- Keep local environment overrides in `.env.local` (never commit secrets).
- For desktop builds, ensure secrets injected into build artifacts are handled
  per platform best practices (e.g., do not embed long-lived credentials in
  distributed binaries).

## 4. Release Checks

- Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` as part of release validation. Add
  `cargo test --manifest-path src-tauri/Cargo.toml`, `cargo clippy --manifest-path src-tauri/Cargo.toml`,
  and platform-specific Tauri builds when preparing release artifacts.
- For security-relevant changes, include tests or validation steps that prove
  the behavior is enforced.
