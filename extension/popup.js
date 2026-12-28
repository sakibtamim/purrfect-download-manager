const STORAGE_KEYS = {
  ENABLED: "pdm_enabled",
  FLOATING_CHIP_ENABLED: "floatingChipEnabled",
  MEDIA_OVERLAY_ENABLED: "mediaOverlayEnabled",
  MUTED_HOSTS: "mutedHosts",
  PAIRING_TOKEN: "pairingToken",
  LEGACY_FALLBACK_ENABLED: "legacyFallbackEnabled",
  TOKEN_REJECTED: "pdm_token_rejected",
};

function normalizeHost(rawHost) {
  if (!rawHost || typeof rawHost !== "string") return "";
  return rawHost.trim().toLowerCase().replace(/\.+$/, "");
}

function isHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    try {
      const maybePromise = chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false });
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (res) => resolve(res || { ok: false }),
          (err) => resolve({ ok: false, error: err?.message || "Message failed" })
        );
      }
    } catch (err) {
      resolve({ ok: false, error: err?.message || "Runtime unavailable" });
    }
  });
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    if (!chrome.tabs || typeof chrome.tabs.sendMessage !== "function") {
      resolve({ ok: false });
      return;
    }
    try {
      const maybePromise = chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false });
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (res) => resolve(res || { ok: false }),
          () => resolve({ ok: false })
        );
      }
    } catch {
      resolve({ ok: false });
    }
  });
}

