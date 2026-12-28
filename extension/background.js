// background.js - MV3 service worker / event page wiring for Purrfect Download Manager.
if (typeof importScripts === "function") {
  importScripts("bg-hash-cache.js", "bg-transport.js");
}

const {
  STORAGE_KEYS,
  MAX_MUTED_HOSTS,
  normalizeHost,
  sanitizeMutedHosts,
  isHttpUrl,
  isSupportedDownloadUrl,
  sanitizeFilename,
  normalizeBatchUrls,
  isValidChecksum,
  storeHash,
  lookupHash,
  collectCookiesForUrl,
  isValidNativeHealth,
  sendNative,
  findActivePdmPort,
  getUserAgent,
  buildDownloadPayload,
  postLegacyJson,
  getLegacyShow,
} = globalThis.__pdmBg;

let pdmEnabled = false;
let pairingToken = "";
let legacyFallbackEnabled = true;
let tokenRejected = false;
let mutedHosts = [];
let storageHydrated = false;
let storageReadyPromise = null;

function setTokenRejected(rejected) {
  tokenRejected = Boolean(rejected);
  chrome.storage.local.set({ [STORAGE_KEYS.TOKEN_REJECTED]: tokenRejected });
}

function canUseLegacyFallback() {
  return Boolean(legacyFallbackEnabled && pairingToken);
}

function hydrateState() {
  if (!storageReadyPromise) {
    storageReadyPromise = (async () => {
      try {
        const data = await chrome.storage.local.get([
          STORAGE_KEYS.ENABLED,
          STORAGE_KEYS.PAIRING_TOKEN,
          STORAGE_KEYS.LEGACY_FALLBACK_ENABLED,
          STORAGE_KEYS.TOKEN_REJECTED,
          STORAGE_KEYS.MUTED_HOSTS,
        ]);
        pdmEnabled = data[STORAGE_KEYS.ENABLED] !== false;
        pairingToken =
          typeof data[STORAGE_KEYS.PAIRING_TOKEN] === "string"
            ? data[STORAGE_KEYS.PAIRING_TOKEN].trim()
            : "";
        legacyFallbackEnabled = data[STORAGE_KEYS.LEGACY_FALLBACK_ENABLED] !== false;
        tokenRejected = Boolean(data[STORAGE_KEYS.TOKEN_REJECTED]);
        mutedHosts = sanitizeMutedHosts(data[STORAGE_KEYS.MUTED_HOSTS]);
        storageHydrated = true;
      } catch (err) {
        console.warn("Failed to hydrate PDM extension storage:", err);
        storageReadyPromise = null;
      }
    })();
  }
  return storageReadyPromise;
}

async function ensureStateLoaded() {
  if (!storageHydrated) await hydrateState();
}

hydrateState();

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== "local") return;
    if (changes[STORAGE_KEYS.ENABLED]) {
      pdmEnabled = changes[STORAGE_KEYS.ENABLED].newValue !== false;
      storageHydrated = true;
    }
    if (changes[STORAGE_KEYS.PAIRING_TOKEN]) {
      const nextToken = changes[STORAGE_KEYS.PAIRING_TOKEN].newValue;
      pairingToken = typeof nextToken === "string" ? nextToken.trim() : "";
      storageHydrated = true;
    }
    if (changes[STORAGE_KEYS.LEGACY_FALLBACK_ENABLED]) {
      legacyFallbackEnabled = changes[STORAGE_KEYS.LEGACY_FALLBACK_ENABLED].newValue !== false;
      storageHydrated = true;
    }
    if (changes[STORAGE_KEYS.TOKEN_REJECTED]) {
      tokenRejected = Boolean(changes[STORAGE_KEYS.TOKEN_REJECTED].newValue);
      storageHydrated = true;
    }
    if (changes[STORAGE_KEYS.MUTED_HOSTS]) {
      mutedHosts = sanitizeMutedHosts(changes[STORAGE_KEYS.MUTED_HOSTS].newValue);
      storageHydrated = true;
    }
  });
}

function notifyUser(message) {
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Purrfect Download Manager",
      message,
    });
  } catch (err) {
    console.warn("Failed to display notification:", err);
  }
}

function notifyDownloadFailure(result) {
  if (result.reason === "unauthorized") {
    console.error(`PDM rejected legacy pairing token (HTTP ${result.status}).`);
    notifyUser("Legacy HTTP token rejected — update it in extension settings.");
    return;
  }
  if (result.status === 400) {
    console.error("PDM rejected download request (HTTP 400).");
    notifyUser("PDM rejected this download URL (unsupported or invalid request).");
    return;
  }
  console.error("Failed to connect to PDM via Native Messaging or legacy HTTP bridge.");
  notifyUser("Failed to send download to PDM. Make sure the app is running!");
}

