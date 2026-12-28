// content.js - Closed Shadow DOM floating selection chip, media hover pill, and message wiring.
(function initPdmContentOverlays(global) {
  const {
    MAX_CHECKSUM_FETCHES_PER_PAGE,
    getChecksumFetchCount,
    isHttpUrl,
    findChecksumForLink,
    sendHash,
    scanForChecksumFiles,
    scanPageForRawHashes,
    sanitizeMutedHosts,
    getCurrentHost,
    clamp,
    sendMessageAsync,
    extractUrlsFromSelection,
    buildMediaGrabPayload,
    isEligibleMediaElement,
    scanPageLinks,
  } = global.__pdmContent;

  const SELECTION_DEBOUNCE_MS = 120;
  const MEDIA_HIDE_DELAY_MS = 220;
  const STORAGE_KEYS = {
    FLOATING_CHIP_ENABLED: "floatingChipEnabled",
    MEDIA_OVERLAY_ENABLED: "mediaOverlayEnabled",
    MUTED_HOSTS: "mutedHosts",
  };

  let floatingChipEnabled = true;
  let mediaOverlayEnabled = true;
  let mutedHosts = [];

  function isCurrentHostMuted() {
    const host = getCurrentHost();
    return Boolean(host && mutedHosts.includes(host));
  }

  async function hydrateOverlaySettings() {
    try {
      if (!chrome.storage?.local) return;
      const data = await chrome.storage.local.get([
        STORAGE_KEYS.FLOATING_CHIP_ENABLED,
        STORAGE_KEYS.MEDIA_OVERLAY_ENABLED,
        STORAGE_KEYS.MUTED_HOSTS,
      ]);
      floatingChipEnabled = data[STORAGE_KEYS.FLOATING_CHIP_ENABLED] !== false;
      mediaOverlayEnabled = data[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED] !== false;
      mutedHosts = sanitizeMutedHosts(data[STORAGE_KEYS.MUTED_HOSTS]);
    } catch {
      // Keep safe defaults
    }
  }

  hydrateOverlaySettings();

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== "local") return;
      if (changes[STORAGE_KEYS.FLOATING_CHIP_ENABLED]) {
        floatingChipEnabled = changes[STORAGE_KEYS.FLOATING_CHIP_ENABLED].newValue !== false;
        if (!floatingChipEnabled) hideSelectionChip();
      }
      if (changes[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED]) {
        mediaOverlayEnabled = changes[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED].newValue !== false;
        if (!mediaOverlayEnabled) hideMediaPill();
      }
      if (changes[STORAGE_KEYS.MUTED_HOSTS]) {
        mutedHosts = sanitizeMutedHosts(changes[STORAGE_KEYS.MUTED_HOSTS].newValue);
        if (isCurrentHostMuted()) {
          hideSelectionChip();
          hideMediaPill();
        }
      }
    });
  }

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
    .pdm-media-btn:focus-visible, .pdm-media-icon:focus-visible { outline: 2px solid #c4b5fd; outline-offset: 2px; }
    .pdm-media-btn.sent { background: linear-gradient(135deg, #16a34a, #15803d); }
    .pdm-media-btn.error { background: linear-gradient(135deg, #dc2626, #b91c1c); }
    .pdm-media-icon { all: unset; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; color: #c4b5fd; font-size: 11px; font-weight: 700; line-height: 1; cursor: pointer; transition: background 0.15s ease, color 0.15s ease; }
    .pdm-media-icon:hover { background: rgba(139, 92, 246, 0.25); color: #fff; }
    .pdm-media-tip { display: none; max-width: 220px; padding: 7px 10px; border-radius: 10px; background: rgba(18, 16, 26, 0.96); border: 1px solid rgba(139, 92, 246, 0.4); box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45); color: #d4d4d8; font-size: 11px; line-height: 1.4; }
    .pdm-media-tip.visible { display: block; }
    .pdm-media-mute { all: unset; display: inline-block; margin-top: 4px; color: #a78bfa; font-weight: 600; text-decoration: underline; cursor: pointer; }
  `;

  function createOverlayHost(name, cssText) {
    const mountTarget = document.body || document.documentElement;
    if (!mountTarget || typeof document.createElement !== "function") return null;
    const host = document.createElement("div");
    host.setAttribute("data-pdm-overlay", name);
    host.style.cssText =
      "all:initial;position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;";
    if (typeof host.attachShadow !== "function") return null;
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = cssText;
    root.appendChild(style);
    return { host, root, mountTarget };
  }

  let chipHost = null;
  let chipContainer = null;
  let chipDownloadBtn = null;
  let chipDownloadLabel = null;
  let chipTipEl = null;
  let chipUrls = [];
  let selectionTimer = null;
  let dismissedSelectionKey = "";
  let chipHideTimer = null;

  const getSelectionKey = (urls) => urls.map((u) => u.url).join("|");

  function updateChipLabel() {
    if (!chipDownloadLabel) return;
    chipDownloadLabel.textContent =
      chipUrls.length > 1 ? `Download with PDM (${chipUrls.length})` : "Download with PDM";
  }

  async function muteCurrentSite() {
    const host = getCurrentHost();
    if (!host) return;
    if (!mutedHosts.includes(host)) mutedHosts = sanitizeMutedHosts([...mutedHosts, host]);
    hideSelectionChip();
    hideMediaPill();
    await sendMessageAsync({ type: "MUTE_HOST", host, muted: true });
  }

  function ensureSelectionChip() {
    if (chipHost && chipHost.isConnected) return true;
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
    chipDownloadBtn.title = "Download selected file(s) with PDM";

    const playGlyph = document.createElement("span");
    playGlyph.textContent = "▶";
    playGlyph.setAttribute("aria-hidden", "true");
    chipDownloadLabel = document.createElement("span");
    chipDownloadLabel.textContent = "Download with PDM";
    chipDownloadBtn.appendChild(playGlyph);
    chipDownloadBtn.appendChild(chipDownloadLabel);

    chipDownloadBtn.addEventListener("click", async () => {
      if (chipUrls.length === 0) return;
      chipDownloadBtn.disabled = true;
      chipDownloadLabel.textContent = "Sending...";
      const res = await sendMessageAsync({
        type: "DOWNLOAD_BATCH",
        urls: chipUrls,
        referrer: window.location.href,
        pageUrl: window.location.href,
      });
      chipDownloadBtn.disabled = false;
      if (res && res.ok) {
        chipDownloadBtn.classList.add("sent");
        const count = typeof res.count === "number" ? res.count : chipUrls.length;
        chipDownloadLabel.textContent = count > 1 ? `Sent ${count}` : "Sent!";
        clearTimeout(chipHideTimer);
        chipHideTimer = setTimeout(() => {
          dismissedSelectionKey = getSelectionKey(chipUrls);
          hideSelectionChip();
        }, 900);
      } else {
        chipDownloadBtn.classList.add("error");
        chipDownloadLabel.textContent = res?.reason === "offline" ? "PDM offline" : "Failed";
        clearTimeout(chipHideTimer);
        chipHideTimer = setTimeout(() => {
          chipDownloadBtn.classList.remove("error");
          updateChipLabel();
        }, 1500);
      }
    });

    const helpBtn = document.createElement("button");
    helpBtn.type = "button";
    helpBtn.className = "pdm-icon-btn";
    helpBtn.textContent = "?";
    helpBtn.title = "Selection chip help";
    helpBtn.setAttribute("aria-label", "Selection chip help");
    helpBtn.addEventListener("click", () => {
      if (chipTipEl) chipTipEl.classList.toggle("visible");
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pdm-icon-btn";
    closeBtn.textContent = "×";
    closeBtn.title = "Dismiss (Shift+click to hide on this site)";
    closeBtn.setAttribute("aria-label", "Dismiss PDM selection chip");
    closeBtn.addEventListener("click", async (e) => {
      if (e.shiftKey) {
        await muteCurrentSite();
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
    muteBtn.addEventListener("click", muteCurrentSite);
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
    if (chipContainer) chipContainer.classList.remove("visible");
    if (chipTipEl) chipTipEl.classList.remove("visible");
    if (chipDownloadBtn) {
      chipDownloadBtn.classList.remove("sent", "error");
      chipDownloadBtn.disabled = false;
    }
  }

  function showSelectionChipForRange(urls, rect) {
    if (!ensureSelectionChip()) return;
    chipUrls = urls;
    updateChipLabel();
    chipDownloadBtn.classList.remove("sent", "error");
    chipDownloadBtn.disabled = false;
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
    chipContainer.classList.add("visible");
  }

  function evaluateSelection() {
    if (!floatingChipEnabled || isCurrentHostMuted()) {
      hideSelectionChip();
      return;
    }
    const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      dismissedSelectionKey = "";
      hideSelectionChip();
      return;
    }
    const urls = extractUrlsFromSelection(selection);
    if (urls.length === 0) {
      dismissedSelectionKey = "";
      hideSelectionChip();
      return;
    }
    const key = getSelectionKey(urls);
    if (key === dismissedSelectionKey) {
      hideSelectionChip();
      return;
    }
    const range = selection.getRangeAt(0);
    const rect =
      typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    showSelectionChipForRange(urls, rect);
  }

  function scheduleSelectionCheck() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(evaluateSelection, SELECTION_DEBOUNCE_MS);
  }

  document.addEventListener("mouseup", scheduleSelectionCheck, true);
  document.addEventListener("keyup", scheduleSelectionCheck, true);
  document.addEventListener("selectionchange", scheduleSelectionCheck);

  let mediaHost = null;
  let mediaWrap = null;
  let mediaPillBtn = null;
  let mediaPillLabel = null;
  let mediaTipEl = null;
  let activeMediaEl = null;
  let mediaHideTimer = null;
  let mediaHoveringPill = false;
  let dismissedMediaEl = null;

  function ensureMediaPill() {
    if (mediaHost && mediaHost.isConnected) return true;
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
    mediaPillBtn.title = "Download this video/audio with PDM";

    const arrow = document.createElement("span");
    arrow.textContent = "▶";
    arrow.setAttribute("aria-hidden", "true");
    mediaPillLabel = document.createElement("span");
    mediaPillLabel.textContent = "Download with PDM";
    mediaPillBtn.appendChild(arrow);
    mediaPillBtn.appendChild(mediaPillLabel);

    const helpBtn = document.createElement("button");
    helpBtn.type = "button";
    helpBtn.className = "pdm-media-icon";
    helpBtn.textContent = "?";
    helpBtn.title = "Help";
    helpBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (mediaTipEl) mediaTipEl.classList.toggle("visible");
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pdm-media-icon";
    closeBtn.textContent = "×";
    closeBtn.title = "Hide (Shift+click to mute this site)";
    closeBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        muteCurrentSite();
      } else {
        dismissedMediaEl = activeMediaEl;
        hideMediaPill();
      }
    });

    mediaPillBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeMediaEl) return;

      const payload = buildMediaGrabPayload(activeMediaEl);
      mediaPillLabel.textContent = "Sending...";
      const res = await sendMessageAsync(payload);
      if (res && res.ok) {
        mediaPillBtn.classList.add("sent");
        mediaPillLabel.textContent = "Sent to PDM";
        setTimeout(() => {
          mediaPillBtn.classList.remove("sent");
          mediaPillLabel.textContent = "Download with PDM";
        }, 1200);
      } else {
        mediaPillBtn.classList.add("error");
        mediaPillLabel.textContent = res?.reason === "offline" ? "PDM Offline" : "Error";
        setTimeout(() => {
          mediaPillBtn.classList.remove("error");
          mediaPillLabel.textContent = "Download with PDM";
        }, 1400);
      }
    });

    mediaTipEl = document.createElement("div");
    mediaTipEl.className = "pdm-media-tip";
    const tipText = document.createElement("div");
    tipText.textContent =
      "Sends this video/audio (or page URL for streams) to Purrfect Download Manager.";
    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "pdm-media-mute";
    muteBtn.textContent = "Hide on this site";
    muteBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      muteCurrentSite();
    });
    mediaTipEl.appendChild(tipText);
    mediaTipEl.appendChild(muteBtn);

    bar.appendChild(mediaPillBtn);
    bar.appendChild(helpBtn);
    bar.appendChild(closeBtn);
    mediaWrap.appendChild(bar);
    mediaWrap.appendChild(mediaTipEl);

    mediaWrap.addEventListener("pointerenter", () => {
      mediaHoveringPill = true;
      clearTimeout(mediaHideTimer);
    });
    mediaWrap.addEventListener("pointerleave", () => {
      mediaHoveringPill = false;
      scheduleHideMediaPill();
    });

    created.root.appendChild(mediaWrap);
    created.mountTarget.appendChild(mediaHost);
    return true;
  }

  function showMediaPillForElement(mediaEl) {
    if (!mediaOverlayEnabled || isCurrentHostMuted() || mediaEl === dismissedMediaEl) {
      hideMediaPill();
      return;
    }
    if (!ensureMediaPill()) return;
    const rect = mediaEl.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const margin = 8;
    const barW = 225;
    const top = clamp(rect.top + 8, margin, Math.max(margin, vh - 36 - margin));
    const left = clamp(rect.right - barW - 8, margin, Math.max(margin, vw - barW - margin));

    activeMediaEl = mediaEl;
    mediaPillBtn.classList.remove("sent", "error");
    mediaPillLabel.textContent = "Download with PDM";
    if (mediaTipEl) mediaTipEl.classList.remove("visible");
    mediaWrap.style.top = `${Math.round(top)}px`;
    mediaWrap.style.left = `${Math.round(left)}px`;
    mediaWrap.classList.add("visible");
  }

  function hideMediaPill() {
    clearTimeout(mediaHideTimer);
    activeMediaEl = null;
    mediaHoveringPill = false;
    if (mediaWrap) mediaWrap.classList.remove("visible");
    if (mediaTipEl) mediaTipEl.classList.remove("visible");
    if (mediaPillBtn) mediaPillBtn.classList.remove("sent", "error");
  }

  function scheduleHideMediaPill() {
    clearTimeout(mediaHideTimer);
    mediaHideTimer = setTimeout(() => {
      if (!mediaHoveringPill) hideMediaPill();
    }, MEDIA_HIDE_DELAY_MS);
  }

  document.addEventListener(
    "pointerover",
    (event) => {
      if (!mediaOverlayEnabled || isCurrentHostMuted()) return;
      if (event.target === mediaHost || !event.target?.closest) return;
      const media = event.target.closest("video, audio");
      if (media && isEligibleMediaElement(media)) {
        clearTimeout(mediaHideTimer);
        showMediaPillForElement(media);
      }
    },
    true
  );

  document.addEventListener(
    "pointerout",
    (event) => {
      if (!activeMediaEl) return;
      if (
        event.target === activeMediaEl ||
        (event.target?.closest && event.target.closest("video, audio") === activeMediaEl)
      ) {
        scheduleHideMediaPill();
      }
    },
    true
  );

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      hideSelectionChip();
      hideMediaPill();
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      hideSelectionChip();
      hideMediaPill();
    },
    { passive: true, capture: true }
  );

  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) return false;
      if (!message || typeof message !== "object") return false;

      if (message.type === "COUNT_PAGE_LINKS") {
        const items = scanPageLinks();
        sendResponse({ ok: true, count: items.length, host: getCurrentHost() });
        return false;
      }
      if (message.type === "SCAN_PAGE_LINKS") {
        const items = scanPageLinks();
        sendResponse({
          ok: true,
          items,
          count: items.length,
          pageUrl: window.location.href,
          host: getCurrentHost(),
        });
        return false;
      }
      return false;
    });
  }

  document.addEventListener(
    "click",
    (event) => {
      if (!event.target || event.target === chipHost || event.target === mediaHost) return;
      if (typeof event.target.closest !== "function") return;
      const link = event.target.closest("a[href]");
      const button = event.target.closest("button");
      const clickable = link || button;
      if (!clickable) return;

      const checksum = findChecksumForLink(clickable);
      if (!checksum) return;
      sendHash(link && link.href && isHttpUrl(link.href) ? link.href : window.location.href, checksum);
    },
    true
  );

  let scanTimeout = null;
  const observer = new MutationObserver(() => {
    if (getChecksumFetchCount() >= MAX_CHECKSUM_FETCHES_PER_PAGE) {
      observer.disconnect();
      return;
    }
    if (scanTimeout) clearTimeout(scanTimeout);
    scanTimeout = setTimeout(() => scanForChecksumFiles(observer), 1000);
  });

  scanForChecksumFiles(observer);
  scanPageForRawHashes();
  setTimeout(() => {
    scanForChecksumFiles(observer);
    scanPageForRawHashes();
  }, 3000);

  if (document.body && getChecksumFetchCount() < MAX_CHECKSUM_FETCHES_PER_PAGE) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})(globalThis);
