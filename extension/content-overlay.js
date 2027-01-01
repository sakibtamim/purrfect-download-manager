// content-overlay.js - Closed Shadow DOM selection chip, floating media bar, fullscreen remount, and multi-stream dropdown.
(function initPdmContentOverlay(global) {
  if (global.__pdmContentOverlayLoaded) return;
  global.__pdmContentOverlayLoaded = true;

  const {
    clamp,
    sendMessageAsync,
    buildMediaGrabPayload,
    buildStreamGrabPayload,
    formatByteSize,
    isPointInsideRect,
    isVideoInViewport,
    isYtDlpSiteHost,
    isYtDlpModeActive,
    isDirectMediaDocument,
    getCurrentHost,
    getCleanPageTitle,
    isOpaqueOrGenericFilename,
  } = global.__pdmContent;

  const CHIP_STYLES = `
    :host { all: initial; }
    .pdm-chip-wrap { position: fixed; top: -9999px; left: -9999px; display: none; flex-direction: column; align-items: flex-start; gap: 6px; pointer-events: auto; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .pdm-chip-wrap.visible { display: flex; }
    .pdm-pill { display: inline-flex; align-items: center; gap: 4px; padding: 4px 5px 4px 6px; border-radius: 999px; background: rgba(18, 16, 26, 0.92); border: 1px solid rgba(139, 92, 246, 0.55); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(124, 58, 237, 0.18); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); color: #f4f4f5; }
    .pdm-action { all: unset; display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 999px; background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #fff; font-size: 12px; font-weight: 600; line-height: 1; letter-spacing: -0.01em; cursor: pointer; white-space: nowrap; transition: filter 0.15s ease, transform 0.12s ease; }
    .pdm-action:hover { filter: brightness(1.1); }
    .pdm-action:active { transform: scale(0.98); }
    .pdm-action:focus-visible, .pdm-icon-btn:focus-visible { outline: 2px solid #c4b5fd; outline-offset: 2px; }
    .pdm-action.sent { background: linear-gradient(135deg, #16a34a, #15803d); }
    .pdm-action.error { background: linear-gradient(135deg, #dc2626, #b91c1c); }
    .pdm-btn-glyph { display: inline-flex; align-items: center; justify-content: center; width: 12px; height: 12px; flex-shrink: 0; font-size: 11px; line-height: 1; }
    .pdm-spinner { display: inline-block; width: 10px; height: 10px; box-sizing: border-box; border: 2px solid rgba(255, 255, 255, 0.35); border-top-color: #fff; border-radius: 50%; animation: pdm-spin 0.65s linear infinite; }
    @keyframes pdm-spin { to { transform: rotate(360deg); } }
    .pdm-icon-btn { all: unset; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; color: #c4b5fd; font-size: 11px; font-weight: 700; line-height: 1; cursor: pointer; transition: background 0.15s ease, color 0.15s ease; }
    .pdm-icon-btn:hover { background: rgba(139, 92, 246, 0.25); color: #fff; }
    .pdm-tip { display: none; max-width: 220px; padding: 7px 10px; border-radius: 10px; background: rgba(18, 16, 26, 0.96); border: 1px solid rgba(139, 92, 246, 0.4); box-shadow: 0 8px 20px rgba(0, 0, 0, 0.4); color: #d4d4d8; font-size: 11px; line-height: 1.4; }
    .pdm-tip.visible { display: block; }
    .pdm-mute-link { all: unset; display: inline-block; margin-top: 4px; color: #a78bfa; font-weight: 600; text-decoration: underline; cursor: pointer; }
    .pdm-mute-link:hover { color: #c4b5fd; }
  `;

  const MEDIA_STYLES = `
    :host { all: initial; }
    .pdm-media-wrap { position: fixed; top: -9999px; left: -9999px; display: none; flex-direction: column; align-items: flex-end; gap: 6px; pointer-events: auto; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .pdm-media-wrap.visible { display: flex; }
    .pdm-media-bar { display: inline-flex; align-items: center; gap: 4px; padding: 4px 5px 4px 6px; border-radius: 999px; background: rgba(18, 16, 26, 0.94); border: 1px solid rgba(139, 92, 246, 0.6); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(124, 58, 237, 0.18); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); color: #f4f4f5; }
    .pdm-media-btn { all: unset; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: linear-gradient(135deg, #7c3aed, #6d28d9); color: #fff; font-size: 12px; font-weight: 600; line-height: 1; letter-spacing: -0.01em; cursor: pointer; white-space: nowrap; transition: filter 0.15s ease, transform 0.12s ease; }
    .pdm-media-btn:hover { filter: brightness(1.1); }
    .pdm-media-btn:active { transform: scale(0.98); }
    .pdm-media-btn:focus-visible, .pdm-media-icon:focus-visible, .pdm-stream-item:focus-visible { outline: 2px solid #c4b5fd; outline-offset: 2px; }
    .pdm-media-btn.sent { background: linear-gradient(135deg, #16a34a, #15803d); }
    .pdm-media-btn.error { background: linear-gradient(135deg, #dc2626, #b91c1c); }
    .pdm-btn-glyph { display: inline-flex; align-items: center; justify-content: center; width: 12px; height: 12px; flex-shrink: 0; font-size: 11px; line-height: 1; }
    .pdm-spinner { display: inline-block; width: 10px; height: 10px; box-sizing: border-box; border: 2px solid rgba(255, 255, 255, 0.35); border-top-color: #fff; border-radius: 50%; animation: pdm-spin 0.65s linear infinite; }
    @keyframes pdm-spin { to { transform: rotate(360deg); } }
    .pdm-count-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px; background: rgba(9, 9, 11, 0.45); color: #ede9fe; font-size: 10px; font-weight: 700; }
    .pdm-count-pill[hidden] { display: none; }
    .pdm-media-icon { all: unset; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; color: #c4b5fd; font-size: 11px; font-weight: 700; line-height: 1; cursor: pointer; transition: background 0.15s ease, color 0.15s ease; }
    .pdm-media-icon:hover { background: rgba(139, 92, 246, 0.25); color: #fff; }
    .pdm-stream-menu { display: none; flex-direction: column; gap: 4px; width: 280px; max-height: 260px; overflow-y: auto; padding: 6px; border-radius: 12px; background: rgba(15, 13, 24, 0.97); border: 1px solid rgba(139, 92, 246, 0.5); box-shadow: 0 12px 28px rgba(0, 0, 0, 0.55); }
    .pdm-stream-menu.visible { display: flex; }
    .pdm-stream-item { all: unset; display: flex; align-items: center; gap: 7px; padding: 6px 8px; border-radius: 8px; background: rgba(39, 39, 42, 0.55); border: 1px solid rgba(63, 63, 70, 0.65); color: #f4f4f5; font-size: 11.5px; cursor: pointer; transition: background 0.12s ease, border-color 0.12s ease; }
    .pdm-stream-item:hover { background: rgba(124, 58, 237, 0.28); border-color: rgba(167, 139, 250, 0.6); }
    .pdm-stream-badge { flex-shrink: 0; padding: 2px 5px; border-radius: 5px; background: rgba(124, 58, 237, 0.35); color: #ddd6fe; font-size: 9.5px; font-weight: 700; letter-spacing: 0.03em; }
    .pdm-stream-badge[data-kind="audio"] { background: rgba(14, 165, 233, 0.28); color: #bae6fd; }
    .pdm-stream-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pdm-stream-size { flex-shrink: 0; color: #a1a1aa; font-size: 10.5px; font-variant-numeric: tabular-nums; }
    .pdm-media-tip { display: none; max-width: 230px; padding: 7px 10px; border-radius: 10px; background: rgba(18, 16, 26, 0.96); border: 1px solid rgba(139, 92, 246, 0.4); box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45); color: #d4d4d8; font-size: 11px; line-height: 1.4; }
    .pdm-media-tip.visible { display: block; }
    .pdm-media-mute { all: unset; display: inline-block; margin-top: 4px; color: #a78bfa; font-weight: 600; text-decoration: underline; cursor: pointer; }
  `;

  function getOverlayMountTarget() {
    if (typeof document === "undefined") return null;
    return (
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.body ||
      document.documentElement
    );
  }

  const HOST_BASE_STYLE =
    "all:initial;position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;";

  function resetHostStyle(host) {
    if (!host) return;
    if (host.style) host.style.cssText = HOST_BASE_STYLE;
    if (typeof host.removeAttribute === "function") host.removeAttribute("class");
  }

  function isHostStyleTampered(host) {
    if (!host || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
      return false;
    }
    try {
      const s = window.getComputedStyle(host);
      if (!s) return false;
      if (s.opacity !== undefined && s.opacity !== "" && parseFloat(s.opacity) < 1) return true;
      if (s.transform && s.transform !== "none") return true;
      if (s.clipPath && s.clipPath !== "none") return true;
      if (s.filter && s.filter !== "none") return true;
    } catch {
      // ignore
    }
    return false;
  }

  function createOverlayHost(name, cssText) {
    const mountTarget = getOverlayMountTarget();
    if (!mountTarget || typeof document.createElement !== "function") return null;
    const host = document.createElement("div");
    host.setAttribute("data-pdm-overlay", name);
    resetHostStyle(host);
    if (typeof host.attachShadow !== "function") return null;
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = cssText;
    root.appendChild(style);
    return { host, root, mountTarget };
  }

  function remountHost(host) {
    if (!host) return;
    const target = getOverlayMountTarget();
    if (!target || host.parentNode === target) return;
    try {
      target.appendChild(host);
    } catch {
      // Ignore mount failures on restricted elements
    }
  }

  const CHIP_DEFAULT_TITLE = "Download selected file(s) with PDM";
  const MEDIA_DEFAULT_TITLE = "Download this video/audio with PDM";

  function setButtonGlyph(glyphEl, state) {
    if (!glyphEl) return;
    glyphEl.textContent = "";
    if (state === "pending") {
      const spinner = document.createElement("span");
      spinner.className = "pdm-spinner";
      spinner.setAttribute("aria-hidden", "true");
      glyphEl.appendChild(spinner);
      return;
    }
    glyphEl.textContent = state === "sent" ? "✓" : state === "error" ? "!" : "▶";
  }

  function createOverlayManager(deps) {
    let chipHost = null;
    let chipContainer = null;
    let chipDownloadBtn = null;
    let chipGlyphEl = null;
    let chipDownloadLabel = null;
    let chipTipEl = null;
    let chipUrls = [];
    let dismissedSelectionKey = "";
    let chipHideTimer = null;
    let chipTamperObserver = null;

    let mediaHost = null;
    let mediaWrap = null;
    let mediaPillBtn = null;
    let mediaGlyphEl = null;
    let mediaPillLabel = null;
    let mediaCountPill = null;
    let mediaStreamMenu = null;
    let mediaTipEl = null;
    let mediaStatusTimer = null;
    let mediaTamperObserver = null;
    let mediaHovering = false;
    let dropdownOpen = false;

    const getSelectionKey = (urls) => urls.map((u) => u.url).join("|");

    function detachTamperObserver(kind) {
      if (kind === "chip" && chipTamperObserver) {
        chipTamperObserver.disconnect();
        chipTamperObserver = null;
      } else if (kind === "media" && mediaTamperObserver) {
        mediaTamperObserver.disconnect();
        mediaTamperObserver = null;
      }
    }

    function attachTamperObserver(host, kind, onTamper) {
      if (!host || typeof MutationObserver !== "function") return;
      detachTamperObserver(kind);
      resetHostStyle(host);
      const canonicalStyle =
        typeof host.getAttribute === "function"
          ? host.getAttribute("style") || HOST_BASE_STYLE
          : HOST_BASE_STYLE;
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type !== "attributes") continue;
          const currentStyle =
            typeof host.getAttribute === "function" ? host.getAttribute("style") || "" : "";
          const styleChanged = mutation.attributeName === "style" && currentStyle !== canonicalStyle;
          const classChanged =
            mutation.attributeName === "class" &&
            typeof host.getAttribute === "function" &&
            Boolean(host.getAttribute("class"));
          if (styleChanged || classChanged) {
            detachTamperObserver(kind);
            resetHostStyle(host);
            onTamper();
            return;
          }
        }
      });
      try {
        observer.observe(host, { attributes: true, attributeFilter: ["style", "class"] });
        if (kind === "chip") chipTamperObserver = observer;
        else mediaTamperObserver = observer;
      } catch {
        // ignore observer failures
      }
    }

    function updateChipLabel() {
      if (!chipDownloadLabel) return;
      chipDownloadLabel.textContent =
        chipUrls.length > 1 ? `Download with PDM (${chipUrls.length})` : "Download with PDM";
    }

    function ensureSelectionChip() {
      if (chipHost && chipHost.isConnected) {
        remountHost(chipHost);
        return true;
      }
      const created = createOverlayHost("selection-chip", CHIP_STYLES);
      if (!created) return false;
      chipHost = created.host;

      chipContainer = document.createElement("div");
      chipContainer.className = "pdm-chip-wrap";
      chipContainer.addEventListener("mousedown", (e) => e.preventDefault());

      const pill = document.createElement("div");
      pill.className = "pdm-pill";

      chipDownloadBtn = document.createElement("button");
      chipDownloadBtn.type = "button";
      chipDownloadBtn.className = "pdm-action";
      chipDownloadBtn.title = CHIP_DEFAULT_TITLE;

      chipGlyphEl = document.createElement("span");
      chipGlyphEl.className = "pdm-btn-glyph";
      chipGlyphEl.setAttribute("aria-hidden", "true");
      setButtonGlyph(chipGlyphEl, "idle");
      chipDownloadLabel = document.createElement("span");
      chipDownloadLabel.textContent = "Download with PDM";
      chipDownloadBtn.appendChild(chipGlyphEl);
      chipDownloadBtn.appendChild(chipDownloadLabel);

      chipDownloadBtn.addEventListener("click", async (e) => {
        if (!e || !e.isTrusted) return;
        if (chipUrls.length === 0) return;
        clearTimeout(chipHideTimer);
        chipDownloadBtn.disabled = true;
        chipDownloadBtn.classList.remove("sent", "error");
        chipDownloadBtn.title = CHIP_DEFAULT_TITLE;
        setButtonGlyph(chipGlyphEl, "pending");
        const res = await sendMessageAsync({
          type: "DOWNLOAD_BATCH",
          urls: chipUrls,
          referrer: window.location.href,
          pageUrl: window.location.href,
        });
        chipDownloadBtn.disabled = false;
        if (res && res.ok) {
          chipDownloadBtn.classList.add("sent");
          setButtonGlyph(chipGlyphEl, "sent");
          chipHideTimer = setTimeout(() => {
            dismissedSelectionKey = getSelectionKey(chipUrls);
            hideSelectionChip();
          }, 1000);
        } else {
          chipDownloadBtn.classList.add("error");
          chipDownloadBtn.title = res?.reason === "offline" ? "PDM Offline" : "Error";
          setButtonGlyph(chipGlyphEl, "error");
          chipHideTimer = setTimeout(() => {
            chipDownloadBtn.classList.remove("error");
            chipDownloadBtn.title = CHIP_DEFAULT_TITLE;
            setButtonGlyph(chipGlyphEl, "idle");
          }, 1400);
        }
      });

      const helpBtn = document.createElement("button");
      helpBtn.type = "button";
      helpBtn.className = "pdm-icon-btn";
      helpBtn.textContent = "?";
      helpBtn.title = "Selection chip help";
      helpBtn.setAttribute("aria-label", "Selection chip help");
      helpBtn.addEventListener("click", (e) => {
        if (!e || !e.isTrusted) return;
        if (chipTipEl) chipTipEl.classList.toggle("visible");
      });

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "pdm-icon-btn";
      closeBtn.textContent = "×";
      closeBtn.title = "Dismiss (Shift+click to hide on this site)";
      closeBtn.setAttribute("aria-label", "Dismiss PDM selection chip");
      closeBtn.addEventListener("click", async (e) => {
        if (!e || !e.isTrusted) return;
        if (e.shiftKey) {
          await deps.muteCurrentSite();
          return;
        }
        dismissedSelectionKey = getSelectionKey(chipUrls);
        hideSelectionChip();
      });

      pill.appendChild(chipDownloadBtn);
      pill.appendChild(helpBtn);
      pill.appendChild(closeBtn);

      chipTipEl = document.createElement("div");
      chipTipEl.className = "pdm-tip";
      const tipText = document.createElement("div");
      tipText.textContent =
        "Sends selected HTTP/HTTPS links straight to PDM. Shift+click × to mute this site.";
      const muteBtn = document.createElement("button");
      muteBtn.type = "button";
      muteBtn.className = "pdm-mute-link";
      muteBtn.textContent = "Hide on this site";
      muteBtn.addEventListener("click", (e) => {
        if (!e || !e.isTrusted) return;
        deps.muteCurrentSite();
      });
      chipTipEl.appendChild(tipText);
      chipTipEl.appendChild(muteBtn);

      chipContainer.appendChild(pill);
      chipContainer.appendChild(chipTipEl);
      created.root.appendChild(chipContainer);
      created.mountTarget.appendChild(chipHost);
      return true;
    }

    function hideSelectionChip() {
      clearTimeout(chipHideTimer);
      detachTamperObserver("chip");
      if (chipContainer) chipContainer.classList.remove("visible");
      if (chipTipEl) chipTipEl.classList.remove("visible");
      if (chipDownloadBtn) {
        chipDownloadBtn.classList.remove("sent", "error");
        chipDownloadBtn.title = CHIP_DEFAULT_TITLE;
        chipDownloadBtn.disabled = false;
      }
      setButtonGlyph(chipGlyphEl, "idle");
    }

    function showSelectionChipForRange(urls, rect) {
      const key = getSelectionKey(urls);
      if (key === dismissedSelectionKey) {
        hideSelectionChip();
        return;
      }
      if (!ensureSelectionChip()) return;
      chipUrls = urls;
      updateChipLabel();
      chipDownloadBtn.classList.remove("sent", "error");
      chipDownloadBtn.title = CHIP_DEFAULT_TITLE;
      chipDownloadBtn.disabled = false;
      setButtonGlyph(chipGlyphEl, "idle");
      chipTipEl.classList.remove("visible");

      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const estimatedW = urls.length > 1 ? 245 : 210;
      const estimatedH = 38;
      const margin = 8;

      let top = (rect?.bottom || margin) + 8;
      if (top + estimatedH > vh - margin) top = (rect?.top || margin) - estimatedH - 8;
      top = clamp(top, margin, Math.max(margin, vh - estimatedH - margin));
      const left = clamp(rect?.left || margin, margin, Math.max(margin, vw - estimatedW - margin));

      chipContainer.style.top = `${Math.round(top)}px`;
      chipContainer.style.left = `${Math.round(left)}px`;
      resetHostStyle(chipHost);
      if (isHostStyleTampered(chipHost)) {
        hideSelectionChip();
        return;
      }
      chipContainer.classList.add("visible");
      attachTamperObserver(chipHost, "chip", hideSelectionChip);
    }

    function resetMediaButtonIdle() {
      if (mediaPillBtn) {
        mediaPillBtn.classList.remove("sent", "error");
        mediaPillBtn.title = MEDIA_DEFAULT_TITLE;
        mediaPillBtn.disabled = false;
      }
      setButtonGlyph(mediaGlyphEl, "idle");
    }

    function flashMediaStatus(kind, reasonTitle) {
      if (!mediaPillBtn) return;
      clearTimeout(mediaStatusTimer);
      mediaPillBtn.classList.remove("sent", "error");
      mediaPillBtn.classList.add(kind);
      mediaPillBtn.title = kind === "error" ? (reasonTitle || "Error") : MEDIA_DEFAULT_TITLE;
      setButtonGlyph(mediaGlyphEl, kind);
      mediaStatusTimer = setTimeout(resetMediaButtonIdle, kind === "sent" ? 1000 : 1400);
    }

    function isYtDlpHostPage() {
      if (typeof isDirectMediaDocument === "function" && isDirectMediaDocument()) return false;
      if (typeof isYtDlpSiteHost === "function" && typeof getCurrentHost === "function") {
        return isYtDlpSiteHost(getCurrentHost());
      }
      return typeof isYtDlpModeActive === "function" && isYtDlpModeActive();
    }

    async function sendGrabPayload(payload, missingUrlReason) {
      closeDropdown();
      if (!payload || !payload.url) {
        flashMediaStatus("error", missingUrlReason || "Open this video's post page to download");
        return;
      }
      clearTimeout(mediaStatusTimer);
      if (mediaPillBtn) {
        mediaPillBtn.classList.remove("sent", "error");
        mediaPillBtn.title = MEDIA_DEFAULT_TITLE;
        mediaPillBtn.disabled = true;
      }
      setButtonGlyph(mediaGlyphEl, "pending");
      const res = await sendMessageAsync(payload);
      if (mediaPillBtn) mediaPillBtn.disabled = false;
      if (res && res.ok) {
        flashMediaStatus("sent");
      } else {
        flashMediaStatus("error", res?.reason === "offline" ? "PDM Offline" : "Error");
      }
    }

    function closeDropdown() {
      dropdownOpen = false;
      if (mediaStreamMenu) mediaStreamMenu.classList.remove("visible");
      if (mediaPillBtn && typeof mediaPillBtn.setAttribute === "function") {
        mediaPillBtn.setAttribute("aria-expanded", "false");
      }
    }

    function getStreamDisplayName(stream) {
      if (stream && typeof stream.displayName === "string" && stream.displayName.trim()) {
        return stream.displayName.trim();
      }
      if (
        stream &&
        typeof stream.filename === "string" &&
        stream.filename.trim() &&
        !stream.genericName &&
        !isOpaqueOrGenericFilename(stream.filename)
      ) {
        return stream.filename.trim();
      }
      const pageTitle = typeof getCleanPageTitle === "function" ? getCleanPageTitle() : "";
      if (pageTitle) return pageTitle;
      if (stream?.kind === "audio") return "Audio Stream";
      if (stream?.isManifest) return "Streaming Playlist";
      return "Video Stream";
    }

    const DIRECT_MEDIA_PATH_RE =
      /\.(?:mp4|mkv|webm|mov|avi|flv|wmv|m4v|mp3|m4a|aac|ogg|opus|flac|wav|m3u8|mpd|ts|m4s)$/i;

    function renderStreamDropdown() {
      if (!mediaStreamMenu || !mediaCountPill) return;
      if (isYtDlpHostPage()) {
        mediaCountPill.textContent = "";
        mediaCountPill.hidden = true;
        closeDropdown();
        mediaStreamMenu.textContent = "";
        return;
      }
      const streams = deps.getTabStreams();
      if (streams.length > 1) {
        mediaCountPill.textContent = String(streams.length);
        mediaCountPill.hidden = false;
      } else {
        mediaCountPill.textContent = "";
        mediaCountPill.hidden = true;
        closeDropdown();
      }

      mediaStreamMenu.textContent = "";
      const pageHref = typeof window !== "undefined" && window.location ? String(window.location.href || "") : "";
      const pagePath = typeof window !== "undefined" && window.location ? String(window.location.pathname || "") : "";
      const isDirectDoc =
        (typeof isDirectMediaDocument === "function" && isDirectMediaDocument()) ||
        DIRECT_MEDIA_PATH_RE.test(pagePath);
      if (streams.length > 1 && /^https?:\/\//i.test(pageHref) && !isDirectDoc) {
        const pageTitle = typeof getCleanPageTitle === "function" ? getCleanPageTitle() : "";
        const pageRow = document.createElement("button");
        pageRow.type = "button";
        pageRow.className = "pdm-stream-item";
        pageRow.title = `Download full video with audio (${pageHref})`;

        const pageBadge = document.createElement("span");
        pageBadge.className = "pdm-stream-badge";
        pageBadge.setAttribute("data-kind", "page");
        pageBadge.textContent = "AUTO";

        const pageName = document.createElement("span");
        pageName.className = "pdm-stream-name";
        pageName.textContent = pageTitle || "Full Video (with Audio)";

        const pageKind = document.createElement("span");
        pageKind.className = "pdm-stream-size";
        pageKind.textContent = "Page";

        pageRow.appendChild(pageBadge);
        pageRow.appendChild(pageName);
        pageRow.appendChild(pageKind);
        pageRow.addEventListener("click", (e) => {
          if (!e || !e.isTrusted) return;
          e.preventDefault();
          e.stopPropagation();
          sendGrabPayload({
            type: "GRAB_MEDIA",
            url: pageHref,
            pageUrl: pageHref,
            referrer: pageHref,
            filename: "",
            title: pageTitle,
          });
        });
        mediaStreamMenu.appendChild(pageRow);
      }
      for (const stream of streams) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "pdm-stream-item";
        row.title = stream.url;

        const badge = document.createElement("span");
        badge.className = "pdm-stream-badge";
        badge.setAttribute("data-kind", stream.kind || "video");
        badge.textContent = stream.label || (stream.isManifest ? "HLS" : stream.kind === "audio" ? "AUDIO" : "MEDIA");

        const name = document.createElement("span");
        name.className = "pdm-stream-name";
        name.textContent = getStreamDisplayName(stream);

        const size = document.createElement("span");
        size.className = "pdm-stream-size";
        size.textContent = formatByteSize(stream.size);

        row.appendChild(badge);
        row.appendChild(name);
        row.appendChild(size);
        row.addEventListener("click", (e) => {
          if (!e || !e.isTrusted) return;
          e.preventDefault();
          e.stopPropagation();
          sendGrabPayload(buildStreamGrabPayload(stream));
        });
        mediaStreamMenu.appendChild(row);
      }
    }

    function ensureMediaPill() {
      if (mediaHost && mediaHost.isConnected) {
        remountHost(mediaHost);
        return true;
      }
      const created = createOverlayHost("media-pill", MEDIA_STYLES);
      if (!created) return false;
      mediaHost = created.host;

      mediaWrap = document.createElement("div");
      mediaWrap.className = "pdm-media-wrap";

      const bar = document.createElement("div");
      bar.className = "pdm-media-bar";

      mediaPillBtn = document.createElement("button");
      mediaPillBtn.type = "button";
      mediaPillBtn.className = "pdm-media-btn";
      mediaPillBtn.title = MEDIA_DEFAULT_TITLE;
      mediaPillBtn.setAttribute("aria-expanded", "false");

      mediaGlyphEl = document.createElement("span");
      mediaGlyphEl.className = "pdm-btn-glyph";
      mediaGlyphEl.setAttribute("aria-hidden", "true");
      setButtonGlyph(mediaGlyphEl, "idle");
      mediaPillLabel = document.createElement("span");
      mediaPillLabel.textContent = "Download with PDM";
      mediaCountPill = document.createElement("span");
      mediaCountPill.className = "pdm-count-pill";
      mediaCountPill.hidden = true;
      mediaPillBtn.appendChild(mediaGlyphEl);
      mediaPillBtn.appendChild(mediaPillLabel);
      mediaPillBtn.appendChild(mediaCountPill);

      mediaPillBtn.addEventListener("click", (e) => {
        if (!e || !e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        if (isYtDlpHostPage()) {
          sendGrabPayload(
            buildMediaGrabPayload(deps.getActiveMediaEl()),
            "Open this video's post page to download"
          );
          return;
        }
        const streams = deps.getTabStreams();
        if (streams.length > 1) {
          dropdownOpen = !dropdownOpen;
          renderStreamDropdown();
          if (mediaStreamMenu) mediaStreamMenu.classList.toggle("visible", dropdownOpen);
          mediaPillBtn.setAttribute("aria-expanded", String(dropdownOpen));
          if (mediaTipEl) mediaTipEl.classList.remove("visible");
          return;
        }
        if (streams.length === 1) {
          sendGrabPayload(buildStreamGrabPayload(streams[0]));
          return;
        }
        sendGrabPayload(buildMediaGrabPayload(deps.getActiveMediaEl()));
      });

      const helpBtn = document.createElement("button");
      helpBtn.type = "button";
      helpBtn.className = "pdm-media-icon";
      helpBtn.textContent = "?";
      helpBtn.title = "Help";
      helpBtn.addEventListener("click", (e) => {
        if (!e || !e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        closeDropdown();
        if (mediaTipEl) mediaTipEl.classList.toggle("visible");
      });

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "pdm-media-icon";
      closeBtn.textContent = "×";
      closeBtn.title = "Hide (Shift+click to mute this site)";
      closeBtn.addEventListener("click", (e) => {
        if (!e || !e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) deps.muteCurrentSite();
        else deps.onDismissMedia();
      });

      mediaStreamMenu = document.createElement("div");
      mediaStreamMenu.className = "pdm-stream-menu";

      mediaTipEl = document.createElement("div");
      mediaTipEl.className = "pdm-media-tip";
      const tipText = document.createElement("div");
      tipText.textContent =
        "Sends this video or audio to Purrfect Download Manager.";
      const muteBtn = document.createElement("button");
      muteBtn.type = "button";
      muteBtn.className = "pdm-media-mute";
      muteBtn.textContent = "Hide on this site";
      muteBtn.addEventListener("click", (e) => {
        if (!e || !e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        deps.muteCurrentSite();
      });
      mediaTipEl.appendChild(tipText);
      mediaTipEl.appendChild(muteBtn);

      bar.appendChild(mediaPillBtn);
      bar.appendChild(helpBtn);
      bar.appendChild(closeBtn);
      mediaWrap.appendChild(bar);
      mediaWrap.appendChild(mediaStreamMenu);
      mediaWrap.appendChild(mediaTipEl);

      mediaWrap.addEventListener("pointerenter", () => {
        mediaHovering = true;
        deps.onHoverBarChange(true);
      });
      mediaWrap.addEventListener("pointerleave", () => {
        mediaHovering = false;
        deps.onHoverBarChange(false);
      });

      created.root.appendChild(mediaWrap);
      created.mountTarget.appendChild(mediaHost);
      return true;
    }

    function positionMediaBar(rect) {
      if (!mediaWrap) return false;
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      if (!isVideoInViewport(rect, vw, vh)) return false;
      const margin = 8;
      const showCount = !isYtDlpHostPage() && deps.getTabStreams().length > 1;
      const barW = showCount ? 255 : 225;
      const top = clamp(rect.top + 8, margin, Math.max(margin, vh - 36 - margin));
      const left = clamp(rect.right - barW - 8, margin, Math.max(margin, vw - barW - margin));
      mediaWrap.style.top = `${Math.round(top)}px`;
      mediaWrap.style.left = `${Math.round(left)}px`;
      return true;
    }

    function showMediaPill(rect) {
      if (!ensureMediaPill()) return false;
      renderStreamDropdown();
      if (!positionMediaBar(rect)) {
        hideMediaPill();
        return false;
      }
      resetHostStyle(mediaHost);
      if (isHostStyleTampered(mediaHost)) {
        hideMediaPill();
        return false;
      }
      mediaWrap.classList.add("visible");
      attachTamperObserver(mediaHost, "media", hideMediaPill);
      return true;
    }

    function hideMediaPill() {
      mediaHovering = false;
      clearTimeout(mediaStatusTimer);
      detachTamperObserver("media");
      closeDropdown();
      if (mediaWrap) mediaWrap.classList.remove("visible");
      if (mediaTipEl) mediaTipEl.classList.remove("visible");
      resetMediaButtonIdle();
    }

    function isPointInsideMediaBar(x, y) {
      if (!mediaWrap || typeof mediaWrap.getBoundingClientRect !== "function") return false;
      if (!mediaWrap.classList.contains("visible")) return false;
      return isPointInsideRect(x, y, mediaWrap.getBoundingClientRect());
    }

    return {
      getHosts: () => ({ chipHost, mediaHost }),
      remountAllHosts: () => {
        remountHost(chipHost);
        remountHost(mediaHost);
      },
      resetDismissedSelection: () => { dismissedSelectionKey = ""; },
      showSelectionChipForRange,
      hideSelectionChip,
      showMediaPill,
      positionMediaBar,
      hideMediaPill,
      refreshStreamsUi: renderStreamDropdown,
      closeDropdown,
      isDropdownOpen: () => dropdownOpen,
      isHoveringMediaBar: () => mediaHovering,
      isPointInsideMediaBar,
    };
  }

  global.__pdmContent = Object.assign(global.__pdmContent || {}, {
    getOverlayMountTarget,
    createOverlayManager,
  });
})(globalThis);
