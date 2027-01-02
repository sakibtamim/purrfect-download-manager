# Purrfect Download Manager (PDM) 🐾

A fast, modern desktop download manager built with **Tauri v2** and **Next.js 16**, powered by **aria2**, **yt-dlp**, and **ffmpeg**.

---

## Overview

Purrfect Download Manager is a cross-platform desktop application designed for high-throughput, reliable downloading. It couples the raw performance of the `aria2` engine with modern web technologies (React 19, Tailwind CSS v4, Zustand) and native operating system integration (system tray, taskbar progress, dynamic drive detection).

---

## Features

### Core Transfer Engine
* **Multi-Connection Acceleration**: Utilizes `aria2` to dynamically segment files and establish multiple parallel connections per server for maximum bandwidth utilization.
* **Global & Per-Download Speed Limits**: Configure global or per-task download speed caps plus queue priority reordering (`Move to Top/Up/Down/Bottom`).
* **Expired-Link Recovery**: Refresh download addresses on paused/waiting (`changeUri`) or error/removed tasks (preserving `.aria2` partial chunks) with cross-origin credential stripping.
* **Multi-URL Paste & Queue Import/Export**: Paste multiple URLs or import/export `.txt`/`.json` queues directly into the batch queue modal via hardened native Rust dialogs.
* **Post-Queue Actions & Time-of-Day Scheduler**: Run `notify`, `quit`, `sleep`, or `shutdown` when the queue drains (20s safety countdown, error skip for power actions), and enforce local wall-clock bandwidth schedules from Rust (survives hidden tray throttling and engine restarts).
* **HTTP/HTTPS Proxy Routing**: Configure ordered per-domain rules (`direct` / `pool` / proxy) with `0600` credential storage and an authenticated loopback forwarder for `aria2c`. *(SOCKS5 upstream support and OS keychain storage are planned/gated on optional dependencies.)*
* **Persistent Session State**: Active download queues and session metadata automatically persist to disk, resuming seamlessly across application restarts.
* **Collision-Safe Renaming, Templates & Duplicate Detection**: Apply safe filename templates (`{name}`, `{ext}`, `{domain}`, `{category}`, `{date}`, `{resolution}`), detect duplicate URL/size transfers with Rename / Replace List Entry / Reveal options, and apply collision-resistant numbering (`(1)`, `(2)`, etc.).
* **Safe Deep Deletion & Auto-Category Routing**: Route downloads automatically by domain, extension, or category folder (`Software`, `Media`, `Documents`, `Archives`, `Other`) with scoped deletion protecting primary files, companion streams, control files (`.aria2`), and configured category roots.

