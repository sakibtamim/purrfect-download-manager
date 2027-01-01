// bg-hash-cache.js - URL/host validation, bounded LRU hash cache, and { url }-only cookie collection.
(function initPdmBgHashCache(global) {
  const MAX_SNIFFED_HASHES = 200;
  const MAX_HASHES_PER_ORIGIN = 25;
  const MAX_FILENAME_LENGTH = 200;
  const HASH_TTL_MS = 10 * 60 * 1000;
  const MAX_BATCH_URLS = 100;
  const MAX_MUTED_HOSTS = 200;
  const SESSION_HASHES_KEY = "pdm_sniffed_hashes";
  const SESSION_PERSIST_DEBOUNCE_MS = 150;

  const WINDOWS_RESERVED_NAME_REGEX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*\..*)?$/i;
  const ALLOWED_RISK_REASONS = new Set([
    "executable",
    "script",
    "shortcut",
    "disk-image-or-macro",
    "double-extension",
  ]);
  const RISKY_EXECUTABLE_EXTS = new Set([
    "exe", "msi", "msix", "msp", "com", "scr", "pif", "apk", "dmg", "pkg", "deb", "rpm",
    "appimage", "run", "bin",
  ]);
  const RISKY_SCRIPT_EXTS = new Set([
    "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta",
    "sh", "bash", "zsh", "csh", "py", "rb", "pl",
  ]);
  const RISKY_SHORTCUT_EXTS = new Set([
    "lnk", "url", "desktop", "webloc", "applescript", "scpt", "reg", "inf",
  ]);
  const RISKY_DISK_OR_DOC_EXTS = new Set([
    "iso", "img", "vhd", "vhdx", "vmdk", "docm", "xlsm", "pptm", "chm", "jar",
  ]);
  const DECOY_EXTS = new Set([
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "rtf", "jpg", "jpeg",
    "png", "gif", "webp", "svg", "mp3", "mp4", "avi", "mkv", "zip", "rar", "7z",
  ]);
  const TWO_PART_PUBLIC_SUFFIXES = new Set([
    "co.uk", "org.uk", "gov.uk", "ac.uk", "me.uk", "net.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp",
    "co.nz", "net.nz", "org.nz",
    "com.br", "net.br", "org.br",
    "co.in", "net.in", "org.in",
    "com.cn", "net.cn", "org.cn",
    "co.kr", "or.kr", "ne.kr",
    "com.mx", "com.za", "co.za", "com.tw", "com.sg", "com.hk", "co.il", "com.tr",
  ]);
  const FORMAT_AND_BIDI_REGEX = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\p{Cf}]+/gu;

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

  function getUrlOrigin(rawUrl) {
    if (!isHttpUrl(rawUrl)) return "";
    try {
      return new URL(rawUrl.trim()).origin;
    } catch {
      return "";
    }
  }

  function getRegistrableSite(hostname) {
    const host = normalizeHost(hostname);
    if (!host) return "";
    // IPv4, IPv6 bracketed, or single-label host (e.g. localhost)
    if (host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || !host.includes(".")) {
      return host;
    }
    const labels = host.split(".").filter(Boolean);
    if (labels.length <= 2) return labels.join(".");
    const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
    if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
      return labels.slice(-3).join(".");
    }
    return lastTwo;
  }

  function isSameSite(urlA, urlB) {
    if (!isHttpUrl(urlA) || !isHttpUrl(urlB)) return false;
    try {
      const a = new URL(urlA.trim());
      const b = new URL(urlB.trim());
      return a.protocol === b.protocol && getRegistrableSite(a.hostname) === getRegistrableSite(b.hostname);
    } catch {
      return false;
    }
  }

  function isHttpsDowngrade(fromUrl, toUrl) {
    if (!isHttpUrl(fromUrl) || !isHttpUrl(toUrl)) return false;
    try {
      return new URL(fromUrl.trim()).protocol === "https:" && new URL(toUrl.trim()).protocol === "http:";
    } catch {
      return false;
    }
  }

  function sanitizeReferrer(referrerUrl, targetUrl) {
    if (!isHttpUrl(referrerUrl) || !isHttpUrl(targetUrl)) return "";
    try {
      const refParsed = new URL(referrerUrl.trim());
      const targetParsed = new URL(targetUrl.trim());
      if (refParsed.origin === targetParsed.origin) return refParsed.href;
      // strict-origin-when-cross-origin: omit entirely on HTTPS -> HTTP downgrade
      if (refParsed.protocol === "https:" && targetParsed.protocol === "http:") return "";
      return `${refParsed.origin}/`;
    } catch {
      return "";
    }
  }

  function sanitizeFilename(rawName) {
    if (!rawName || typeof rawName !== "string") return "";
    const base = rawName.split(/[/\\]/).pop() || "";
    let cleaned = base
      .replace(FORMAT_AND_BIDI_REGEX, "")
      .replace(/["<>:|?*]+/g, "")
      .trim()
      .replace(/[.\s]+$/, "");
    if (!cleaned || cleaned === "." || cleaned === "..") return "";
    if (cleaned.length > MAX_FILENAME_LENGTH) {
      const dotIdx = cleaned.lastIndexOf(".");
      if (dotIdx > 0 && cleaned.length - dotIdx <= 16) {
        const ext = cleaned.slice(dotIdx);
        const stemMax = Math.max(1, MAX_FILENAME_LENGTH - ext.length);
        cleaned = `${cleaned.slice(0, stemMax).replace(/[.\s]+$/, "")}${ext}`;
      } else {
        cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH).replace(/[.\s]+$/, "");
      }
    }
    if (!cleaned || cleaned === "." || cleaned === "..") return "";
    if (WINDOWS_RESERVED_NAME_REGEX.test(cleaned)) {
      cleaned = `_${cleaned}`;
      if (cleaned.length > MAX_FILENAME_LENGTH) {
        cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH).replace(/[.\s]+$/, "");
      }
    }
    return cleaned;
  }

  function extractExtReasons(rawCandidate, targetSet) {
    if (!rawCandidate || typeof rawCandidate !== "string") return;
    const base = (rawCandidate.split(/[/\\]/).pop() || "")
      .split(/[?#]/)[0]
      .replace(FORMAT_AND_BIDI_REGEX, "")
      .trim()
      .replace(/[.\s]+$/, "")
      .toLowerCase();
    const parts = base.split(".").filter(Boolean);
    if (parts.length < 2) return;
    const lastExt = parts[parts.length - 1];
    const prevExt = parts.length >= 3 ? parts[parts.length - 2] : "";
    let matched = false;
    if (RISKY_EXECUTABLE_EXTS.has(lastExt)) {
      targetSet.add("executable");
      matched = true;
    } else if (RISKY_SCRIPT_EXTS.has(lastExt)) {
      targetSet.add("script");
      matched = true;
    } else if (RISKY_SHORTCUT_EXTS.has(lastExt)) {
      targetSet.add("shortcut");
      matched = true;
    } else if (RISKY_DISK_OR_DOC_EXTS.has(lastExt)) {
      targetSet.add("disk-image-or-macro");
      matched = true;
    }
    if (matched && prevExt && DECOY_EXTS.has(prevExt)) {
      targetSet.add("double-extension");
    }
  }

  function classifyRiskReasons(rawUrl, filenameHint) {
    const reasons = new Set();
    if (filenameHint) extractExtReasons(filenameHint, reasons);
    if (rawUrl) {
      try {
        const seg = new URL(rawUrl).pathname.split("/").pop() || "";
        let decoded = seg;
        try { decoded = decodeURIComponent(seg); } catch { /* keep raw */ }
        extractExtReasons(decoded, reasons);
      } catch {
        extractExtReasons(rawUrl, reasons);
      }
    }
    return Array.from(reasons);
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

      const reasonSet = new Set(classifyRiskReasons(cleanUrl, cleanName));
      if (typeof item === "object" && item !== null && Array.isArray(item.riskReasons)) {
        for (const r of item.riskReasons) {
          if (typeof r === "string" && ALLOWED_RISK_REASONS.has(r)) reasonSet.add(r);
        }
      }
      if (reasonSet.size > 0) {
        entry.risky = true;
        entry.riskReasons = Array.from(reasonSet);
      }
      normalized.push(entry);
    }

    return normalized;
  }

  function getParentPath(pathname) {
    if (!pathname || typeof pathname !== "string") return "/";
    const idx = pathname.lastIndexOf("/");
    return idx >= 0 ? pathname.slice(0, idx + 1) : "/";
  }

  function parseUrlParts(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return {
        origin: parsed.origin,
        pathname: parsed.pathname,
        parentPath: getParentPath(parsed.pathname),
        urlKey: `url:${parsed.origin}${parsed.pathname}${parsed.search}`,
        pathKey: `path:${parsed.origin}${parsed.pathname}`,
      };
    } catch {
      return null;
    }
  }

  function extractOriginFromCacheKey(key) {
    if (typeof key !== "string") return "";
    if (key.startsWith("file:")) {
      const rest = key.slice(5);
      const sep = rest.indexOf("::");
      return sep > 0 ? rest.slice(0, sep) : "";
    }
    const colonIdx = key.indexOf(":");
    if (colonIdx < 0) return "";
    try {
      return new URL(key.slice(colonIdx + 1)).origin;
    } catch {
      return "";
    }
  }

  function pruneExpiredHashes(now = Date.now()) {
    for (const [key, entry] of sniffedHashes) {
      if (!entry || now > entry.expiresAt) sniffedHashes.delete(key);
    }
  }

  function setHashEntry(key, checksum, originHint) {
    if (!key) return;
    const now = Date.now();
    const origin = originHint || extractOriginFromCacheKey(key);
    if (sniffedHashes.has(key)) {
      sniffedHashes.delete(key);
    } else {
      pruneExpiredHashes(now);
      if (origin) {
        const sameOriginKeys = [];
        for (const existingKey of sniffedHashes.keys()) {
          if (extractOriginFromCacheKey(existingKey) === origin) {
            sameOriginKeys.push(existingKey);
          }
        }
        while (sameOriginKeys.length >= MAX_HASHES_PER_ORIGIN) {
          const oldestSameOrigin = sameOriginKeys.shift();
          if (oldestSameOrigin !== undefined) sniffedHashes.delete(oldestSameOrigin);
        }
      }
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
        setHashEntry(`file:${parts.origin}::${parts.parentPath}::${safeExplicitName}`, entry, parts.origin);
      }
      return;
    }

    setHashEntry(parts.urlKey, entry, parts.origin);
    setHashEntry(parts.pathKey, entry, parts.origin);

    const segments = parts.pathname.split("/").filter(Boolean);
    if (segments.length > 0) {
      const filename = sanitizeFilename(segments[segments.length - 1]);
      if (filename.length > 3) {
        setHashEntry(`file:${parts.origin}::${parts.parentPath}::${filename}`, entry, parts.origin);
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
    const downloadPathName = downloadParts
      ? sanitizeFilename(downloadParts.pathname.split("/").pop() || "")
      : "";
    const finalPathName = finalParts
      ? sanitizeFilename(finalParts.pathname.split("/").pop() || "")
      : "";

    if (downloadParts) {
      const targetName = cleanName || downloadPathName;
      if (targetName) {
        const match = getHashEntry(`file:${downloadParts.origin}::${downloadParts.parentPath}::${targetName}`);
        if (match) return match;
      }
    }
    if (
      finalParts &&
      (!downloadParts ||
        finalParts.origin !== downloadParts.origin ||
        finalParts.parentPath !== downloadParts.parentPath)
    ) {
      const targetName = cleanName || finalPathName;
      if (targetName) {
        const match = getHashEntry(`file:${finalParts.origin}::${finalParts.parentPath}::${targetName}`);
        if (match) return match;
      }
    }

    // Restrict referrer fallback strictly to targetOrigin matches
    if (referrerParts) {
      const targetOrigin = finalParts?.origin || downloadParts?.origin || "";
      if (targetOrigin && referrerParts.origin === targetOrigin) {
        const exactRef = getHashEntry(referrerParts.urlKey);
        if (exactRef) return exactRef;
        const pathRef = getHashEntry(referrerParts.pathKey);
        if (pathRef) return pathRef;
      }
    }

    return null;
  }

  async function collectCookiesForUrl(url, options) {
    if (!isHttpUrl(url)) return "";
    const opts = options && typeof options === "object" ? options : {};
    // Never read default-store cookies for incognito tabs/downloads
    if (opts.incognito === true && !opts.storeId) return "";
    if (opts.originalUrl && isHttpUrl(opts.originalUrl)) {
      if (isHttpsDowngrade(opts.originalUrl, url)) return "";
      if (getUrlOrigin(opts.originalUrl) !== getUrlOrigin(url)) return "";
    }
    if (opts.finalUrl && isHttpUrl(opts.finalUrl)) {
      if (isHttpsDowngrade(url, opts.finalUrl)) return "";
      if (getUrlOrigin(url) !== getUrlOrigin(opts.finalUrl)) return "";
    }
    if (opts.initiatorUrl && isHttpUrl(opts.initiatorUrl)) {
      if (isHttpsDowngrade(opts.initiatorUrl, url)) return "";
    }

    const crossSite = Boolean(
      opts.initiatorUrl && isHttpUrl(opts.initiatorUrl) && !isSameSite(opts.initiatorUrl, url)
    );

    const query = { url };
    if (typeof opts.storeId === "string" && opts.storeId.trim()) {
      query.storeId = opts.storeId;
    }
    const hasPartitionKey = Boolean(opts.partitionKey && typeof opts.partitionKey === "object");
    if (hasPartitionKey) {
      query.partitionKey = opts.partitionKey;
    }

    try {
      // Strictly query cookies by { url } only — never broad { domain } fallback
      let cookies;
      try {
        cookies = await chrome.cookies.getAll(query);
      } catch (firstErr) {
        if (hasPartitionKey) {
          const fallbackQuery = { ...query };
          delete fallbackQuery.partitionKey;
          cookies = await chrome.cookies.getAll(fallbackQuery);
        } else {
          throw firstErr;
        }
      }
      if (!Array.isArray(cookies) || cookies.length === 0) return "";
      const filtered = crossSite
        ? cookies.filter((c) => {
            if (!c) return false;
            const ss = typeof c.sameSite === "string" ? c.sameSite.toLowerCase() : "";
            return ss === "no_restriction" || ss === "none";
          })
        : cookies;
      if (filtered.length === 0) return "";
      return filtered.map((c) => `${c.name}=${c.value}`).join("; ");
    } catch (err) {
      console.warn("Failed to retrieve cookies for download:", err);
    }
    return "";
  }

  hydrateSniffedHashes();

  global.__pdmBg = Object.assign(global.__pdmBg || {}, {
    MAX_BATCH_URLS,
    MAX_MUTED_HOSTS,
    MAX_HASHES_PER_ORIGIN,
    MAX_FILENAME_LENGTH,
    SESSION_HASHES_KEY,
    normalizeHost,
    sanitizeMutedHosts,
    isHttpUrl,
    isSupportedDownloadUrl,
    getUrlOrigin,
    getRegistrableSite,
    isSameSite,
    isHttpsDowngrade,
    sanitizeReferrer,
    getParentPath,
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
