const STORAGE_KEYS = {
  ENABLED: "pdm_enabled",
  FLOATING_CHIP_ENABLED: "floatingChipEnabled",
  MEDIA_OVERLAY_ENABLED: "mediaOverlayEnabled",
  MUTED_HOSTS: "mutedHosts",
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

function sendTabMessage(tabId, message, options) {
  return new Promise((resolve) => {
    if (!chrome.tabs || typeof chrome.tabs.sendMessage !== "function") {
      resolve({ ok: false });
      return;
    }
    try {
      const callback = (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false });
      };
      const maybePromise = options
        ? chrome.tabs.sendMessage(tabId, message, options, callback)
        : chrome.tabs.sendMessage(tabId, message, callback);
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

      const tooltip = res.nativeHostAvailable
        ? "Native host available; start the PDM desktop app"
        : "PDM desktop app is unreachable. Make sure Purrfect Download Manager is installed and running.";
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

    const [res, streamRes] = await Promise.all([
      sendTabMessage(activeTab.id, { type: "COUNT_PAGE_LINKS" }, { frameId: 0 }),
      sendRuntimeMessage({ type: "GET_TAB_MEDIA_STREAMS", tabId: activeTab.id }),
    ]);
    const tabCount = res && res.ok && typeof res.count === "number" ? res.count : 0;
    const sniffedCount =
      streamRes && streamRes.ok && Array.isArray(streamRes.streams) ? streamRes.streams.length : 0;
    const totalCount = Math.max(tabCount, sniffedCount);
    if (totalCount > 0) {
      linksCountBadge.textContent = String(totalCount);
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
  ]);

  const chipEnabled = data[STORAGE_KEYS.FLOATING_CHIP_ENABLED] !== false;
  const mediaEnabled = data[STORAGE_KEYS.MEDIA_OVERLAY_ENABLED] !== false;
  mutedHosts = Array.isArray(data[STORAGE_KEYS.MUTED_HOSTS])
    ? data[STORAGE_KEYS.MUTED_HOSTS].map(normalizeHost).filter(Boolean)
    : [];

  interceptToggle.checked = data[STORAGE_KEYS.ENABLED] !== false;
  overlayToggle.checked = chipEnabled || mediaEnabled;
  mediaOverlayToggle.checked = mediaEnabled;

  updateMutedUi();

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== "local") return;
      if (changes[STORAGE_KEYS.MUTED_HOSTS]) {
        const next = changes[STORAGE_KEYS.MUTED_HOSTS].newValue;
        mutedHosts = Array.isArray(next) ? next.map(normalizeHost).filter(Boolean) : [];
        updateMutedUi();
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

  // Grab Page Links
  grabLinksBtn.addEventListener("click", async () => {
    if (!activeTab || typeof activeTab.id !== "number") return;
    grabLinksBtn.disabled = true;
    setActionFeedback("Scanning page...", "muted");

    const [scanRes, streamRes] = await Promise.all([
      sendTabMessage(activeTab.id, { type: "SCAN_PAGE_LINKS" }, { frameId: 0 }),
      sendRuntimeMessage({ type: "GET_TAB_MEDIA_STREAMS", tabId: activeTab.id }),
    ]);
    const sniffed =
      streamRes && streamRes.ok && Array.isArray(streamRes.streams) ? streamRes.streams : [];
    const scannedItems = scanRes && scanRes.ok && Array.isArray(scanRes.items) ? scanRes.items : [];
    if ((!scanRes || !scanRes.ok) && sniffed.length === 0) {
      grabLinksBtn.disabled = false;
      setActionFeedback("Reload the page to scan links.", "error");
      return;
    }

    const seen = new Set();
    const items = [];
    for (const candidate of [...sniffed, ...scannedItems]) {
      if (!candidate || !candidate.url || seen.has(candidate.url)) continue;
      seen.add(candidate.url);
      items.push({ url: candidate.url, filename: candidate.filename || "" });
    }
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
    setActionFeedback("PDM is offline.", "error");
  });

  // Initial checks
  refreshConnectionStatus();
  refreshPageLinkCount();
  setInterval(refreshConnectionStatus, 3000);
});
