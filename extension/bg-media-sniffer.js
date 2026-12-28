// bg-media-sniffer.js - Read-only webRequest media stream sniffer, tab lifecycle cleanup, and cookie/title helpers.
(function initPdmBgMediaSniffer(global) {
  const MAX_TABS = 100;
  const MAX_STREAMS_PER_TAB = 25;
  const MIN_MEDIA_BYTES = 65536;
  const PUSH_DEBOUNCE_MS = 250;

  const CONTENT_SCRIPT_FILES = [
    "content-checksums.js",
    "content-grabber.js",
    "content-overlay.js",
    "content.js",
  ];

  const NOISE_CONTENT_TYPES = ["image/", "text/html", "text/plain", "application/json"];
  const NOISE_EXT_REGEX = /\.(?:vtt|srt|ass|webp|gif)$/i;
  const SEGMENT_EXT_REGEX = /\.(?:ts|m4s)$/i;
  const MANIFEST_EXT_REGEX = /\.(?:m3u8|mpd)$/i;
  const MEDIA_EXT_REGEX =
    /\.(?:mp4|mkv|webm|mov|avi|flv|wmv|ts|m4v|m4s|m3u8|mpd|mp3|m4a|aac|ogg|opus|flac|wav)$/i;

  const MEDIA_CONTENT_TYPE_MAP = [
    { match: "application/vnd.apple.mpegurl", label: "HLS", kind: "manifest", isManifest: true, ext: ".m3u8" },
    { match: "application/x-mpegurl", label: "HLS", kind: "manifest", isManifest: true, ext: ".m3u8" },
    { match: "application/dash+xml", label: "DASH", kind: "manifest", isManifest: true, ext: ".mpd" },
  ];

  const GENERIC_BASENAMES = new Set([
    "", "videoplayback", "index", "playlist", "master",
    "stream", "media", "chunk", "manifest", "video", "audio",
  ]);
  const UUID_STEM_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const LONG_HEX_STEM_REGEX = /^[0-9a-f]{16,}$/i;
  const OPAQUE_TOKEN_CHARS_REGEX = /^[A-Za-z0-9_-]+$/;
  const FB_AQ_TOKEN_REGEX = /^AQ[A-Za-z0-9_-]{14,}$/;

  const tabBuckets = new Map(); // tabId -> { url: string, streams: Map<string, StreamEntry> }
  const pushTimers = new Map(); // tabId -> timeoutId
  let snifferStarted = false;

  function getHeaderValue(headers, name) {
    if (!Array.isArray(headers)) return "";
    const target = name.toLowerCase();
    for (const h of headers) {
      if (h && typeof h.name === "string" && h.name.toLowerCase() === target) {
        return typeof h.value === "string" ? h.value.trim() : "";
      }
    }
    return "";
  }

  function parseContentRangeTotal(headerValue) {
    const match = typeof headerValue === "string" ? headerValue.match(/bytes\s+(?:\d+-\d+|\*)\/(\d+)/i) : null;
    const total = match ? Number(match[1]) : 0;
    return Number.isFinite(total) && total > 0 ? total : 0;
  }

  function parseContentLength(headerValue) {
    const parsed = typeof headerValue === "string" ? Number(headerValue.trim()) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function sanitizeCleanName(raw) {
    if (!raw || typeof raw !== "string") return "";
    return (raw.split(/[/\\]/).pop() || "").replace(/[\u0000-\u001f\u007f"<>:|?*]+/g, "").trim();
  }

  function parseContentDispositionFilename(headerValue) {
    if (!headerValue || typeof headerValue !== "string") return "";
    const extMatch = headerValue.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
    if (extMatch) {
      try {
        const clean = sanitizeCleanName(decodeURIComponent(extMatch[1].trim().replace(/^"|"$/g, "")));
        if (clean) return clean;
      } catch { /* fall through */ }
    }
    const plainMatch = headerValue.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
    return plainMatch ? sanitizeCleanName((plainMatch[1] || plainMatch[2] || "").trim()) : "";
  }

  function extractBasenameFromUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const last = parsed.pathname.split("/").filter(Boolean).pop() || "";
      if (!last) return "";
      try {
        return sanitizeCleanName(decodeURIComponent(last));
      } catch {
        return sanitizeCleanName(last);
      }
    } catch {
      return "";
    }
  }

  function getUrlPathname(rawUrl) {
    try {
      return new URL(rawUrl).pathname;
    } catch {
      return "";
    }
  }

  function normalizeStreamUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      parsed.hash = "";
      return {
        url: parsed.href,
        basePath: `${parsed.origin}${parsed.pathname}`,
        pathname: parsed.pathname,
      };
    } catch {
      return null;
    }
  }

  function detectMediaKind(pathname, rawContentType) {
    const ct = (rawContentType || "").split(";")[0].trim().toLowerCase();
    const extMatch = (pathname || "").match(MEDIA_EXT_REGEX);
    const ext = extMatch ? extMatch[0].toLowerCase() : "";

    if (NOISE_EXT_REGEX.test(pathname || "")) return null;
    if (ct && NOISE_CONTENT_TYPES.some((prefix) => ct.startsWith(prefix))) return null;

    for (const entry of MEDIA_CONTENT_TYPE_MAP) {
      if (ct === entry.match) {
        return { kind: entry.kind, label: entry.label, isManifest: entry.isManifest, ext: ext || entry.ext };
      }
    }

    if (MANIFEST_EXT_REGEX.test(ext)) {
      return { kind: "manifest", label: ext === ".mpd" ? "DASH" : "HLS", isManifest: true, ext };
    }

    if (ct.startsWith("video/")) {
      const label = ext ? ext.slice(1).toUpperCase() : (ct.slice(6).toUpperCase().split("+")[0] || "VIDEO");
      return { kind: "video", label: label === "X-MATROSKA" ? "MKV" : label === "QUICKTIME" ? "MOV" : label, isManifest: false, ext: ext || ".mp4" };
    }

    if (ct.startsWith("audio/")) {
      const ctSub = ct.slice(6).toUpperCase().split("+")[0] || "AUDIO";
      const rawLabel = ext ? ext.slice(1).toUpperCase() : ctSub;
      let label = rawLabel;
      let outExt = ext || ".mp3";
      if (ctSub === "MP4" || ctSub === "X-M4A" || rawLabel === "MP4" || rawLabel === "M4A") {
        label = "M4A";
        outExt = ".m4a";
      } else if (rawLabel === "MPEG" || ctSub === "MPEG") {
        label = "MP3";
        outExt = ext || ".mp3";
      } else if (ctSub === "X-AAC" || rawLabel === "AAC") {
        label = "AAC";
        outExt = ext || ".aac";
      } else if (ctSub === "OGG" || ctSub === "OPUS" || rawLabel === "OGG" || rawLabel === "OPUS") {
        label = rawLabel === "OPUS" || ctSub === "OPUS" ? "OPUS" : "OGG";
        outExt = ext || (label === "OPUS" ? ".opus" : ".ogg");
      } else if (ctSub === "FLAC" || rawLabel === "FLAC") {
        label = "FLAC";
        outExt = ext || ".flac";
      } else if (ctSub === "WAV" || ctSub === "X-WAV" || rawLabel === "WAV") {
        label = "WAV";
        outExt = ext || ".wav";
      } else if (ctSub === "WEBM" || rawLabel === "WEBM") {
        label = "AUDIO";
        outExt = ext || ".webm";
      }
      return { kind: "audio", label, isManifest: false, ext: outExt };
    }

    if (ext) {
      const upper = ext.slice(1).toUpperCase();
      const isAudio = /^\.(?:mp3|m4a|aac|ogg|opus|flac|wav)$/i.test(ext);
      return { kind: isAudio ? "audio" : "video", label: upper, isManifest: false, ext };
    }

    return null;
  }

  function isOpaqueMediaFilename(filename) {
    const clean = sanitizeCleanName(filename);
    if (!clean) return false;
    const stem = clean.replace(/\.[a-z0-9]{1,5}$/i, "");
    if (!stem) return false;

    if (UUID_STEM_REGEX.test(stem)) return true;
    if (LONG_HEX_STEM_REGEX.test(stem)) return true;
    if (FB_AQ_TOKEN_REGEX.test(stem)) return true;

    if (stem.length < 20 || !OPAQUE_TOKEN_CHARS_REGEX.test(stem)) return false;

    // Inspect the longest separator-free segment so readable snake_case/kebab-case names stay intact.
    const segments = stem.split(/[_-]+/).filter(Boolean);
    const longest = segments.reduce((max, s) => (s.length > max.length ? s : max), "");
    if (longest.length < 18) return false;

    const hasUpper = /[A-Z]/.test(longest);
    const hasLower = /[a-z]/.test(longest);
    const hasDigit = /\d/.test(longest);
    const charClasses = (hasUpper ? 1 : 0) + (hasLower ? 1 : 0) + (hasDigit ? 1 : 0);
    if (charClasses === 3) return true;
    if (longest.length >= 24 && hasUpper && hasLower) {
      const lowerToUpper = (longest.match(/[a-z][A-Z]/g) || []).length;
      if (lowerToUpper >= 5) return true;
    }
    return false;
  }

  function isGenericMediaFilename(filename) {
    const clean = sanitizeCleanName(filename).toLowerCase();
    if (!clean) return true;
    const stem = clean.replace(/\.[a-z0-9]{1,5}$/i, "");
    return GENERIC_BASENAMES.has(stem) || isOpaqueMediaFilename(filename);
  }

  function deriveTitleFilename(title, currentFilename, targetUrl, isManifest) {
    const cleanCurrent = sanitizeCleanName(currentFilename);
    if (cleanCurrent && !isGenericMediaFilename(cleanCurrent)) return cleanCurrent;

    const cleanTitle =
      typeof title === "string"
        ? title.replace(/[\u0000-\u001f\u007f/\\<>:"|?*]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 96)
        : "";
    if (!cleanTitle) return cleanCurrent;

    const extFromCurrent = (cleanCurrent.match(/\.[a-z0-9]{2,5}$/i) || [])[0] || "";
    const urlPath = getUrlPathname(targetUrl);
    const extFromUrl = (urlPath.match(MEDIA_EXT_REGEX) || [])[0] || "";
    const ext = extFromCurrent || extFromUrl || (isManifest ? ".m3u8" : ".mp4");
    return cleanTitle.toLowerCase().endsWith(ext.toLowerCase()) ? cleanTitle : `${cleanTitle}${ext}`;
  }

  function parseCookiePairs(cookieHeader) {
    const map = new Map();
    if (!cookieHeader || typeof cookieHeader !== "string") return map;
    for (const part of cookieHeader.split(";")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = part.slice(0, eqIdx).trim();
      const value = part.slice(eqIdx + 1).trim();
      if (name) map.set(name, value);
    }
    return map;
  }

  async function mergeCookiesForUrls(targetUrl, pageUrl, collectCookiesFn) {
    const merged = new Map();
    let targetHost = "";
    let pageHost = "";
    try { targetHost = new URL(targetUrl).hostname.toLowerCase(); } catch { targetHost = ""; }
    try { pageHost = pageUrl ? new URL(pageUrl).hostname.toLowerCase() : ""; } catch { pageHost = ""; }

    if (pageUrl && pageHost && pageHost !== targetHost) {
      const pageCookies = await collectCookiesFn(pageUrl);
      for (const [k, v] of parseCookiePairs(pageCookies)) merged.set(k, v);
    }
    const targetCookies = await collectCookiesFn(targetUrl);
    for (const [k, v] of parseCookiePairs(targetCookies)) merged.set(k, v);

    return Array.from(merged.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  function touchTabBucket(tabId) {
    let bucket = tabBuckets.get(tabId);
    if (bucket) {
      tabBuckets.delete(tabId);
      tabBuckets.set(tabId, bucket);
      return bucket;
    }
    while (tabBuckets.size >= MAX_TABS) {
      const oldestTab = tabBuckets.keys().next().value;
      if (oldestTab === undefined) break;
      clearTabStreams(oldestTab);
    }
    bucket = { url: "", streams: new Map() };
    tabBuckets.set(tabId, bucket);
    return bucket;
  }

  function hasManifestInBucket(bucket) {
    for (const entry of bucket.streams.values()) {
      if (entry.isManifest) return true;
    }
    return false;
  }

  function pruneSegmentsFromBucket(bucket) {
    for (const [key, entry] of bucket.streams) {
      if (!entry.isManifest && SEGMENT_EXT_REGEX.test(entry.pathname || "")) {
        bucket.streams.delete(key);
      }
    }
  }

  function sortStreams(streams) {
    return [...streams].sort((a, b) => {
      if (a.isManifest !== b.isManifest) return a.isManifest ? -1 : 1;
      if ((a.size || 0) !== (b.size || 0)) return (b.size || 0) - (a.size || 0);
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function getTabStreams(tabId) {
    const bucket = tabBuckets.get(tabId);
    if (!bucket) return [];
    return sortStreams(bucket.streams.values()).map((entry) => ({
      url: entry.url,
      basePath: entry.basePath,
      filename: entry.filename,
      genericName: isGenericMediaFilename(entry.filename),
      kind: entry.kind,
      label: entry.label,
      contentType: entry.contentType,
      size: entry.size,
      isManifest: entry.isManifest,
      updatedAt: entry.updatedAt,
    }));
  }

  function clearTabStreams(tabId) {
    const timer = pushTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      pushTimers.delete(tabId);
    }
    tabBuckets.delete(tabId);
  }

  function schedulePushToTab(tabId) {
    if (pushTimers.has(tabId)) clearTimeout(pushTimers.get(tabId));
    const timer = setTimeout(() => {
      pushTimers.delete(tabId);
      const tabsApi = typeof chrome !== "undefined" ? chrome.tabs : null;
      if (!tabsApi || typeof tabsApi.sendMessage !== "function") return;
      try {
        const res = tabsApi.sendMessage(tabId, {
          type: "MEDIA_STREAMS_UPDATED",
          streams: getTabStreams(tabId),
        });
        if (res && typeof res.catch === "function") res.catch(() => {});
      } catch {
        // Tab closed or has no content script
      }
    }, PUSH_DEBOUNCE_MS);
    pushTimers.set(tabId, timer);
  }

  function processHeadersReceived(details) {
    if (!details || typeof details.tabId !== "number" || details.tabId < 0) return null;
    if (details.statusCode && (details.statusCode < 200 || details.statusCode >= 300)) return null;

    const normalized = normalizeStreamUrl(details.url);
    if (!normalized) return null;

    const headers = details.responseHeaders || [];
    const rawContentType = getHeaderValue(headers, "content-type");
    const mediaInfo = detectMediaKind(normalized.pathname, rawContentType);
    if (!mediaInfo) return null;

    const rangeTotal = parseContentRangeTotal(getHeaderValue(headers, "content-range"));
    const contentLength = parseContentLength(getHeaderValue(headers, "content-length"));
    const size = rangeTotal > 0 ? rangeTotal : contentLength;

    if (!mediaInfo.isManifest && size > 0 && size < MIN_MEDIA_BYTES) return null;

    const bucket = touchTabBucket(details.tabId);
    const isSegment = !mediaInfo.isManifest && SEGMENT_EXT_REGEX.test(normalized.pathname);
    if (isSegment && hasManifestInBucket(bucket)) return null;
    if (mediaInfo.isManifest) pruneSegmentsFromBucket(bucket);

    const dispositionName = parseContentDispositionFilename(getHeaderValue(headers, "content-disposition"));
    const urlBasename = extractBasenameFromUrl(normalized.url);
    const filename = dispositionName || urlBasename || `media${mediaInfo.ext}`;

    // Deduplicate by exact normalized URL, or merge same basePath + kind on range total upgrades or identical size
    let mergeKey = normalized.url;
    let existing = bucket.streams.get(mergeKey);
    if (!existing && size > 0) {
      for (const [key, candidate] of bucket.streams) {
        if (candidate.basePath !== normalized.basePath || candidate.kind !== mediaInfo.kind) {
          continue;
        }
        const sameExactSize = (candidate.size || 0) === size;
        const rangeUpgrade =
          rangeTotal > 0 && candidate.filename === filename && rangeTotal >= (candidate.size || 0);
        if (sameExactSize || rangeUpgrade) {
          mergeKey = key;
          existing = candidate;
          break;
        }
      }
    }

    const now = Date.now();
    const bestSize = Math.max(existing?.size || 0, size);
    const bestFilename =
      dispositionName ||
      (existing?.filename && !isGenericMediaFilename(existing.filename) ? existing.filename : filename);

    const entry = {
      url: mergeKey === normalized.url ? normalized.url : (size >= (existing?.size || 0) ? normalized.url : existing.url),
      basePath: normalized.basePath,
      pathname: normalized.pathname,
      filename: bestFilename,
      kind: mediaInfo.kind,
      label: mediaInfo.label,
      contentType: rawContentType.split(";")[0].trim().toLowerCase(),
      size: bestSize,
      isManifest: mediaInfo.isManifest,
      updatedAt: now,
    };

    if (bucket.streams.has(mergeKey)) {
      bucket.streams.delete(mergeKey);
    } else {
      while (bucket.streams.size >= MAX_STREAMS_PER_TAB) {
        const oldestKey = bucket.streams.keys().next().value;
        if (oldestKey === undefined) break;
        bucket.streams.delete(oldestKey);
      }
    }
    bucket.streams.set(mergeKey, entry);
    schedulePushToTab(details.tabId);
    return entry;
  }

  async function injectContentScriptsIntoOpenTabs() {
    const tabsApi = typeof chrome !== "undefined" ? chrome.tabs : null;
    const scriptingApi = typeof chrome !== "undefined" ? chrome.scripting : null;
    if (!tabsApi?.query || !scriptingApi?.executeScript) return;

    try {
      const tabs = await tabsApi.query({ url: ["http://*/*", "https://*/*"] });
      if (!Array.isArray(tabs)) return;
      for (const tab of tabs) {
        if (!tab || typeof tab.id !== "number") continue;
        try {
          await scriptingApi.executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: CONTENT_SCRIPT_FILES,
          });
        } catch {
          // Restricted tabs (Web Store, internal pages, discarded tabs) are safely ignored
        }
      }
    } catch {
      // Ignore query failures
    }
  }

  function startMediaSniffer() {
    if (snifferStarted) return;
    snifferStarted = true;

    if (typeof chrome === "undefined") return;

    if (chrome.webRequest?.onHeadersReceived?.addListener) {
      chrome.webRequest.onHeadersReceived.addListener(
        processHeadersReceived,
        { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "object"] },
        ["responseHeaders"]
      );
    }

    if (chrome.tabs?.onUpdated?.addListener) {
      chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
        if (!changeInfo || typeof changeInfo.url !== "string") return;
        const bucket = tabBuckets.get(tabId);
        if (bucket && bucket.url !== changeInfo.url) {
          clearTabStreams(tabId);
        }
        const next = touchTabBucket(tabId);
        next.url = changeInfo.url;
      });
    }

    if (chrome.tabs?.onRemoved?.addListener) {
      chrome.tabs.onRemoved.addListener((tabId) => {
        clearTabStreams(tabId);
      });
    }
  }

  global.__pdmBg = Object.assign(global.__pdmBg || {}, {
    CONTENT_SCRIPT_FILES,
    parseContentRangeTotal,
    parseContentDispositionFilename,
    detectMediaKind,
    normalizeStreamUrl,
    isOpaqueMediaFilename,
    isGenericMediaFilename,
    deriveTitleFilename,
    mergeCookiesForUrls,
    processHeadersReceived,
    getTabStreams,
    clearTabStreams,
    injectContentScriptsIntoOpenTabs,
    startMediaSniffer,
  });
})(globalThis);