async function getConnectionStatus() {
  await ensureStateLoaded();
  const nativeHealth = await sendNative({ type: "health" });
  if (isValidNativeHealth(nativeHealth)) {
    const running = Boolean(nativeHealth.running);
    return {
      ok: true,
      connected: running,
      running,
      transport: "native",
      protocol: nativeHealth.protocol,
      nativeHostAvailable: true,
      legacyConfigured: canUseLegacyFallback(),
    };
  }

  if (canUseLegacyFallback()) {
    const active = await findActivePdmPort(pairingToken);
    if (!active) {
      return {
        ok: true,
        connected: false,
        running: false,
        transport: "none",
        nativeHostAvailable: false,
        legacyConfigured: true,
        reason: "offline",
      };
    }
    if (tokenRejected || !active.paired) {
      return {
        ok: true,
        connected: false,
        running: true,
        transport: "legacy-http",
        port: active.port,
        nativeHostAvailable: false,
        legacyConfigured: true,
        reason: "unauthorized",
      };
    }
    return {
      ok: true,
      connected: true,
      running: true,
      transport: "legacy-http",
      port: active.port,
      nativeHostAvailable: false,
      legacyConfigured: true,
    };
  }

  return {
    ok: true,
    connected: false,
    running: false,
    transport: "none",
    nativeHostAvailable: false,
    legacyConfigured: false,
    reason: "offline",
  };
}

async function buildEnrichedDownloadPayload(downloadItem) {
  const cookieString = await collectCookiesForUrl(downloadItem.url);
  const cleanFilename = sanitizeFilename(downloadItem.filename);
  const matchedHash = lookupHash(
    downloadItem.url,
    downloadItem.finalUrl,
    cleanFilename,
    downloadItem.referrer
  );
  return buildDownloadPayload({
    url: downloadItem.url,
    referrer: downloadItem.referrer,
    cookies: cookieString,
    filename: cleanFilename,
    fileSize: downloadItem.fileSize || 0,
    checksum: matchedHash,
  });
}

async function interceptAndSendDownload(downloadItem) {
  if (!downloadItem || !isSupportedDownloadUrl(downloadItem.url)) {
    return { ok: false, reason: "unsupported" };
  }

  await ensureStateLoaded();
  const nativeHealth = await sendNative({ type: "health" });
  if (isValidNativeHealth(nativeHealth)) {
    if (!nativeHealth.running) {
      return { ok: false, reason: "offline", transport: "native" };
    }
    const payload = await buildEnrichedDownloadPayload(downloadItem);
    const nativeRes = await sendNative({ type: "download", ...payload });
    if (nativeRes && nativeRes.ok === true) {
      return { ok: true, transport: "native" };
    }
    if (!nativeRes?.nativeError) {
      return {
        ok: false,
        reason: nativeRes?.reason || "error",
        status: nativeRes?.status,
        error: nativeRes?.error,
        transport: "native",
      };
    }
  }

  if (!canUseLegacyFallback()) {
    return { ok: false, reason: "offline", transport: "none" };
  }

  const active = await findActivePdmPort(pairingToken);
  if (!active) {
    return { ok: false, reason: "offline", transport: "legacy-http" };
  }

  const payload = await buildEnrichedDownloadPayload(downloadItem);
  return postLegacyJson(active.port, "/download", payload, pairingToken, setTokenRejected);
}

