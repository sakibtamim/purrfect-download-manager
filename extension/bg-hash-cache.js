// bg-hash-cache.js - URL/host validation, bounded LRU hash cache, and { url }-only cookie collection.
(function initPdmBgHashCache(global) {
  const MAX_SNIFFED_HASHES = 200;
  const HASH_TTL_MS = 10 * 60 * 1000;
  const MAX_BATCH_URLS = 100;
  const MAX_MUTED_HOSTS = 200;
  const SESSION_HASHES_KEY = "pdm_sniffed_hashes";
  const SESSION_PERSIST_DEBOUNCE_MS = 150;

  const VALID_ALGO_LENGTHS = {
    md5: 32,
    sha1: 40,
    sha224: 56,
    sha256: 64,
    sha384: 96,
    sha512: 128,
  };
  const HEX_DIGEST_REGEX = /^[a-fA-F0-9]+$/;

  const sniffedHashes = new Map();
  let persistTimer = null;
  let hydrationDone = false;
  let hydrationPromise = null;

  function getSessionStorage() {
    if (typeof chrome === "undefined") return null;
    const session = chrome.storage?.session;
    if (!session || typeof session.get !== "function" || typeof session.set !== "function") {
      return null;
    }
    return session;
  }

  function serializeSniffedHashes(now = Date.now()) {
    pruneExpiredHashes(now);
    const entries = [];
    for (const [key, entry] of sniffedHashes) {
      if (!entry || now > entry.expiresAt || !isValidChecksum(entry.checksum)) continue;
      entries.push([key, { checksum: entry.checksum, expiresAt: entry.expiresAt }]);
    }
    return entries.length > MAX_SNIFFED_HASHES
      ? entries.slice(entries.length - MAX_SNIFFED_HASHES)
      : entries;
  }

  function persistSniffedHashes() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const session = getSessionStorage();
    if (!session) return Promise.resolve();
    if (!hydrationDone && hydrationPromise) {
      return hydrationPromise.then(() => persistSniffedHashes());
    }
    try {
      const res = session.set({ [SESSION_HASHES_KEY]: serializeSniffedHashes() });
      if (res && typeof res.then === "function") {
        return res.catch(() => {});
      }
      return Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  }

  function schedulePersistHashes() {
    if (!getSessionStorage()) return;
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistSniffedHashes();
    }, SESSION_PERSIST_DEBOUNCE_MS);
  }

  function hydrateSniffedHashes() {
    if (hydrationPromise) return hydrationPromise;
    const session = getSessionStorage();
    if (!session) {
      hydrationDone = true;
      hydrationPromise = Promise.resolve();
      return hydrationPromise;
    }
    hydrationPromise = (async () => {
      try {
        const data = await session.get(SESSION_HASHES_KEY);
        if (typeof chrome !== "undefined" && chrome.runtime?.lastError) return;
        const raw = data?.[SESSION_HASHES_KEY];
        if (!Array.isArray(raw)) return;

        const now = Date.now();
        const hydrated = new Map();
        for (const item of raw) {
          if (!Array.isArray(item) || item.length !== 2) continue;
          const [key, entry] = item;
          if (typeof key !== "string" || !key || !entry || typeof entry !== "object") continue;
          if (typeof entry.expiresAt !== "number" || !Number.isFinite(entry.expiresAt) || now > entry.expiresAt) continue;
          if (!isValidChecksum(entry.checksum)) continue;
          const rawSource = typeof entry.checksum.source === "string" ? entry.checksum.source.trim().slice(0, 32) : "";
          const ts = entry.checksum.timestamp;
          hydrated.set(key, {
            checksum: {
              algorithm: entry.checksum.algorithm.toLowerCase(),
              digest: entry.checksum.digest.trim().toLowerCase(),
              source: rawSource || "dom",
              timestamp: typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? ts : now,
            },
            expiresAt: entry.expiresAt,
          });
        }

        // Merge live entries captured before hydration resolved so nothing new is overwritten.
        for (const [key, entry] of sniffedHashes) {
          if (!entry || typeof entry.expiresAt !== "number" || !Number.isFinite(entry.expiresAt) || now > entry.expiresAt) continue;
          hydrated.delete(key);
          hydrated.set(key, entry);
        }

        while (hydrated.size > MAX_SNIFFED_HASHES) {
          const oldestKey = hydrated.keys().next().value;
          if (oldestKey === undefined) break;
          hydrated.delete(oldestKey);
        }

        sniffedHashes.clear();
        for (const [key, entry] of hydrated) {
          sniffedHashes.set(key, entry);
        }
      } catch {
        // Degrade gracefully when session storage is unavailable or fails
      } finally {
        hydrationDone = true;
      }
    })();
    return hydrationPromise;
  }

  function normalizeHost(rawHost) {
    if (!rawHost || typeof rawHost !== "string") return "";
    return rawHost.trim().toLowerCase().replace(/\.+$/, "");
  }

  function sanitizeMutedHosts(rawList) {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const result = [];
    for (const entry of rawList) {
      const host = normalizeHost(entry);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      result.push(host);
    }
    return result.length > MAX_MUTED_HOSTS
      ? result.slice(result.length - MAX_MUTED_HOSTS)
      : result;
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
    return isHttpUrl(url);
  }

  function sanitizeFilename(rawName) {
    if (!rawName || typeof rawName !== "string") return "";
    const cleaned = (rawName.split(/[/\\]/).pop() || "")
      .replace(/[\u0000-\u001f\u007f"<>:|?*]+/g, "")
      .trim();
    return cleaned === "." || cleaned === ".." ? "" : cleaned;
  }

  function normalizeBatchUrls(rawUrls) {
    if (!Array.isArray(rawUrls)) return [];
    const seen = new Set();
    const normalized = [];

    for (const item of rawUrls) {
      if (normalized.length >= MAX_BATCH_URLS) break;
      const rawUrl = typeof item === "string" ? item : item?.url;
      if (!isHttpUrl(rawUrl)) continue;

      let cleanUrl;
      try {
        cleanUrl = new URL(rawUrl.trim()).href;
      } catch {
        continue;
      }
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);

      const entry = { url: cleanUrl };
      const rawFilename = typeof item === "object" && item !== null ? item.filename : "";
      const cleanName = sanitizeFilename(rawFilename);
      if (cleanName) entry.filename = cleanName;
      normalized.push(entry);
    }

    return normalized;
  }

  function parseUrlParts(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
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

  function pruneExpiredHashes(now = Date.now()) {
    for (const [key, entry] of sniffedHashes) {
      if (!entry || now > entry.expiresAt) sniffedHashes.delete(key);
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
    sniffedHashes.set(key, { checksum, expiresAt: now + HASH_TTL_MS });
    schedulePersistHashes();
  }

  function getHashEntry(key) {
    if (!key) return null;
    const entry = sniffedHashes.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      sniffedHashes.delete(key);
      schedulePersistHashes();
      return null;
    }
    sniffedHashes.delete(key);
    sniffedHashes.set(key, entry);
    return entry.checksum;
  }

  function isValidChecksum(checksum) {
    if (!checksum || typeof checksum !== "object") return false;
    const algorithm = typeof checksum.algorithm === "string" ? checksum.algorithm.toLowerCase() : "";
    const digest = typeof checksum.digest === "string" ? checksum.digest.trim() : "";
    const expectedLength = VALID_ALGO_LENGTHS[algorithm];
    if (!expectedLength || digest.length !== expectedLength) return false;
    return HEX_DIGEST_REGEX.test(digest);
  }

  function normalizeChecksum(checksum) {
    const rawSource = typeof checksum.source === "string" ? checksum.source.trim().slice(0, 32) : "";
    return {
      algorithm: checksum.algorithm.toLowerCase(),
      digest: checksum.digest.trim().toLowerCase(),
      source: rawSource || "dom",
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

    if (downloadParts) {
      const match = getHashEntry(downloadParts.urlKey);
      if (match) return match;
    }
    if (finalParts) {
      const match = getHashEntry(finalParts.urlKey);
      if (match) return match;
    }
    if (downloadParts) {
      const match = getHashEntry(downloadParts.pathKey);
      if (match) return match;
    }
    if (finalParts) {
      const match = getHashEntry(finalParts.pathKey);
      if (match) return match;
    }

    const cleanName = sanitizeFilename(filename);
    const downloadPathName = downloadParts ? sanitizeFilename(downloadParts.pathname) : "";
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

    if (referrerParts) {
      const exactRef = getHashEntry(referrerParts.urlKey);
      if (exactRef) return exactRef;
      const pathRef = getHashEntry(referrerParts.pathKey);
      if (pathRef) return pathRef;
    }

    return null;
  }

  async function collectCookiesForUrl(url) {
    if (!isHttpUrl(url)) return "";
    try {
      // Strictly query cookies by { url } only — never broad { domain } fallback
      const cookies = await chrome.cookies.getAll({ url });
      if (cookies && cookies.length > 0) {
        return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      }
    } catch (err) {
      console.warn("Failed to retrieve cookies for download:", err);
    }
    return "";
  }

  hydrateSniffedHashes();

  global.__pdmBg = Object.assign(global.__pdmBg || {}, {
    MAX_BATCH_URLS,
    MAX_MUTED_HOSTS,
    SESSION_HASHES_KEY,
    normalizeHost,
    sanitizeMutedHosts,
    isHttpUrl,
    isSupportedDownloadUrl,
    sanitizeFilename,
    normalizeBatchUrls,
    isValidChecksum,
    storeHash,
    lookupHash,
    hydrateSniffedHashes,
    persistSniffedHashes,
    collectCookiesForUrl,
  });
})(globalThis);
