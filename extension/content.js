// content.js - Floating Grabber v2 lifecycle wiring: overlay-proof hit testing, auto-pinning, fullscreen, SPA & streams.
(function initPdmContentOverlays(global) {
  if (global.__pdmContentInitDone) return;
  global.__pdmContentInitDone = true;

  const content = global.__pdmContent || {};
  const MAX_CHECKSUM_FETCHES_PER_PAGE = content.MAX_CHECKSUM_FETCHES_PER_PAGE || 0;
  const MAX_CHECKSUM_DOM_SCANS = content.MAX_CHECKSUM_DOM_SCANS || 0;
  const getChecksumFetchCount = content.getChecksumFetchCount || (() => 0);
  const getChecksumDomScanCount = content.getChecksumDomScanCount || (() => 0);
  const isHttpUrl =
    content.isHttpUrl ||
    ((rawUrl) => {
      if (!rawUrl || typeof rawUrl !== "string") return false;
      try {
        const parsed = new URL(rawUrl.trim(), typeof window !== "undefined" ? window.location.href : undefined);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    });
  const findChecksumForLink = content.findChecksumForLink || (() => null);
  const sendHash = content.sendHash || (() => {});
  const scanForChecksumFiles = content.scanForChecksumFiles || (() => {});
  const scanPageForRawHashes = content.scanPageForRawHashes || (() => {});
  const {
    sanitizeMutedHosts,
    getCurrentHost,
    sendMessageAsync,
    extractUrlsFromSelection,
    isPointInsideRect,
    isVideoInViewport,
    isDirectMediaDocument,
    getMediaDismissKey,
    findVideoAtPoint,
    findBestVisibleVideo,
    isEligibleMediaElement,
    mergeStreamsWithPageItems,
    scanPageLinks,
    createOverlayManager,
  } = content;

  const SELECTION_DEBOUNCE_MS = 120;
  const MEDIA_HIDE_DELAY_MS = 260;
  const STORAGE_KEYS = {
    FLOATING_CHIP_ENABLED: "floatingChipEnabled",
    MEDIA_OVERLAY_ENABLED: "mediaOverlayEnabled",
    MUTED_HOSTS: "mutedHosts",
  };

  let floatingChipEnabled = true;
  let mediaOverlayEnabled = true;
  let mutedHosts = [];
  let tabStreams = [];

  let activeMediaEl = null;
  let pinnedMediaEl = null;
  let mediaHideTimer = null;
  let selectionTimer = null;
  let pointerRafPending = false;
  let pointerRafId = null;
  let lastPointer = { x: 0, y: 0 };
  let scrollRafPending = false;
  let lastSpaUrl = typeof window !== "undefined" && window.location ? window.location.href : "";
  const dismissedKeys = new Set();

  let resizeObserver = null;
  let intersectionObserver = null;
  let observedMediaEl = null;

  function isCurrentHostMuted() {
    const host = getCurrentHost();
    return Boolean(host && mutedHosts.includes(host));
  }

  function getDirectDocumentRect() {
    return {
      top: 0,
      left: 0,
      right: window.innerWidth || 1024,
      bottom: window.innerHeight || 768,
      width: window.innerWidth || 1024,
      height: window.innerHeight || 768,
    };
  }

  function getTargetRect(mediaEl) {
    if (mediaEl && typeof mediaEl.getBoundingClientRect === "function") {
      return mediaEl.getBoundingClientRect();
    }
    if (isDirectMediaDocument()) return getDirectDocumentRect();
    return null;
  }

  const overlay = createOverlayManager({
    muteCurrentSite,
    getTabStreams: () => tabStreams,
    getActiveMediaEl: () => activeMediaEl || pinnedMediaEl,
    onHoverBarChange: (hovering) => {
      if (hovering) clearTimeout(mediaHideTimer);
      else scheduleHideIfUnpinned();
    },
    onDismissMedia: () => {
      dismissedKeys.add(getMediaDismissKey(activeMediaEl || pinnedMediaEl));
      if (activeMediaEl === pinnedMediaEl) pinnedMediaEl = null;
      hideActiveMedia();
    },
  });

  async function muteCurrentSite() {
    const host = getCurrentHost();
    if (!host) return;
    if (!mutedHosts.includes(host)) mutedHosts = sanitizeMutedHosts([...mutedHosts, host]);
    overlay.hideSelectionChip();
    pinnedMediaEl = null;
    hideActiveMedia();
    await sendMessageAsync({ type: "MUTE_HOST", host, muted: true });
  }

  function detachObservers() {
    if (resizeObserver && observedMediaEl) {
      try { resizeObserver.unobserve(observedMediaEl); } catch { /* ignore */ }
    }
    if (intersectionObserver && observedMediaEl) {
      try { intersectionObserver.unobserve(observedMediaEl); } catch { /* ignore */ }
    }
    observedMediaEl = null;
  }

  function attachObservers(mediaEl) {
    if (!mediaEl || mediaEl === observedMediaEl) return;
    detachObservers();
    observedMediaEl = mediaEl;

    if (typeof ResizeObserver === "function") {
      if (!resizeObserver) {
        resizeObserver = new ResizeObserver(() => repositionActiveMedia());
      }
      try { resizeObserver.observe(mediaEl); } catch { /* ignore */ }
    }
    if (typeof IntersectionObserver === "function") {
      if (!intersectionObserver) {
        intersectionObserver = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.target !== activeMediaEl) continue;
            if (!entry.isIntersecting) overlay.hideMediaPill();
            else if (pinnedMediaEl === entry.target) showForMedia(entry.target, true);
          }
        });
      }
      try { intersectionObserver.observe(mediaEl); } catch { /* ignore */ }
    }
  }

  function showForMedia(mediaEl, pin = false) {
    syncSpaUrl();
    if (!mediaOverlayEnabled || isCurrentHostMuted()) {
      hideActiveMedia();
      return;
    }
    const key = getMediaDismissKey(mediaEl);
    if (dismissedKeys.has(key)) {
      hideActiveMedia();
      return;
    }
    const rect = getTargetRect(mediaEl);
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    if (!isVideoInViewport(rect, vw, vh)) {
      overlay.hideMediaPill();
      return;
    }
    clearTimeout(mediaHideTimer);
    activeMediaEl = mediaEl || activeMediaEl;
    if (pin && mediaEl) pinnedMediaEl = mediaEl;
    if (mediaEl) attachObservers(mediaEl);
    overlay.showMediaPill(rect);
  }

  function hideActiveMedia() {
    clearTimeout(mediaHideTimer);
    detachObservers();
    activeMediaEl = null;
    overlay.hideMediaPill();
  }

  function repositionActiveMedia() {
    if (!mediaOverlayEnabled || isCurrentHostMuted()) {
      hideActiveMedia();
      return;
    }
    const target = activeMediaEl || pinnedMediaEl;
    if (!target && !isDirectMediaDocument()) return;
    if (dismissedKeys.has(getMediaDismissKey(target))) {
      overlay.hideMediaPill();
      return;
    }
    const rect = getTargetRect(target);
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    if (!isVideoInViewport(rect, vw, vh)) {
      overlay.hideMediaPill();
      return;
    }
    if (!activeMediaEl && target) activeMediaEl = target;
    overlay.showMediaPill(rect);
  }

  function scheduleHideIfUnpinned() {
    clearTimeout(mediaHideTimer);
    mediaHideTimer = setTimeout(() => {
      if (overlay.isHoveringMediaBar() || overlay.isDropdownOpen()) return;
      if (pinnedMediaEl || isDirectMediaDocument()) return;
      if (activeMediaEl) {
        const rect = getTargetRect(activeMediaEl);
        if (isPointInsideRect(lastPointer.x, lastPointer.y, rect)) return;
      }
      if (overlay.isPointInsideMediaBar(lastPointer.x, lastPointer.y)) return;
      hideActiveMedia();
    }, MEDIA_HIDE_DELAY_MS);
  }

  async function refreshTabStreams() {
    const res = await sendMessageAsync({ type: "GET_TAB_MEDIA_STREAMS" });
    if (res && res.ok && Array.isArray(res.streams)) {
      tabStreams = res.streams;
      overlay.refreshStreamsUi();
      if (isDirectMediaDocument()) showForMedia(findBestVisibleVideo(), true);
    }
  }

  function syncSpaUrl() {
    const currentUrl = typeof window !== "undefined" && window.location ? window.location.href : "";
    if (!currentUrl || currentUrl === lastSpaUrl) return;
    lastSpaUrl = currentUrl;
    dismissedKeys.clear();
    pinnedMediaEl = null;
    overlay.closeDropdown();
    hideActiveMedia();
    refreshTabStreams();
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
      if (isCurrentHostMuted()) {
        overlay.hideSelectionChip();
        hideActiveMedia();
      } else if (isDirectMediaDocument()) {
        showForMedia(findBestVisibleVideo(), true);
      }
    } catch {
      // Keep safe defaults
    }
  }

  hydrateOverlaySettings();
  refreshTabStreams();

  if (isDirectMediaDocument()) {
    showForMedia(findBestVisibleVideo(), true);
  }

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== "local") return;
      if (changes[STORAGE_KEYS.FLOATING_CHIP_ENABLED]) {
        floatingChipEnabled = changes[STORAGE_KEYS.FLOATING_CHIP_ENABLED].newValue !== false;
        if (!floatingChipEnabled) overlay.hideSelectionChip();
      }
      if (changes[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED]) {
        mediaOverlayEnabled = changes[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED].newValue !== false;
        if (!mediaOverlayEnabled) hideActiveMedia();
      }
      if (changes[STORAGE_KEYS.MUTED_HOSTS]) {
        mutedHosts = sanitizeMutedHosts(changes[STORAGE_KEYS.MUTED_HOSTS].newValue);
        if (isCurrentHostMuted()) {
          overlay.hideSelectionChip();
          hideActiveMedia();
        }
      }
    });
  }

  function evaluateSelection() {
    if (!floatingChipEnabled || isCurrentHostMuted()) {
      overlay.hideSelectionChip();
      return;
    }
    const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      overlay.resetDismissedSelection();
      overlay.hideSelectionChip();
      return;
    }
    const urls = extractUrlsFromSelection(selection);
    if (urls.length === 0) {
      overlay.resetDismissedSelection();
      overlay.hideSelectionChip();
      return;
    }
    const range = selection.getRangeAt(0);
    const rect =
      typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    overlay.showSelectionChipForRange(urls, rect);
  }

  function scheduleSelectionCheck() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(evaluateSelection, SELECTION_DEBOUNCE_MS);
  }

  let lastTrustedInteractionAt = 0;

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event && event.isTrusted) lastTrustedInteractionAt = Date.now();
    },
    true
  );
  document.addEventListener(
    "mouseup",
    (event) => {
      if (!event || !event.isTrusted) return;
      lastTrustedInteractionAt = Date.now();
      scheduleSelectionCheck();
    },
    true
  );
  document.addEventListener(
    "keyup",
    (event) => {
      if (!event || !event.isTrusted) return;
      lastTrustedInteractionAt = Date.now();
      scheduleSelectionCheck();
    },
    true
  );
  document.addEventListener("selectionchange", () => {
    const userActive =
      (typeof navigator !== "undefined" && Boolean(navigator.userActivation?.isActive)) ||
      Date.now() - lastTrustedInteractionAt < 1500;
    if (!userActive) {
      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        overlay.resetDismissedSelection();
        overlay.hideSelectionChip();
      }
      return;
    }
    scheduleSelectionCheck();
  });

  function evaluatePointerAt(x, y) {
    if (!mediaOverlayEnabled || isCurrentHostMuted()) return;
    if (overlay.isPointInsideMediaBar(x, y)) {
      clearTimeout(mediaHideTimer);
      return;
    }
    const hit = findVideoAtPoint(x, y);
    if (hit) {
      showForMedia(hit, hit === pinnedMediaEl);
    } else if (activeMediaEl && !pinnedMediaEl && !isDirectMediaDocument()) {
      const rect = getTargetRect(activeMediaEl);
      if (!isPointInsideRect(x, y, rect)) scheduleHideIfUnpinned();
    }
  }

  function cancelPendingPointerRaf() {
    if (pointerRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pointerRafId);
    }
    pointerRafId = null;
    pointerRafPending = false;
  }

  function schedulePointerEvaluation() {
    if (pointerRafPending) return;
    pointerRafPending = true;
    const run = () => {
      pointerRafId = null;
      pointerRafPending = false;
      if (typeof document !== "undefined" && document.hidden) return;
      evaluatePointerAt(lastPointer.x, lastPointer.y);
    };
    if (typeof requestAnimationFrame === "function") {
      pointerRafId = requestAnimationFrame(run);
    } else {
      run();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (typeof document !== "undefined" && document.hidden) {
      cancelPendingPointerRaf();
    }
  });
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", cancelPendingPointerRaf);
  }

  document.addEventListener(
    "pointermove",
    (event) => {
      syncSpaUrl();
      lastPointer = { x: event.clientX || 0, y: event.clientY || 0 };
      schedulePointerEvaluation();
    },
    { passive: true, capture: true }
  );

  document.addEventListener(
    "pointerover",
    (event) => {
      if (!mediaOverlayEnabled || isCurrentHostMuted()) return;
      const { mediaHost } = overlay.getHosts();
      if (event.target === mediaHost) return;
      if (typeof event.clientX === "number" && typeof event.clientY === "number") {
        lastPointer = { x: event.clientX, y: event.clientY };
        schedulePointerEvaluation();
      }
    },
    true
  );

  document.addEventListener(
    "pointerout",
    (event) => {
      if (!activeMediaEl) return;
      const rect = getTargetRect(activeMediaEl);
      const x = typeof event.clientX === "number" ? event.clientX : lastPointer.x;
      const y = typeof event.clientY === "number" ? event.clientY : lastPointer.y;
      if (isPointInsideRect(x, y, rect) || overlay.isPointInsideMediaBar(x, y)) return;
      scheduleHideIfUnpinned();
    },
    true
  );

  for (const evtName of ["play", "playing", "loadedmetadata", "canplay"]) {
    document.addEventListener(
      evtName,
      (event) => {
        const target = event.target;
        if (!target || !target.tagName) return;
        const tag = target.tagName.toLowerCase();
        if (tag !== "video" && tag !== "audio") return;
        syncSpaUrl();
        if (evtName === "loadedmetadata") {
          dismissedKeys.delete(getMediaDismissKey(target));
        }
        if (isEligibleMediaElement(target)) showForMedia(target, true);
      },
      true
    );
  }

  document.addEventListener(
    "emptied",
    (event) => {
      if (event.target && event.target === pinnedMediaEl) {
        dismissedKeys.delete(getMediaDismissKey(event.target));
        pinnedMediaEl = null;
      }
      syncSpaUrl();
    },
    true
  );

  function scheduleReposition() {
    overlay.hideSelectionChip();
    if (scrollRafPending) return;
    scrollRafPending = true;
    const run = () => {
      scrollRafPending = false;
      repositionActiveMedia();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  }

  window.addEventListener("scroll", scheduleReposition, { passive: true, capture: true });
  window.addEventListener("resize", scheduleReposition, { passive: true });

  for (const fsEvent of ["fullscreenchange", "webkitfullscreenchange"]) {
    document.addEventListener(fsEvent, () => {
      overlay.remountAllHosts();
      repositionActiveMedia();
    });
  }

  for (const spaEvent of ["popstate", "hashchange", "yt-navigate-finish"]) {
    window.addEventListener(spaEvent, syncSpaUrl);
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      overlay.hideSelectionChip();
      if (overlay.isDropdownOpen()) overlay.closeDropdown();
      else hideActiveMedia();
    }
  });

  document.addEventListener(
    "click",
    (event) => {
      if (!event || !event.isTrusted) return;
      lastTrustedInteractionAt = Date.now();
      const { chipHost, mediaHost } = overlay.getHosts();
      if (overlay.isDropdownOpen() && event.target !== mediaHost) {
        overlay.closeDropdown();
      }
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

  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) return false;
      if (!message || typeof message !== "object") return false;

      if (message.type === "MEDIA_STREAMS_UPDATED" && Array.isArray(message.streams)) {
        tabStreams = message.streams;
        overlay.refreshStreamsUi();
        if (isDirectMediaDocument()) showForMedia(findBestVisibleVideo(), true);
        return false;
      }
      if (message.type === "COUNT_PAGE_LINKS") {
        const items = mergeStreamsWithPageItems(scanPageLinks(), tabStreams);
        sendResponse({ ok: true, count: items.length, host: getCurrentHost() });
        return false;
      }
      if (message.type === "SCAN_PAGE_LINKS") {
        const items = mergeStreamsWithPageItems(scanPageLinks(), tabStreams);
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

  const isTopFrame = (() => {
    try {
      return typeof window !== "undefined" && window.top === window;
    } catch {
      return false;
    }
  })();

  if (isTopFrame && MAX_CHECKSUM_FETCHES_PER_PAGE > 0) {
    let scanTimeout = null;
    const shouldStopChecksumObserver = () =>
      getChecksumFetchCount() >= MAX_CHECKSUM_FETCHES_PER_PAGE ||
      getChecksumDomScanCount() >= MAX_CHECKSUM_DOM_SCANS;
    const observer = new MutationObserver(() => {
      if (shouldStopChecksumObserver()) {
        if (scanTimeout) {
          clearTimeout(scanTimeout);
          scanTimeout = null;
        }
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

    if (document.body && !shouldStopChecksumObserver()) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }
})(globalThis);