async function handleDownloadBatch(message) {
  await ensureStateLoaded();
  const urls = normalizeBatchUrls(message.urls);
  if (urls.length === 0) {
    return { ok: false, reason: "invalid_urls", error: "No valid HTTP/HTTPS URLs to send." };
  }

  const pageUrl = isHttpUrl(message.pageUrl) ? message.pageUrl : "";
  const referrer = isHttpUrl(message.referrer) ? message.referrer : pageUrl;
  const cookies = await collectCookiesForUrl(pageUrl || urls[0].url);
  const body = { urls, referrer, cookies, userAgent: getUserAgent(), pageUrl };

  const nativeRes = await sendNative({ type: "download_batch", ...body });
  if (nativeRes && nativeRes.ok === true) {
    return {
      ok: true,
      transport: "native",
      count: typeof nativeRes.count === "number" ? nativeRes.count : urls.length,
    };
  }
  if (nativeRes && !nativeRes.nativeError) {
    return {
      ok: false,
      reason: nativeRes.reason || "error",
      error: nativeRes.error || "PDM rejected batch download.",
      transport: "native",
    };
  }

  if (!canUseLegacyFallback()) {
    return { ok: false, reason: "offline", error: "PDM is offline." };
  }
  const active = await findActivePdmPort(pairingToken);
  if (!active) {
    return { ok: false, reason: "offline", error: "PDM is offline." };
  }

  const legacyRes = await postLegacyJson(
    active.port,
    "/downloads/batch",
    body,
    pairingToken,
    setTokenRejected
  );
  if (legacyRes.ok) {
    return {
      ok: true,
      transport: "legacy-http",
      count: typeof legacyRes.data?.count === "number" ? legacyRes.data.count : urls.length,
    };
  }
  return legacyRes;
}

async function handleGrabMedia(message) {
  await ensureStateLoaded();
  const pageUrl = isHttpUrl(message.pageUrl) ? message.pageUrl : "";
  const targetUrl = isHttpUrl(message.url) ? message.url : pageUrl;
  if (!targetUrl) {
    return { ok: false, reason: "invalid_url", error: "No valid media URL found." };
  }

  const referrer = isHttpUrl(message.referrer) ? message.referrer : pageUrl;
  const filename = sanitizeFilename(message.filename);
  const cookies = await collectCookiesForUrl(targetUrl);
  const body = {
    url: targetUrl,
    pageUrl: pageUrl || targetUrl,
    referrer,
    cookies,
    userAgent: getUserAgent(),
  };
  if (filename) body.filename = filename;

  const nativeRes = await sendNative({ type: "grab_media", ...body });
  if (nativeRes && nativeRes.ok === true) return { ok: true, transport: "native" };
  if (nativeRes && !nativeRes.nativeError) {
    return {
      ok: false,
      reason: nativeRes.reason || "error",
      error: nativeRes.error || "PDM rejected media grab.",
      transport: "native",
    };
  }

  if (!canUseLegacyFallback()) {
    return { ok: false, reason: "offline", error: "PDM is offline." };
  }
  const active = await findActivePdmPort(pairingToken);
  if (!active) {
    return { ok: false, reason: "offline", error: "PDM is offline." };
  }

  return postLegacyJson(active.port, "/grab-media", body, pairingToken, setTokenRejected);
}

async function handleOpenPdm() {
  await ensureStateLoaded();
  const nativeRes = await sendNative({ type: "show" });
  if (nativeRes && nativeRes.ok === true) return { ok: true, transport: "native" };
  if (nativeRes && !nativeRes.nativeError) {
    return {
      ok: false,
      reason: nativeRes.reason || "error",
      error: nativeRes.error || "Could not open PDM.",
      transport: "native",
    };
  }

  if (!canUseLegacyFallback()) {
    return { ok: false, reason: "offline", error: "PDM is offline." };
  }
  const active = await findActivePdmPort(pairingToken);
  if (!active) {
    return { ok: false, reason: "offline", error: "PDM is offline." };
  }

  return getLegacyShow(active.port, pairingToken, setTokenRejected);
}

async function handleMuteHost(rawHost, muted) {
  await ensureStateLoaded();
  const host = normalizeHost(rawHost);
  if (!host) return { ok: false, error: "Invalid hostname" };

  const nextSet = new Set(mutedHosts);
  const shouldMute = muted === undefined ? !nextSet.has(host) : Boolean(muted);
  if (shouldMute) {
    nextSet.delete(host);
    nextSet.add(host);
  } else {
    nextSet.delete(host);
  }

  let nextList = Array.from(nextSet);
  if (nextList.length > MAX_MUTED_HOSTS) {
    nextList = nextList.slice(nextList.length - MAX_MUTED_HOSTS);
  }
  mutedHosts = nextList;
  await chrome.storage.local.set({ [STORAGE_KEYS.MUTED_HOSTS]: mutedHosts });
  return { ok: true, host, muted: shouldMute, mutedHosts };
}

