const PDM_APP_ID = "purrfect-download-manager";
const PDM_PROTOCOL_VERSION = 1;
const PDM_PORT_START = 6801;
const PDM_PORT_END = 6810;
const PDM_HEALTH_TIMEOUT_MS = 250;
const PDM_REQUEST_TIMEOUT_MS = 2000;

const MAX_SNIFFED_HASHES = 200;
const HASH_TTL_MS = 10 * 60 * 1000;

const STORAGE_KEYS = {
  ENABLED: "pdm_enabled",
  PAIRING_TOKEN: "pairingToken",
  TOKEN_REJECTED: "pdm_token_rejected",
};

const VALID_ALGO_LENGTHS = {
  md5: 32,
  sha1: 40,
  sha224: 56,
  sha256: 64,
  sha384: 96,
  sha512: 128,
};

const HEX_DIGEST_REGEX = /^[a-fA-F0-9]+$/;

// Persisted state hydrated safely before any MV3 interception
let pdmEnabled = false;
let pairingToken = "";
let storageHydrated = false;
let storageReadyPromise = null;

function hydrateState() {
  if (!storageReadyPromise) {
    storageReadyPromise = (async () => {
      try {
        const data = await chrome.storage.local.get([
          STORAGE_KEYS.ENABLED,
          STORAGE_KEYS.PAIRING_TOKEN,
        ]);
        pdmEnabled = data[STORAGE_KEYS.ENABLED] !== false;
        pairingToken =
          typeof data[STORAGE_KEYS.PAIRING_TOKEN] === "string"
            ? data[STORAGE_KEYS.PAIRING_TOKEN].trim()
            : "";
        storageHydrated = true;
      } catch (err) {
        console.warn("Failed to hydrate PDM extension storage:", err);
        // Reset promise so a future download attempt can retry hydration
        storageReadyPromise = null;
      }
    })();
  }
  return storageReadyPromise;
}

async function ensureStateLoaded() {
  if (!storageHydrated) {
    await hydrateState();
  }
}

hydrateState();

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
});

// Bounded LRU cache for dynamically sniffed hashes scoped by URL / origin
const sniffedHashes = new Map();

function pruneExpiredHashes(now = Date.now()) {
  for (const [key, entry] of sniffedHashes) {
    if (!entry || now > entry.expiresAt) {
      sniffedHashes.delete(key);
    }
  }
}

function setHashEntry(key, checksum) {
  if (!key) return;
  const now = Date.now();
  if (sniffedHashes.has(key)) {
    sniffedHashes.delete(key);
  } else if (sniffedHashes.size >= MAX_SNIFFED_HASHES) {
    pruneExpiredHashes(now);
    while (sniffedHashes.size >= MAX_SNIFFED_HASHES) {
      const oldestKey = sniffedHashes.keys().next().value;
      if (oldestKey === undefined) break;
      sniffedHashes.delete(oldestKey);
    }
  }
  sniffedHashes.set(key, {
    checksum,
    expiresAt: now + HASH_TTL_MS,
  });
}

function getHashEntry(key) {
  if (!key) return null;
  const entry = sniffedHashes.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    sniffedHashes.delete(key);
    return null;
  }
  // Refresh LRU order
  sniffedHashes.delete(key);
  sniffedHashes.set(key, entry);
  return entry.checksum;
}

function isHttpUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSupportedDownloadUrl(url) {
  // Desktop bridge /download accepts http: and https: URLs only
  return isHttpUrl(url);
}

function sanitizeFilename(rawName) {
  if (!rawName || typeof rawName !== "string") return "";
  const cleaned = rawName.split(/[/\\]/).pop() || "";
  return cleaned.trim();
}

function parseUrlParts(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return {
      origin: parsed.origin,
      pathname: parsed.pathname,
      urlKey: `url:${parsed.origin}${parsed.pathname}${parsed.search}`,
      pathKey: `path:${parsed.origin}${parsed.pathname}`,
    };
  } catch {
    return null;
  }
}

function isValidChecksum(checksum) {
  if (!checksum || typeof checksum !== "object") return false;
  const algorithm =
    typeof checksum.algorithm === "string"
      ? checksum.algorithm.toLowerCase()
      : "";
  const digest = typeof checksum.digest === "string" ? checksum.digest.trim() : "";
  const expectedLength = VALID_ALGO_LENGTHS[algorithm];
  if (!expectedLength || digest.length !== expectedLength) return false;
  return HEX_DIGEST_REGEX.test(digest);
}