### Multi-Drive & Storage Management
* **Dynamic Drive Discovery**: Automatically probes mounted physical storage volumes on Linux (`/mnt/*`, `/run/media/*`, `$HOME`, `/`), Windows drive letters (`C:\`, `D:\`), and macOS volumes (`/Volumes/*`).
* **Live Storage Metrics**: Queries live total and free space via OS filesystem statistics (`statvfs`), unescaping volume labels from `/dev/disk/by-label/*`.
* **Quick-Select Storage Pills**: Interactive drive shortcuts in the download confirmation modal and settings allow instant destination switching without manual navigation.
* **Folder Picker Breakout**: Automatically seeds folder dialogs with the target drive's path (`defaultPath`), eliminating the `$HOME` folder trap on desktop portal dialogs.

### Media Extraction & Web Tools
* **Stream Extraction & Native HLS/DASH**: Paste media or `.m3u8`/`.mpd` manifest links; PDM resolves direct streams or downloads adaptive HLS/DASH via `yt-dlp` with live progress, stall watchdog, cancel/exit cleanup, and `.part` fragment cleanup.
* **Adaptive Stream Multiplexing & Subtitles**: Automatically detects separate video/audio tracks and manual/auto subtitles, downloading sidecar `.srt`/`.vtt` files or embedding subtitles (`mov_text`/`webvtt`/`srt`) and metadata via bundled `ffmpeg`.
* **Opt-In Playlist & Channel Queue Picker**: Detect playlist/channel URLs and extract up to 200 items with `--flat-playlist`, quality presets, and bounded concurrent queueing.
* **Web Link Scanning (via Browser Extension)**: Scan downloadable media, documents, and archives from the active browser tab using the companion browser extension and queue them into PDM.

### Desktop & OS Integration
* **Customizable Keyboard Shortcuts & Command Palette**: Cross-platform `Ctrl/Cmd+K` Command Palette, `Ctrl/Cmd+N` New Download, `Ctrl/Cmd+F` Search, `Space` Pause/Resume, `Delete` confirm-delete dialog, and layered `Escape`, with an in-app keycap recorder to rebind shortcuts.
* **Pinned Settings Sub-Tabs & Friendly Advanced View**: Settings are organized into **5 pinned sub-tabs** (`General`, `Downloads`, `Network`, `Extension`, `Advanced`). The Advanced tab shows friendly engine status and companion binary summaries (`aria2c`/`yt-dlp`/`ffmpeg`/`node`) with raw endpoints and file paths hidden behind technical toggles, alongside a read-only PDM release check and an optional SHA-256-verified managed `yt-dlp` updater that leaves system packages untouched. *(Binary PDM self-update, clipboard monitor, and BitTorrent/magnet support remain deferred.)*
* **Taskbar Progress Indicator**: Reflects active queue progress, pause states, and error alerts directly on the native OS taskbar and dock icons.
* **System Tray Service**: Runs quietly in the background with a live tray menu displaying transfer rates, queue counts, and quick pause/resume controls. Closing the main window cleanly minimizes to tray.
* **Slide-Over Inspector**: Slide-over drawer providing chunk visualization, transfer metrics, connection statuses, and one-click file reveal in your system file manager (Explorer, Finder, xdg-open).
* **Dual Layout Options**: High-density tabular view with zero horizontal scrolling (optimized for viewports down to `700×450`, default `920×560`) and a grid card view.
* **Desktop Notifications**: System notifications for completed, failed, or staged downloads requiring operator confirmation.

### Companion Browser Extension
* **Cross-Browser Support**: Manifest V3 extension compatible with Chromium-based browsers (Chrome, Edge, Brave) and Mozilla Firefox.
* **Download Interception**: Automatically intercepts browser download requests, passing URLs, suggested filenames, referrers, and cookies to PDM.
* **Context Menu Actions**: Right-click web links, images, or media to queue downloads directly into PDM.

---

## Security Architecture

* **Dynamic Port Allocation**: Automatically probes and claims free local ports (`6800..=6820`) for the Aria2 RPC daemon to prevent port collisions.
* **Mandatory Ephemeral Tokens**: Secures all Aria2 JSON-RPC communication behind high-entropy, per-session authentication secrets (`--rpc-secret`).
* **Zero Wildcard CORS**: Aria2 RPC daemon restricts origin permissions; webview communication routes over native Rust sockets via `@tauri-apps/plugin-http` to shield the RPC port from browser web pages.
* **Native Messaging Extension Bridge**: The companion extension connects strictly via browser Native Messaging (`com.purrfectsoftwareltd.pdm`) over a single-instance owner-only (`0600`) Unix domain socket — zero localhost extension TCP port and zero pairing token copy-paste. (`aria2c` JSON-RPC still binds locally on `127.0.0.1:6800–6820` with an ephemeral per-session `--rpc-secret`.)
* **DNS-Resolving SSRF Defense & Proxy Isolation**: Outbound fetch paths block loopback, private, and link-local IP ranges before connecting; local/private proxies require explicit opt-in (`allowLocalProxy`), proxy passwords stay in `0600` storage (never passed to `aria2c` via `all-proxy-passwd`), and `yt-dlp` uses `0600` RAII temp `--config-location` files.
* **SHA-256 Verified Managed `yt-dlp` & Internal Redacted Log Buffer**: Managed `yt-dlp` updates enforce host-pinned GitHub HTTPS, release-download prefix checks, streaming byte caps, pure-Rust FIPS 180-4 `SHA2-256SUMS` verification, `0700`/`0600` symlink-checked atomic swaps, and a backend-only 200-entry redacted log buffer.
* **Path Traversal Defense & Scoped Deletion**: Filename sanitization and templates strip traversal sequences, separators, and control characters; queue import/export opens dialogs inside Rust (2 MB cap, `O_NOFOLLOW`, app dirs blocked); deletion whitelists protect configured download roots and their ancestors.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Desktop Framework** | [Tauri v2](https://v2.tauri.app/) (Rust) |
| **Frontend Framework** | [Next.js 16](https://nextjs.org/) (App Router, Turbopack, React 19) |
| **Styling & Components** | [Tailwind CSS v4](https://tailwindcss.com/), [shadcn/ui](https://ui.shadcn.com/), Lucide Icons |
| **State Management** | [Zustand](https://github.com/pmndrs/zustand) |
| **Core Engines** | [aria2](https://aria2.github.io/), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [ffmpeg](https://ffmpeg.org/) (sidecar processes) |
| **Testing** | [Vitest](https://vitest.dev/), Cargo Test |
| **Package Manager** | [pnpm](https://pnpm.io/) |

---

## Getting Started

### Prerequisites

* **Node.js**: `>=20.18.0` or `>=22.12.0`
* **pnpm**: `>=10.0.0` (`corepack enable && corepack prepare pnpm@10 --activate`)
* **Rust Toolchain**: Stable (`rustup default stable`)
* **System Dependencies (Linux)**:
  * Debian / Ubuntu: `sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`
  * Arch / EndeavourOS: `sudo pacman -S webkit2gtk-4.1 libayatana-appindicator`
  * Fedora: `sudo dnf install webkit2gtk4.1-devel libappindicator-gtk3-devel`

### Installation & Local Setup

1. **Clone the repository and install dependencies**:
   ```bash
   git clone https://github.com/sakibtamim/purrfect-download-manager.git
   cd purrfect-download-manager
   pnpm install
   ```

2. **Download platform sidecar binaries** (`aria2c`, `yt-dlp`, `ffmpeg`):
   ```bash
   pnpm run setup
   ```
   *Note: Official Linux release packages (`.AppImage`, `.deb`, `.rpm`, `.pkg.tar.zst`) are built slim via `src-tauri/tauri.slim.conf.json` and default to system `aria2`, `yt-dlp`, and `ffmpeg` packages for smaller downloads and timely security patches (with `yt-dlp` preferring a trusted system copy when its version is `>=` any user-local managed copy). AppImage or minimal installs need system `aria2`, `yt-dlp`, and `ffmpeg` (`sudo apt install aria2 yt-dlp ffmpeg`, `sudo dnf install aria2 yt-dlp ffmpeg` — on stock Fedora, full `ffmpeg` requires RPM Fusion Free; `.rpm` recommends it — or `sudo pacman -S aria2 yt-dlp ffmpeg`). Run `pnpm run setup` only if you want opt-in bundled sidecars via `scripts/setup-sidecars.js`. On Linux, WebKitGTK stores cache files under `~/.local/share/com.purrfectsoftwareltd.pdm/WebKitCache` (safe to clear while PDM is closed to reclaim disk space).*

3. **Start the development application**:
   ```bash
   pnpm run dev:app
   ```
   This terminates any lingering sidecar processes from previous runs, compiles the Tauri Rust backend, and launches the Next.js development server.

---

## Companion Browser Extension Setup

The browser extension source resides in the `extension/` directory.

### Mozilla Firefox
1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**
3. Select `extension/manifest.json`.

### Google Chrome / Chromium / Brave / Edge
1. Navigate to `chrome://extensions/`.
2. Enable **Developer mode** (toggle in top-right corner).
3. Click **Load unpacked** and select the `extension/` folder.

### Connecting the Extension with PDM
1. Start the PDM desktop application — Native Messaging manifests for `com.purrfectsoftwareltd.pdm` are registered automatically over the local `0600` single-instance Unix socket (no localhost TCP port or pairing token required).
2. Packaged extension IDs (`jhkmpggcjoeiamjmefgeimckfjbiahdk` for Chromium and `pdm-extension@purrfecthq.com` for Firefox) are built in automatically. Check live connection status under **Settings → Extension** (`Browser Companion Extension`).

---

## Repository Scripts

| Script | Purpose |
| :--- | :--- |
| `pnpm run dev:app` | Cleans lingering sidecars and starts Tauri desktop app in dev mode |
| `pnpm run setup` | Downloads precompiled sidecar binaries for the current platform |
| `pnpm run package:extension` | Builds store-ready Chrome and Firefox extension `.zip` bundles under `dist/` |
| `pnpm run clean` | Terminates zombie sidecar/application processes |
| `pnpm run build` | Builds the Next.js production web bundle |
| `pnpm run lint` | Runs ESLint across the TypeScript/JavaScript codebase |
| `pnpm run typecheck` | Validates static types via `tsc --noEmit` |
| `pnpm run test` | Runs the Vitest automated test suite |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Executes the native Rust test suite |

---

## Project Structure

```text
purrfect-download-manager/
├── extension/             # Manifest V3 companion browser extension
├── scripts/               # Setup, sidecar management, and helper scripts
├── src/
│   ├── app/               # Next.js App Router (pages and layouts)
│   ├── components/        # UI components (tables, modals, panels, primitives)
│   ├── lib/               # Client helpers (aria2, yt-dlp, formatters, utilities)
│   └── store/             # Zustand state stores (downloads, settings, theme, mux)
├── src-tauri/
│   ├── capabilities/      # Tauri v2 security ACL permissions and HTTP scopes
│   ├── icons/             # Multi-resolution application icons
│   └── src/lib.rs         # Tauri Rust core backend, IPC commands, and sidecar lifecycle
└── package.json
```

---

## License

This project is licensed under the [Apache License 2.0](LICENSE).
