# Third-Party Licenses & Compliance

Purrfect Download Manager itself is licensed under the **Apache License 2.0**
(`Copyright 2026 Sakib Tamim`). See [`LICENSE`](./LICENSE) for the full text.

When built for distribution with bundled sidecar binaries downloaded by
[`scripts/setup-sidecars.js`](./scripts/setup-sidecars.js), those binaries are
separate executables subject to their own upstream licenses below.

## Bundled Sidecar Binaries

### 1. `pdm-ffmpeg` (FFmpeg 4.4 static)

- **License:** GPLv3+ (`--enable-gpl --enable-version3 --enable-static`)
- **Upstream project:** <https://ffmpeg.org/>
- **Packaging source:** <https://github.com/eugeneware/ffmpeg-static/releases/tag/b4.4>
  (binary observed locally built from <https://johnvansickle.com/ffmpeg/> with gcc 8)
- **Observed build flags include:** `--enable-gpl --enable-version3 --enable-static --enable-gnutls --enable-gmp --enable-libaom --enable-libass --enable-libfreetype --enable-libmp3lame --enable-libopencore-amrnb --enable-libopencore-amrwb --enable-libopenjpeg --enable-libopus --enable-libvorbis --enable-libvpx --enable-libwebp --enable-libx264 --enable-libx265 --enable-libxvid --enable-libdav1d --enable-libzimg`
- **Corresponding source / redistribution notes:**
  - Distributing a static GPLv3+ FFmpeg binary triggers GPLv3 Section 6 obligations.
  - Distributors MUST either:
    1. Ship the exact corresponding source tarballs, build scripts, and patches alongside the release artifacts (or fulfill a valid written offer for at least three years), OR
    2. Use the system-installed `ffmpeg` package (e.g., via `PDM_PREFER_SYSTEM_SIDECARS=1` and package-manager dependencies as done in `packaging/archlinux/PKGBUILD`).
- **Status note:** FFmpeg 4.4 (2021) is End-of-Life upstream; prefer system `ffmpeg` packages for security updates and license compliance.

### 2. `pdm-aria2c` (aria2 1.36.0 static)

- **Copyright:** Copyright (C) 2006, 2019 Tatsuhiro Tsujikawa
- **License:** GPLv2+
- **Upstream project:** <https://github.com/aria2/aria2>
- **Packaging source:** <https://github.com/P3TERX/Aria2-Pro-Core/releases/tag/1.36.0_2021.08.22>
- **Corresponding source / redistribution notes:**
  - Distributing a static GPLv2+ aria2 binary requires providing or offering the exact corresponding source code and build configuration used to produce that binary (GPLv2 Section 3).
  - System packaging (`depends=('aria2')` in `packaging/archlinux/PKGBUILD`) avoids bundling static binaries directly.
- **Status note:** Aria2-Pro-Core `1.36.0_2021.08.22` is outdated upstream; prefer system `aria2` packages where possible.

### 3. `pdm-yt-dlp` (yt-dlp 2026.11.23)

- **License:** The Unlicense (project code)
- **Upstream project:** <https://github.com/yt-dlp/yt-dlp>
- **Release:** <https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23>
- **Bundled dependencies note:** The standalone `yt-dlp_linux` executable is packaged with PyInstaller and bundles a Python interpreter, standard library, OpenSSL/TLS libraries, and optional dependencies under their own respective licenses (PSF, Apache-2.0, BSD, MIT, etc.). Refer to the upstream `yt-dlp` release repository for the exact dependency license list corresponding to release `2026.11.23`.

## Written Offer for Corresponding Source

If you received a binary distribution of Purrfect Download Manager that includes
static `pdm-ffmpeg` or `pdm-aria2c` binaries without the accompanying source
tarballs, you may request the corresponding source code and build information
(at no more than the cost of physically performing source distribution) by
opening an issue at:

<https://github.com/sakibtamim/purrfect-download-manager/issues>

or contacting the maintainer listed in `package.json`.

> **Compliance Notice:** Linking/distributing Apache-2.0 code with GPLv3+
> components is permitted under GPLv3 Section 7/compatibility, whereas GPLv2-only
> combinations are incompatible. Keep GPL-licensed sidecars isolated as external
> executables and ensure full corresponding source availability (or switch to
> distribution-provided system packages) for every published release artifact.