async function handleResetMutedHosts() {
  await ensureStateLoaded();
  mutedHosts = [];
  await chrome.storage.local.set({ [STORAGE_KEYS.MUTED_HOSTS]: [] });
  return { ok: true, mutedHosts: [] };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!message || typeof message !== "object") return false;

  if (message.type === "HASH_FOUND") {
    if (!isHttpUrl(message.url) || !isValidChecksum(message.checksum)) return false;
    if (message.filename !== undefined && typeof message.filename !== "string") return false;
    storeHash(message.url, message.checksum, message.filename);
    return false;
  }

  const respondAsync = (promise, fallbackError) => {
    promise
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || fallbackError }));
    return true;
  };

  if (message.type === "DOWNLOAD_BATCH") {
    return respondAsync(handleDownloadBatch(message), "Batch failed");
  }
  if (message.type === "GRAB_MEDIA") {
    return respondAsync(handleGrabMedia(message), "Grab failed");
  }
  if (message.type === "MUTE_HOST") {
    let senderHost = typeof message.host === "string" ? message.host.trim() : "";
    if (!senderHost && sender.tab?.url && isHttpUrl(sender.tab.url)) {
      try {
        senderHost = new URL(sender.tab.url).hostname;
      } catch {
        senderHost = "";
      }
    }
    return respondAsync(handleMuteHost(senderHost, message.muted), "Mute failed");
  }
  if (message.type === "RESET_MUTED_HOSTS") {
    return respondAsync(handleResetMutedHosts(), "Reset failed");
  }
  if (message.type === "GET_CONNECTION_STATUS") {
    return respondAsync(getConnectionStatus(), "Status failed");
  }
  if (message.type === "OPEN_PDM") {
    return respondAsync(handleOpenPdm(), "Open failed");
  }
  return false;
});

if (chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    if (
      !downloadItem ||
      downloadItem.state !== "in_progress" ||
      !isSupportedDownloadUrl(downloadItem.url)
    ) {
      suggest();
      return;
    }

    let suggested = false;
    const safeSuggest = () => {
      if (suggested) return;
      suggested = true;
      try {
        suggest();
      } catch {
        // ignore
      }
    };

    (async () => {
      try {
        await ensureStateLoaded();
        if (!pdmEnabled) {
          safeSuggest();
          return;
        }
        const result = await interceptAndSendDownload(downloadItem);
        if (result.ok) {
          chrome.downloads.cancel(downloadItem.id, () => {
            if (chrome.runtime.lastError) {
              // ignore cancel failure
            }
            safeSuggest();
          });
        } else {
          notifyDownloadFailure(result);
          safeSuggest();
        }
      } catch (err) {
        console.error("Error handling download interception:", err);
        safeSuggest();
      }
    })();

    return true;
  });
} else if (chrome.downloads?.onCreated) {
  chrome.downloads.onCreated.addListener(async (downloadItem) => {
    if (
      !downloadItem ||
      (downloadItem.state && downloadItem.state !== "in_progress") ||
      !isSupportedDownloadUrl(downloadItem.url)
    ) {
      return;
    }

    try {
      await ensureStateLoaded();
      if (!pdmEnabled) return;
      const result = await interceptAndSendDownload(downloadItem);
      if (result.ok) {
        try {
          await chrome.downloads.cancel(downloadItem.id);
          await chrome.downloads.erase({ id: downloadItem.id });
        } catch (err) {
          console.warn("Could not cancel/erase Firefox download:", err);
        }
      } else {
        notifyDownloadFailure(result);
      }
    } catch (err) {
      console.error("Error handling Firefox download interception:", err);
    }
  });
}

if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === "install") {
      await chrome.storage.local.set({
        [STORAGE_KEYS.ENABLED]: true,
        [STORAGE_KEYS.FLOATING_CHIP_ENABLED]: true,
        [STORAGE_KEYS.MEDIA_OVERLAY_ENABLED]: true,
        [STORAGE_KEYS.MUTED_HOSTS]: [],
        [STORAGE_KEYS.LEGACY_FALLBACK_ENABLED]: true,
      });
    }

    chrome.contextMenus.removeAll(() => {
      if (chrome.runtime.lastError) {
        // ignore
      }
      chrome.contextMenus.create(
        {
          id: "pdm-download",
          title: "Download with Purrfect Download Manager",
          contexts: ["link", "image", "video", "audio"],
        },
        () => {
          if (chrome.runtime.lastError) {
            // ignore
          }
        }
      );
    });
  });
}

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== "pdm-download") return;
    const targetUrl = info.linkUrl || info.srcUrl || info.pageUrl;
    if (!targetUrl || !isSupportedDownloadUrl(targetUrl)) return;

    const result = await interceptAndSendDownload({
      url: targetUrl,
      referrer: tab?.url || "",
      filename: "",
      fileSize: 0,
    });
    if (!result.ok) notifyDownloadFailure(result);
  });
}