function queryActiveTab() {
  return new Promise((resolve) => {
    if (!chrome.tabs || typeof chrome.tabs.query !== "function") {
      resolve(null);
      return;
    }
    try {
      const maybePromise = chrome.tabs.query(
        { active: true, currentWindow: true },
        (tabs) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(Array.isArray(tabs) ? tabs[0] || null : null);
        }
      );
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (tabs) => resolve(Array.isArray(tabs) ? tabs[0] || null : null),
          () => resolve(null)
        );
      }
    } catch {
      resolve(null);
    }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  const statusPill = document.getElementById("status-pill");
  const statusText = document.getElementById("status-text");
  const settingsToggleBtn = document.getElementById("settings-toggle-btn");
  const settingsDrawer = document.getElementById("settings-drawer");

  const grabLinksBtn = document.getElementById("grab-links-btn");
  const linksCountBadge = document.getElementById("links-count-badge");
  const actionFeedback = document.getElementById("action-feedback");

  const interceptToggle = document.getElementById("intercept-toggle");
  const overlayToggle = document.getElementById("overlay-toggle");
  const mediaOverlayToggle = document.getElementById("media-overlay-toggle");
  const resetMutedBtn = document.getElementById("reset-muted-btn");

  const legacyFallbackToggle = document.getElementById("legacy-fallback-toggle");
  const tokenInput = document.getElementById("pairing-token-input");
  const saveTokenBtn = document.getElementById("save-token-btn");
  const clearTokenBtn = document.getElementById("clear-token-btn");
  const pairingFeedback = document.getElementById("pairing-feedback");

  const muteSiteBtn = document.getElementById("mute-site-btn");
  const muteSiteLabel = document.getElementById("mute-site-label");
  const muteSiteHost = document.getElementById("mute-site-host");
  const openAppBtn = document.getElementById("open-app-btn");

  let mutedHosts = [];
  let activeTab = null;
  let activeHost = "";
  let isCheckingStatus = false;

  function setStatus(kind, label, tooltip) {
    statusPill.className = `status-pill ${kind}`;
    statusText.textContent = label;
    statusPill.title = tooltip || label;
  }

  function setActionFeedback(message, kind = "") {
    if (!message) {
      actionFeedback.hidden = true;
      actionFeedback.textContent = "";
      return;
    }
    actionFeedback.hidden = false;
    actionFeedback.textContent = message;
    actionFeedback.className = kind ? `action-feedback ${kind}` : "action-feedback";
  }

  function setPairingFeedback(message, isError = false) {
    if (!message) {
      pairingFeedback.hidden = true;
      pairingFeedback.textContent = "";
      return;
    }
    pairingFeedback.hidden = false;
    pairingFeedback.textContent = message;
    pairingFeedback.className = isError
      ? "pairing-feedback error"
      : "pairing-feedback";
  }

  function updateMutedUi() {
    resetMutedBtn.textContent = `Reset muted sites (${mutedHosts.length})`;
    resetMutedBtn.disabled = mutedHosts.length === 0;

    if (!activeHost) {
      muteSiteBtn.disabled = true;
      muteSiteBtn.classList.remove("muted");
      muteSiteLabel.textContent = "Mute this site";
      muteSiteHost.hidden = true;
      return;
    }

    const isMuted = mutedHosts.includes(activeHost);
    muteSiteBtn.disabled = false;
    muteSiteBtn.classList.toggle("muted", isMuted);
    muteSiteLabel.textContent = isMuted ? "Unmute this site" : "Mute this site";
    muteSiteHost.textContent = activeHost;
    muteSiteHost.hidden = false;
    muteSiteBtn.title = isMuted
      ? `Re-enable PDM chip and media button on ${activeHost}`
      : `Hide PDM chip and media button on ${activeHost}`;
  }

  async function refreshConnectionStatus() {
    if (isCheckingStatus) return;
    isCheckingStatus = true;
    try {
      const res = await sendRuntimeMessage({ type: "GET_CONNECTION_STATUS" });
      if (!res || !res.ok) {
        setStatus("offline", "Offline", "Could not reach PDM extension worker");
        return;
      }

      if (res.connected && res.transport === "native") {
        setStatus("online", "Ready", "Connected via Native Messaging");
        return;
      }

      if (res.connected && res.transport === "legacy-http") {
        setStatus(
          "warning",
          "Legacy HTTP",
          `Connected via legacy HTTP bridge (port ${res.port || ""})`
        );
        return;
      }

      if (res.reason === "unauthorized") {
        setStatus(
          "offline",
          "Offline",
          "Legacy HTTP token rejected — update it in settings"
        );
        return;
      }

      const tooltip = res.nativeHostAvailable
        ? "Native host available; start the PDM desktop app"
        : "PDM is offline — start the desktop app or configure Legacy HTTP token";
      setStatus("offline", "Offline", tooltip);
    } finally {
      isCheckingStatus = false;
    }
  }

  async function refreshPageLinkCount() {
    activeTab = await queryActiveTab();
    if (!activeTab || typeof activeTab.id !== "number" || !isHttpUrl(activeTab.url)) {
      activeHost = "";
      grabLinksBtn.disabled = true;
      linksCountBadge.hidden = true;
      updateMutedUi();
      return;
    }

    try {
      activeHost = normalizeHost(new URL(activeTab.url).hostname);
    } catch {
      activeHost = "";
    }
    grabLinksBtn.disabled = false;
    updateMutedUi();

    const res = await sendTabMessage(activeTab.id, { type: "COUNT_PAGE_LINKS" });
    if (res && res.ok && typeof res.count === "number" && res.count > 0) {
      linksCountBadge.textContent = String(res.count);
      linksCountBadge.hidden = false;
    } else {
      linksCountBadge.hidden = true;
    }
  }

  // Hydrate persisted state
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.ENABLED,
    STORAGE_KEYS.FLOATING_CHIP_ENABLED,
    STORAGE_KEYS.MEDIA_OVERLAY_ENABLED,
    STORAGE_KEYS.MUTED_HOSTS,
    STORAGE_KEYS.PAIRING_TOKEN,
    STORAGE_KEYS.LEGACY_FALLBACK_ENABLED,
  ]);

  const chipEnabled = data[STORAGE_KEYS.FLOATING_CHIP_ENABLED] !== false;
  const mediaEnabled = data[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED] !== false;
  mutedHosts = Array.isArray(data[STORAGE_KEYS.MUTED_HOSTS])
    ? data[STORAGE_KEYS.MUTED_HOSTS].map(normalizeHost).filter(Boolean)
    : [];

  interceptToggle.checked = data[STORAGE_KEYS.ENABLED] !== false;
  overlayToggle.checked = chipEnabled || mediaEnabled;
  mediaOverlayToggle.checked = mediaEnabled;
  legacyFallbackToggle.checked = data[STORAGE_KEYS.LEGACY_FALLBACK_ENABLED] !== false;
  tokenInput.value =
    typeof data[STORAGE_KEYS.PAIRING_TOKEN] === "string"
      ? data[STORAGE_KEYS.PAIRING_TOKEN].trim()
      : "";

  updateMutedUi();

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== "local") return;
      if (changes[STORAGE_KEYS.MUTED_HOSTS]) {
        const next = changes[STORAGE_KEYS.MUTED_HOSTS].newValue;
        mutedHosts = Array.isArray(next) ? next.map(normalizeHost).filter(Boolean) : [];
        updateMutedUi();
      }
      if (
        changes[STORAGE_KEYS.PAIRING_TOKEN] ||
        changes[STORAGE_KEYS.LEGACY_FALLBACK_ENABLED] ||
        changes[STORAGE_KEYS.TOKEN_REJECTED]
      ) {
        refreshConnectionStatus();
      }
    });
  }

  // Settings drawer toggle
  settingsToggleBtn.addEventListener("click", () => {
    const isOpen = !settingsDrawer.hidden;
    settingsDrawer.hidden = isOpen;
    settingsToggleBtn.setAttribute("aria-expanded", String(!isOpen));
  });

  // Switches
  interceptToggle.addEventListener("change", (e) => {
    chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: e.target.checked });
  });

  overlayToggle.addEventListener("change", (e) => {
    const enabled = e.target.checked;
    mediaOverlayToggle.checked = enabled;
    chrome.storage.local.set({
      [STORAGE_KEYS.FLOATING_CHIP_ENABLED]: enabled,
      [STORAGE_KEYS.MEDIA_OVERLAY_ENABLED]: enabled,
    });
  });

  mediaOverlayToggle.addEventListener("change", (e) => {
    const enabled = e.target.checked;
    chrome.storage.local.set({ [STORAGE_KEYS.MEDIA_OVERLAY_ENABLED]: enabled });
    if (enabled && !overlayToggle.checked) {
      overlayToggle.checked = true;
    }
  });

  // Reset muted sites
  resetMutedBtn.addEventListener("click", async () => {
    const res = await sendRuntimeMessage({ type: "RESET_MUTED_HOSTS" });
    if (res && res.ok) {
      mutedHosts = [];
      updateMutedUi();
    }
  });

  // Legacy HTTP fallback controls inside settings drawer
  legacyFallbackToggle.addEventListener("change", (e) => {
    chrome.storage.local.set({
      [STORAGE_KEYS.LEGACY_FALLBACK_ENABLED]: e.target.checked,
    });
    refreshConnectionStatus();
  });

  saveTokenBtn.addEventListener("click", async () => {
    const trimmed = tokenInput.value.trim();
    if (!trimmed) {
      setPairingFeedback("Enter a token from PDM Settings.", true);
      tokenInput.focus();
      return;
    }
    await chrome.storage.local.set({
      [STORAGE_KEYS.PAIRING_TOKEN]: trimmed,
      [STORAGE_KEYS.TOKEN_REJECTED]: false,
    });
    setPairingFeedback("Token saved.");
    refreshConnectionStatus();
  });

  clearTokenBtn.addEventListener("click", async () => {
    tokenInput.value = "";
    await chrome.storage.local.remove([
      STORAGE_KEYS.PAIRING_TOKEN,
      STORAGE_KEYS.TOKEN_REJECTED,
    ]);
    setPairingFeedback("Token cleared.");
    refreshConnectionStatus();
  });

  // Grab Page Links
  grabLinksBtn.addEventListener("click", async () => {
    if (!activeTab || typeof activeTab.id !== "number") return;
    grabLinksBtn.disabled = true;
    setActionFeedback("Scanning page...", "muted");

    const scanRes = await sendTabMessage(activeTab.id, { type: "SCAN_PAGE_LINKS" });
    if (!scanRes || !scanRes.ok) {
      grabLinksBtn.disabled = false;
      setActionFeedback("Reload the page to scan links.", "error");
      return;
    }

    const items = Array.isArray(scanRes.items) ? scanRes.items : [];
    if (items.length === 0) {
      grabLinksBtn.disabled = false;
      linksCountBadge.hidden = true;
      setActionFeedback("No downloadable links found.", "muted");
      return;
    }

    const batchRes = await sendRuntimeMessage({
      type: "DOWNLOAD_BATCH",
      urls: items.map((item) => ({ url: item.url, filename: item.filename })),
      referrer: scanRes.pageUrl || activeTab.url || "",
      pageUrl: scanRes.pageUrl || activeTab.url || "",
    });
    grabLinksBtn.disabled = false;

    if (batchRes && batchRes.ok) {
      const count = typeof batchRes.count === "number" ? batchRes.count : items.length;
      setActionFeedback(`Sent ${count} link${count === 1 ? "" : "s"} to PDM!`);
    } else if (batchRes?.reason === "offline") {
      setActionFeedback("PDM is offline.", "error");
    } else if (batchRes?.reason === "unauthorized") {
      setActionFeedback("Legacy token rejected.", "error");
    } else {
      setActionFeedback(batchRes?.error || "Could not send links.", "error");
    }
  });

  // Mute / Unmute current site
  muteSiteBtn.addEventListener("click", async () => {
    if (!activeHost) return;
    const currentlyMuted = mutedHosts.includes(activeHost);
    const res = await sendRuntimeMessage({
      type: "MUTE_HOST",
      host: activeHost,
      muted: !currentlyMuted,
    });
    if (res && res.ok) {
      mutedHosts = Array.isArray(res.mutedHosts)
        ? res.mutedHosts.map(normalizeHost).filter(Boolean)
        : mutedHosts;
      updateMutedUi();
    }
  });

  // Open PDM
  openAppBtn.addEventListener("click", async () => {
    const res = await sendRuntimeMessage({ type: "OPEN_PDM" });
    if (res && res.ok) {
      if (typeof window.close === "function") window.close();
      return;
    }
    if (res?.reason === "unauthorized") {
      setActionFeedback("Legacy token rejected.", "error");
      return;
    }
    setActionFeedback("PDM is offline.", "error");
  });

  // Initial checks
  refreshConnectionStatus();
  refreshPageLinkCount();
  setInterval(refreshConnectionStatus, 3000);
});