function normalizeChecksum(checksum) {
  return {
    algorithm: checksum.algorithm.toLowerCase(),
    digest: checksum.digest.trim().toLowerCase(),
    source:
      typeof checksum.source === "string" ? checksum.source.slice(0, 32) : "dom",
    timestamp: Date.now(),
  };
}

function storeHash(url, checksum, explicitFilename) {
  if (!isHttpUrl(url) || !isValidChecksum(checksum)) return;
  const parts = parseUrlParts(url);
  if (!parts) return;

  const entry = normalizeChecksum(checksum);
  const safeExplicitName = sanitizeFilename(explicitFilename);

  if (safeExplicitName) {
    // Checksum-file entries are scoped strictly to the file's origin + filename
    if (safeExplicitName.length > 3) {
      setHashEntry(`file:${parts.origin}::${safeExplicitName}`, entry);
    }
    return;
  }

  setHashEntry(parts.urlKey, entry);
  setHashEntry(parts.pathKey, entry);

  const segments = parts.pathname.split("/").filter(Boolean);
  if (segments.length > 0) {
    const filename = sanitizeFilename(segments[segments.length - 1]);
    if (filename.length > 3) {
      setHashEntry(`file:${parts.origin}::${filename}`, entry);
    }
  }
}

function lookupHash(downloadUrl, finalUrl, filename, referrer) {
  const downloadParts = parseUrlParts(downloadUrl);
  const finalParts = parseUrlParts(finalUrl);
  const referrerParts = parseUrlParts(referrer);

  // 1. Exact URL match
  if (downloadParts) {
    const match = getHashEntry(downloadParts.urlKey);
    if (match) return match;
  }
  if (finalParts) {
    const match = getHashEntry(finalParts.urlKey);
    if (match) return match;
  }

  // 2. Origin + path match (without query params)
  if (downloadParts) {
    const match = getHashEntry(downloadParts.pathKey);
    if (match) return match;
  }
  if (finalParts) {
    const match = getHashEntry(finalParts.pathKey);
    if (match) return match;
  }

  // 3. Same-origin filename match ONLY when origin matches the download URL / final URL
  const cleanName = sanitizeFilename(filename);
  const downloadPathName = downloadParts
    ? sanitizeFilename(downloadParts.pathname)
    : "";
  const finalPathName = finalParts ? sanitizeFilename(finalParts.pathname) : "";

  if (downloadParts) {
    const targetName = cleanName || downloadPathName;
    if (targetName) {
      const match = getHashEntry(`file:${downloadParts.origin}::${targetName}`);
      if (match) return match;
    }
  }
  if (finalParts && (!downloadParts || finalParts.origin !== downloadParts.origin)) {
    const targetName = cleanName || finalPathName;
    if (targetName) {
      const match = getHashEntry(`file:${finalParts.origin}::${targetName}`);
      if (match) return match;
    }
  }

  // 4. Exact URL / path match on referrer (handles single-file auto-download pages)
  if (referrerParts) {
    const exactRef = getHashEntry(referrerParts.urlKey);
    if (exactRef) return exactRef;
    const pathRef = getHashEntry(referrerParts.pathKey);
    if (pathRef) return pathRef;
  }

  return null;
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!sender || sender.id !== chrome.runtime.id) return;
  if (!message || typeof message !== "object") return;
  if (message.type !== "HASH_FOUND") return;
  if (!isHttpUrl(message.url) || !isValidChecksum(message.checksum)) return;
  if (message.filename !== undefined && typeof message.filename !== "string") {
    return;
  }

  storeHash(message.url, message.checksum, message.filename);
});

