// background.js - MV3 service worker / event page wiring for Purrfect Download Manager.
if (typeof importScripts === "function") {
  importScripts("bg-hash-cache.js", "bg-transport.js", "bg-media-sniffer.js");
}

const {
  STORAGE_KEYS,
  MAX_MUTED_HOSTS,
  normalizeHost,
  sanitizeMutedHosts,
  isHttpUrl,
  isSupportedDownloadUrl,
  getUrlOrigin,
  isHttpsDowngrade,
  sanitizeReferrer,
  sanitizeFilename,
  normalizeBatchUrls,
  isValidChecksum,
  storeHash,
  lookupHash,
  collectCookiesForUrl,
  probeNativeHealth,
  sendNativeDownload,
  sendNativeBatch,
  sendNativeGrabMedia,
  sendNativeShow,
  getUserAgent,
  buildDownloadPayload,
  deriveTitleFilename,
  mergeCookiesForUrls,
  getTabStreams,
  hydrateTabBuckets,
  hydrateSniffedHashes,
  injectContentScriptsIntoOpenTabs,
  startMediaSniffer,
} = globalThis.__pdmBg;

startMediaSniffer();

let pdmEnabled = false;
let mutedHosts = [];
let storageHydrated = false;
let storageReadyPromise = null;

function hydrateState() {
  if (!storageReadyPromise) {
    storageReadyPromise = (async () => {
      try {
        const data = await chrome.storage.local.get([
          STORAGE_KEYS.ENABLED,
          STORAGE_KEYS.MUTED_HOSTS,
        ]);
        pdmEnabled = data[STORAGE_KEYS.ENABLED] !== false;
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
  await (typeof hydrateSniffedHashes === "function" ? hydrateSniffedHashes() : Promise.resolve());
}

hydrateState();

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== "local") return;
    if (changes[STORAGE_KEYS.ENABLED]) {
      pdmEnabled = changes[STORAGE_KEYS.ENABLED].newValue !== false;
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
  if (result.status === 400) {
    console.error("PDM rejected download request (HTTP 400).");
    notifyUser("PDM rejected this download URL (unsupported or invalid request).");
    return;
  }
  console.error("Failed to connect to PDM via Native Messaging:", result.error || result.reason || "offline");
  notifyUser(
    "PDM desktop app is unreachable. Make sure Purrfect Download Manager is installed and running."
  );
}

async function getConnectionStatus() {
  await ensureStateLoaded();
  const health = await probeNativeHealth();
  if (health.available) {
    return {
      ok: true,
      connected: health.running,
      running: health.running,
      transport: "native",
      protocol: health.protocol,
      nativeHostAvailable: true,
      ...(health.running ? {} : { reason: "offline" }),
    };
  }

  return {
    ok: true,
    connected: false,
    running: false,
    transport: "none",
    nativeHostAvailable: false,
    reason: "offline",
  };
}

function isHostMuted(rawUrl) {
  if (!isHttpUrl(rawUrl)) return false;
  try {
    const host = normalizeHost(new URL(rawUrl.trim()).hostname);
    return Boolean(host && mutedHosts.includes(host));
  } catch {
    return false;
  }
}

function getEffectiveDownloadUrl(downloadItem) {
  if (!downloadItem || typeof downloadItem !== "object") return "";
  const hasFinal =
    typeof downloadItem.finalUrl === "string" && downloadItem.finalUrl.trim().length > 0;
  if (hasFinal) {
    if (!isSupportedDownloadUrl(downloadItem.finalUrl)) return "";
    if (!isSupportedDownloadUrl(downloadItem.url)) return "";
    return downloadItem.finalUrl;
  }
  return isSupportedDownloadUrl(downloadItem.url) ? downloadItem.url : "";
}

function isSafeDownloadItem(downloadItem) {
  if (!downloadItem || typeof downloadItem !== "object") return false;
  if (downloadItem.incognito === true) return false;
  if (
    downloadItem.danger !== undefined &&
    downloadItem.danger !== null &&
    downloadItem.danger !== "" &&
    downloadItem.danger !== "safe"
  ) {
    return false;
  }
  const effectiveUrl = getEffectiveDownloadUrl(downloadItem);
  if (!effectiveUrl) return false;
  if (isHostMuted(effectiveUrl) || isHostMuted(downloadItem.url)) return false;
  return true;
}

async function buildEnrichedDownloadPayload(downloadItem) {
  await (typeof hydrateSniffedHashes === "function" ? hydrateSniffedHashes() : Promise.resolve());
  const effectiveUrl = getEffectiveDownloadUrl(downloadItem) || downloadItem.url;
  const cookieString = await collectCookiesForUrl(effectiveUrl, {
    originalUrl: downloadItem.url,
    storeId: downloadItem.cookieStoreId,
    partitionKey: downloadItem.partitionKey,
    incognito: downloadItem.incognito === true,
    initiatorUrl: downloadItem.referrer,
    finalUrl: downloadItem.finalUrl,
  });
  const safeReferrer = sanitizeReferrer(downloadItem.referrer, effectiveUrl);
  const cleanFilename = sanitizeFilename(downloadItem.filename);
  const matchedHash = lookupHash(
    downloadItem.url,
    downloadItem.finalUrl,
    cleanFilename,
    safeReferrer
  );
  return buildDownloadPayload({
    url: effectiveUrl,
    referrer: safeReferrer,
    cookies: cookieString,
    filename: cleanFilename,
    fileSize: downloadItem.fileSize || 0,
    checksum: matchedHash,
  });
}

async function interceptAndSendDownload(downloadItem) {
  await ensureStateLoaded();
  if (!isSafeDownloadItem(downloadItem)) {
    return { ok: false, reason: "skipped_unsafe" };
  }

  const health = await probeNativeHealth();
  if (!health.available || !health.running) {
    return {
      ok: false,
      reason: "offline",
      transport: health.available ? "native" : "none",
      error: health.error,
    };
  }

  const payload = await buildEnrichedDownloadPayload(downloadItem);
  return sendNativeDownload(payload);
}

function resolveTrustedPageContext(message, sender) {
  if (!sender?.tab) {
    const pageUrl = isHttpUrl(message.pageUrl) ? message.pageUrl : "";
    const referrer = isHttpUrl(message.referrer) ? message.referrer : pageUrl;
    return { pageUrl, referrer };
  }
  const tabUrl = isHttpUrl(sender.tab.url) ? sender.tab.url : "";
  const frameUrl = isHttpUrl(sender.url) ? sender.url : "";
  const baseUrl = frameUrl || tabUrl;
  const tabOrigin = getUrlOrigin(tabUrl);
  const frameOrigin = getUrlOrigin(frameUrl);
  const candidatePage = isHttpUrl(message.pageUrl) ? message.pageUrl : "";
  const candidateOrigin = getUrlOrigin(candidatePage);
  const sameOrigin = Boolean(
    candidateOrigin && (candidateOrigin === tabOrigin || candidateOrigin === frameOrigin)
  );
  const pageUrl = sameOrigin ? candidatePage : baseUrl;
  return { pageUrl, referrer: baseUrl || pageUrl };
}

function getTabById(tabId) {
  return new Promise((resolve) => {
    const tabsApi = typeof chrome !== "undefined" ? chrome.tabs : null;
    if (!tabsApi || typeof tabsApi.get !== "function" || typeof tabId !== "number" || tabId < 0) {
      resolve(null);
      return;
    }
    try {
      const maybePromise = tabsApi.get(tabId, (tab) => {
        if (chrome.runtime?.lastError) {
          resolve(null);
          return;
        }
        resolve(tab || null);
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (tab) => resolve(tab || null),
          () => resolve(null)
        );
      }
    } catch {
      resolve(null);
    }
  });
}

async function handleDownloadBatch(message, sender) {
  await ensureStateLoaded();
  const urls = normalizeBatchUrls(message.urls);
  if (urls.length === 0) {
    return { ok: false, reason: "invalid_urls", error: "No valid HTTP/HTTPS URLs to send." };
  }

  const { pageUrl, referrer } = resolveTrustedPageContext(message, sender);
  const pageOrigin = getUrlOrigin(pageUrl);
  let storeId = sender?.tab?.cookieStoreId;
  let partitionKey = sender?.partitionKey || sender?.tab?.partitionKey;
  let incognito = Boolean(sender?.tab?.incognito);
  let failClosedNoCookies = false;
  if (!sender?.tab && typeof message.tabId === "number") {
    const tabInfo = await getTabById(message.tabId);
    if (!tabInfo) {
      failClosedNoCookies = true;
    } else {
      incognito = Boolean(tabInfo.incognito);
      storeId = tabInfo.cookieStoreId;
      partitionKey = tabInfo.partitionKey || partitionKey;
    }
  }
  const urlCookies = new Map();
  const urlsWithCookies = [];
  let allMatchPageOrigin = Boolean(pageOrigin);
  let hasDowngrade = false;
  for (const item of urls) {
    const itemOrigin = getUrlOrigin(item.url);
    if (!pageOrigin || itemOrigin !== pageOrigin) allMatchPageOrigin = false;
    if (isHttpsDowngrade(referrer, item.url)) hasDowngrade = true;
    let itemCookies = "";
    if (!failClosedNoCookies && (!incognito || storeId)) {
      if (!urlCookies.has(item.url)) {
        urlCookies.set(
          item.url,
          await collectCookiesForUrl(item.url, {
            storeId,
            partitionKey,
            incognito,
            initiatorUrl: pageUrl,
          })
        );
      }
      itemCookies = urlCookies.get(item.url) || "";
    }
    urlsWithCookies.push(itemCookies ? { ...item, cookies: itemCookies } : item);
  }
  const allSameCookies =
    urlsWithCookies.length > 0 &&
    urlsWithCookies.every((entry) => (entry.cookies || "") === (urlsWithCookies[0].cookies || ""));
  const cookies = allMatchPageOrigin && allSameCookies ? (urlsWithCookies[0].cookies || "") : "";
  const refOrigin = getUrlOrigin(referrer);
  const safeReferrer = hasDowngrade
    ? ""
    : allMatchPageOrigin
      ? referrer
      : (refOrigin ? `${refOrigin}/` : "");
  const body = { urls: urlsWithCookies, referrer: safeReferrer, cookies, userAgent: getUserAgent(), pageUrl };

  return sendNativeBatch(body, urlsWithCookies.length);
}

async function handleGrabMedia(message, sender) {
  await ensureStateLoaded();
  const { pageUrl, referrer } = resolveTrustedPageContext(message, sender);
  const targetUrl = isHttpUrl(message.url) ? message.url : pageUrl;
  if (!targetUrl) {
    return { ok: false, reason: "invalid_url", error: "No valid media URL found." };
  }

  const rawFilename = sanitizeFilename(message.filename);
  const isManifest = /\.(?:m3u8|mpd)(?:$|[?#])/i.test(targetUrl);
  const filename = deriveTitleFilename(message.title, rawFilename, targetUrl, isManifest);
  const storeId = sender?.tab?.cookieStoreId;
  const partitionKey = sender?.partitionKey || sender?.tab?.partitionKey;
  const incognito = Boolean(sender?.tab?.incognito);
  const cookies = await mergeCookiesForUrls(targetUrl, pageUrl, (u) =>
    collectCookiesForUrl(u, { storeId, partitionKey, incognito, initiatorUrl: pageUrl })
  );
  const safeReferrer = sanitizeReferrer(referrer, targetUrl);
  const body = {
    url: targetUrl,
    pageUrl: pageUrl || targetUrl,
    referrer: safeReferrer,
    cookies,
    userAgent: getUserAgent(),
  };
  if (filename) body.filename = filename;

  return sendNativeGrabMedia(body);
}

async function handleOpenPdm() {
  await ensureStateLoaded();
  return sendNativeShow();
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
    if (sender.origin === "null") return false;
    if (typeof sender.frameId === "number" && sender.frameId !== 0) return false;
    const hasSenderUrl = typeof sender.url === "string" && sender.url.trim().length > 0;
    const senderUrl = hasSenderUrl
      ? sender.url
      : (sender.tab?.url && isHttpUrl(sender.tab.url) ? sender.tab.url : "");
    const senderOrigin = getUrlOrigin(senderUrl);
    const messageOrigin = getUrlOrigin(message.url);
    if (!senderOrigin || !messageOrigin || messageOrigin !== senderOrigin) return false;
    storeHash(message.url, message.checksum, message.filename);
    return false;
  }

  const respondAsync = (promise, fallbackError) => {
    promise.then(
      (res) => {
        try {
          sendResponse(res);
        } catch {
          // Receiver disconnected before response could be delivered.
        }
      },
      (err) => {
        try {
          sendResponse({ ok: false, error: err?.message || fallbackError });
        } catch {
          // Receiver disconnected before error response could be delivered.
        }
      }
    );
    return true;
  };

  if (message.type === "GET_TAB_MEDIA_STREAMS") {
    const tabId = sender.tab
      ? sender.tab.id
      : (typeof message.tabId === "number" ? message.tabId : undefined);
    const frameFilter = sender.tab
      ? {
          frameId: typeof sender.frameId === "number" ? sender.frameId : 0,
          frameOrigin: getUrlOrigin(sender.url || sender.tab.url || ""),
        }
      : undefined;
    return respondAsync(
      (typeof hydrateTabBuckets === "function" ? hydrateTabBuckets() : Promise.resolve()).then(
        () => ({
          ok: true,
          streams: typeof tabId === "number" && tabId >= 0 ? getTabStreams(tabId, frameFilter) : [],
        })
      ),
      "Streams failed"
    );
  }
  if (message.type === "DOWNLOAD_BATCH") {
    return respondAsync(handleDownloadBatch(message, sender), "Batch failed");
  }
  if (message.type === "GRAB_MEDIA") {
    return respondAsync(handleGrabMedia(message, sender), "Grab failed");
  }
  if (message.type === "MUTE_HOST") {
    let senderHost = "";
    if (sender.tab) {
      const sourceUrl =
        sender.url && isHttpUrl(sender.url)
          ? sender.url
          : sender.tab.url && isHttpUrl(sender.tab.url)
            ? sender.tab.url
            : "";
      if (sourceUrl) {
        try {
          senderHost = normalizeHost(new URL(sourceUrl).hostname);
        } catch {
          senderHost = "";
        }
      }
    } else {
      senderHost = normalizeHost(typeof message.host === "string" ? message.host : "");
    }
    return respondAsync(handleMuteHost(senderHost, message.muted), "Mute failed");
  }
  if (message.type === "RESET_MUTED_HOSTS") {
    if (sender.tab) {
      sendResponse({ ok: false, error: "Forbidden from content script" });
      return false;
    }
    return respondAsync(handleResetMutedHosts(), "Reset failed");
  }
  if (message.type === "GET_CONNECTION_STATUS") {
    if (sender.tab) {
      sendResponse({ ok: false, error: "Forbidden from content script" });
      return false;
    }
    return respondAsync(getConnectionStatus(), "Status failed");
  }
  if (message.type === "OPEN_PDM") {
    if (sender.tab) {
      sendResponse({ ok: false, error: "Forbidden from content script" });
      return false;
    }
    return respondAsync(handleOpenPdm(), "Open failed");
  }
  return false;
});

if (chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    if (
      !downloadItem ||
      downloadItem.state !== "in_progress" ||
      downloadItem.incognito === true ||
      (downloadItem.danger !== undefined &&
        downloadItem.danger !== null &&
        downloadItem.danger !== "" &&
        downloadItem.danger !== "safe") ||
      !getEffectiveDownloadUrl(downloadItem)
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
        if (!pdmEnabled || !isSafeDownloadItem(downloadItem)) {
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
          if (result.reason !== "skipped_unsafe") notifyDownloadFailure(result);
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
      downloadItem.incognito === true ||
      (downloadItem.danger !== undefined &&
        downloadItem.danger !== null &&
        downloadItem.danger !== "" &&
        downloadItem.danger !== "safe") ||
      !getEffectiveDownloadUrl(downloadItem)
    ) {
      return;
    }

    try {
      await ensureStateLoaded();
      if (!pdmEnabled || !isSafeDownloadItem(downloadItem)) return;
      const result = await interceptAndSendDownload(downloadItem);
      if (result.ok) {
        try {
          await chrome.downloads.cancel(downloadItem.id);
          await chrome.downloads.erase({ id: downloadItem.id });
        } catch (err) {
          console.warn("Could not cancel/erase Firefox download:", err);
        }
      } else if (result.reason !== "skipped_unsafe") {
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

    injectContentScriptsIntoOpenTabs();
  });
}

if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    startMediaSniffer();
    injectContentScriptsIntoOpenTabs();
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
      incognito: Boolean(tab?.incognito),
      cookieStoreId: tab?.cookieStoreId,
      partitionKey: tab?.partitionKey,
    });
    if (!result.ok && result.reason !== "skipped_unsafe") notifyDownloadFailure(result);
  });
}
