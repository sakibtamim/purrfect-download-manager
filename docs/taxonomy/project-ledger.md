# Purrfect Download Manager — Project Ledger

## Milestone 2 Handoff & Architecture Decisions (2026-11-23)

### Architectural Decision Records
- **ADR-2026-001 (Compact Viewport Density)**:
  Standardized window boundaries to `700×450` minimum (`920×560` default). Replaced horizontal-scroll layouts with auto-collapsing table rows, responsive flex containers, and dual Table/Card view toggles.
- **ADR-2026-002 (Dual-Engine Browser Interception)**:
  Decoupled browser extension download listeners: Chromium uses `chrome.downloads.onDeterminingFilename` to cancel browser transfers and route to PDM; Firefox Gecko uses `browser.downloads.onCreated` with immediate `browser.downloads.cancel()` to bypass Gecko MV3 constraints.
- **ADR-2026-003 (Wayland Surface Hitbox Recovery via Resizable Toggle)**:
  Mitigated Wayland window decoration grip hitbox drops on un-minimize / restore by programmatically cycling Tauri window resizability state (`set_resizable(false)` -> `set_resizable(true)`) after visibility change events.

## Audit Hardening Remediation (`fix/audit-hardening`, 2026-12-28)
- **Extension Bridge Auth**: Enforcing `Host` validation, `Origin`/extension-ID allowlisting (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`), and pairing token (`X-PDM-Token`) authentication.
- **SSRF Protection**: DNS-resolving outbound URL validation blocking loopback, private, and link-local IP ranges.
- **Repo & Rules Hygiene**: Removed 8 unreferenced `public/` assets, `test_server.js`, and unused `types/` declarations; scoped task-specific `.agents/rules/` to `trigger: manual`; aligned `tsconfig.json`/`eslint.config.mjs` ignores and synced docs.

### Empirical Quality Baseline
- **Automated Tests**: 252+ Vitest tests (`pnpm test`) and 63+ Rust tests (`cargo test --manifest-path src-tauri/Cargo.toml`).
- **Static Quality**: `pnpm lint`, `pnpm typecheck`, and `cargo clippy --manifest-path src-tauri/Cargo.toml`.
- **Runtime Build**: Clean Next.js 16 / Turbopack bundle verification.