function isValidPdmHealth(data) {
  return Boolean(
    data &&
      typeof data === "object" &&
      data.app === PDM_APP_ID &&
      data.protocol === PDM_PROTOCOL_VERSION
  );
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function findActivePdmPort(token = pairingToken) {
  for (let port = PDM_PORT_START; port <= PDM_PORT_END; port++) {
    try {
      const response = await fetchWithTimeout(
        `http://127.0.0.1:${port}/health`,
        { method: "GET" },
        PDM_HEALTH_TIMEOUT_MS
      );
      if (!response.ok) continue;
      const data = await response.json();
      if (!isValidPdmHealth(data)) continue;

      let paired = Boolean(data.paired);
      if (token && !paired) {
        const authResponse = await fetchWithTimeout(
          `http://127.0.0.1:${port}/health`,
          {
            method: "GET",
            headers: { "X-PDM-Token": token },
          },
          PDM_HEALTH_TIMEOUT_MS
        );
        if (authResponse.ok) {
          const authData = await authResponse.json();
          if (isValidPdmHealth(authData)) {
            paired = Boolean(authData.paired);
          }
        }
      }

      return { port, paired };
    } catch {
      // Ignore unreachable or non-JSON ports and continue scanning
    }
  }
  return null;
}

async function collectCookiesForUrl(url) {
  if (!isHttpUrl(url)) return "";
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (cookies && cookies.length > 0) {
      return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
  } catch (err) {
    console.warn("Failed to retrieve cookies for download:", err);
  }
  return "";
}

function buildDownloadPayload({ url, referrer, cookies, filename, fileSize, checksum }) {
  return {
    url,
    referrer: referrer || "",
    cookies: cookies || "",
    userAgent: navigator.userAgent,
    filename: filename || "",
    fileSize: fileSize || 0,
    checksum: checksum || undefined,
  };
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
    console.error(`PDM rejected pairing token (HTTP ${result.status}).`);
    notifyUser("Pairing token rejected — update it from PDM Settings.");
    return;
  }
  if (result.reason === "unpaired") {
    console.warn("PDM extension is unpaired; refusing to send download data.");
    notifyUser(
      "PDM extension is unpaired — paste your pairing token from PDM Settings into the popup."
    );
    return;
  }
  if (result.status === 400) {
    console.error("PDM rejected download request (HTTP 400).");
    notifyUser(
      "PDM rejected this download URL (unsupported or invalid request)."
    );
    return;
  }
  console.error(
    `Failed to connect to verified PDM API on ports ${PDM_PORT_START}-${PDM_PORT_END}.`
  );
  notifyUser("Failed to send download to PDM. Make sure the app is running!");
}

async function interceptAndSendDownload(downloadItem) {
  if (!downloadItem || !isSupportedDownloadUrl(downloadItem.url)) {
    return { ok: false, reason: "unsupported" };
  }

  // Verify PDM reachability and pairing BEFORE collecting cookies or canceling
  await ensureStateLoaded();
  const active = await findActivePdmPort();
  if (!active) {
    return { ok: false, reason: "offline" };
  }
  if (!pairingToken) {
    return { ok: false, reason: "unpaired", port: active.port };
  }

  const cookieString = await collectCookiesForUrl(downloadItem.url);
  const cleanFilename = sanitizeFilename(downloadItem.filename);
  const matchedHash = lookupHash(
    downloadItem.url,
    downloadItem.finalUrl,
    cleanFilename,
    downloadItem.referrer
  );

  const payload = buildDownloadPayload({
    url: downloadItem.url,
    referrer: downloadItem.referrer,
    cookies: cookieString,
    filename: cleanFilename,
    fileSize: downloadItem.fileSize || 0,
    checksum: matchedHash,
  });

  // Post directly to the verified active port to avoid redundant scanning
  try {
    const response = await fetchWithTimeout(
      `http://127.0.0.1:${active.port}/download`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-PDM-Client": "purrfect-extension",
          "X-PDM-Token": pairingToken,
        },
        body: JSON.stringify(payload),
      },
      PDM_REQUEST_TIMEOUT_MS
    );

    if (response.ok) {
      chrome.storage.local.set({ [STORAGE_KEYS.TOKEN_REJECTED]: false });
      return { ok: true, port: active.port };
    }

    if (response.status === 401 || response.status === 403) {
      chrome.storage.local.set({ [STORAGE_KEYS.TOKEN_REJECTED]: true });
      return {
        ok: false,
        reason: "unauthorized",
        status: response.status,
        port: active.port,
      };
    }

    return {
      ok: false,
      reason: "error",
      status: response.status,
      port: active.port,
    };
  } catch (err) {
    console.error("Error handling download interception:", err);
    return { ok: false, reason: "offline", port: active.port };
  }
}

if (chrome.downloads?.onDeterminingFilename) {
  // Chromium engine (Chrome, Brave, Edge, Opera)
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
  // Gecko engine (Mozilla Firefox)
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

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: true });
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

  if (!result.ok) {
    notifyDownloadFailure(result);
  }
});
