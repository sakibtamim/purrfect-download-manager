// bg-media-sniffer.js - Read-only webRequest media stream sniffer, tab lifecycle cleanup, and cookie/title helpers.
(function initPdmBgMediaSniffer(global) {
  const MAX_TABS = 100;
  const MAX_STREAMS_PER_TAB = 25;
  const MIN_MEDIA_BYTES = 65536;
  const PUSH_DEBOUNCE_MS = 250;
  const SESSION_BUCKETS_KEY = "pdm_sniffer_tab_buckets";
  const SESSION_PERSIST_DEBOUNCE_MS = 150;

  const CONTENT_SCRIPT_FILES = [
    "content-grabber.js",
    "content-overlay.js",
    "content.js",
  ];
  const TOP_FRAME_SCRIPT_FILES = ["content-checksums.js"];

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
  let persistTimer = null;
  let hydrationDone = false;
  let hydrationPromise = null;
  const clearedDuringHydration = new Set();

  function getSessionStorage() {
    if (typeof chrome === "undefined") return null;
    const session = chrome.storage?.session;
    if (!session || typeof session.get !== "function" || typeof session.set !== "function") {
      return null;
    }
    return session;
  }

  function serializeTabBuckets() {
    const entries = [];
    for (const [tabId, bucket] of tabBuckets) {
      const streams = [];
      for (const [key, entry] of bucket.streams) {
        streams.push([
          key,
          {
            url: entry.url,
            basePath: entry.basePath,
            pathname: entry.pathname,
            filename: entry.filename,
            kind: entry.kind,
            label: entry.label,
            contentType: entry.contentType,
            size: entry.size,
            isManifest: entry.isManifest,
            frameId: typeof entry.frameId === "number" ? entry.frameId : 0,
            origin: typeof entry.origin === "string" ? entry.origin : "",
            updatedAt: entry.updatedAt,
          },
        ]);
      }
      const boundedStreams =
        streams.length > MAX_STREAMS_PER_TAB
          ? streams.slice(streams.length - MAX_STREAMS_PER_TAB)
          : streams;
      entries.push([tabId, { url: bucket.url || "", streams: boundedStreams }]);
    }
    return entries.length > MAX_TABS ? entries.slice(entries.length - MAX_TABS) : entries;
  }

  function persistTabBuckets() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const session = getSessionStorage();
    if (!session) return Promise.resolve();
    if (!hydrationDone && hydrationPromise) {
      return hydrationPromise.then(() => persistTabBuckets());
    }
    try {
      const res = session.set({ [SESSION_BUCKETS_KEY]: serializeTabBuckets() });
      if (res && typeof res.then === "function") {
        return res.catch(() => {});
      }
      return Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  }

  function schedulePersistBuckets() {
    if (!getSessionStorage()) return;
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistTabBuckets();
    }, SESSION_PERSIST_DEBOUNCE_MS);
  }

  function hydrateTabBuckets() {
    if (hydrationPromise) return hydrationPromise;
    const session = getSessionStorage();
    if (!session) {
      hydrationDone = true;
      hydrationPromise = Promise.resolve();
      return hydrationPromise;
    }
    hydrationPromise = (async () => {
      try {
        const data = await session.get(SESSION_BUCKETS_KEY);
        if (typeof chrome !== "undefined" && chrome.runtime?.lastError) return;
        const raw = data?.[SESSION_BUCKETS_KEY];
        if (!Array.isArray(raw)) return;

        const hydrated = new Map();
        for (const item of raw) {
          if (!Array.isArray(item) || item.length !== 2) continue;
          const [rawTabId, rawBucket] = item;
          const tabId = Number(rawTabId);
          if (!Number.isInteger(tabId) || tabId < 0) continue;
          if (clearedDuringHydration.has(tabId)) continue;
          if (!rawBucket || typeof rawBucket !== "object") continue;

          const streams = new Map();
          if (Array.isArray(rawBucket.streams)) {
            for (const pair of rawBucket.streams) {
              if (!Array.isArray(pair) || pair.length !== 2) continue;
              const [key, entry] = pair;
              if (typeof key !== "string" || !key || !entry || typeof entry !== "object") continue;
              if (typeof entry.url !== "string" || !entry.url) continue;
              streams.set(key, {
                url: entry.url,
                basePath: typeof entry.basePath === "string" ? entry.basePath : entry.url,
                pathname:
                  typeof entry.pathname === "string" ? entry.pathname : getUrlPathname(entry.url),
                filename: typeof entry.filename === "string" ? entry.filename : "",
                kind: typeof entry.kind === "string" ? entry.kind : "video",
                label: typeof entry.label === "string" ? entry.label : "VIDEO",
                contentType: typeof entry.contentType === "string" ? entry.contentType : "",
                size:
                  typeof entry.size === "number" && Number.isFinite(entry.size) ? entry.size : 0,
                isManifest: Boolean(entry.isManifest),
                frameId: typeof entry.frameId === "number" && Number.isInteger(entry.frameId) ? entry.frameId : 0,
                origin: typeof entry.origin === "string" ? entry.origin : "",
                updatedAt:
                  typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
                    ? entry.updatedAt
                    : 0,
              });
            }
          }
          while (streams.size > MAX_STREAMS_PER_TAB) {
            const oldestKey = streams.keys().next().value;
            if (oldestKey === undefined) break;
            streams.delete(oldestKey);
          }
          const url = typeof rawBucket.url === "string" ? stripUrlHash(rawBucket.url) : "";
          if (streams.size === 0 && !url) continue;
          hydrated.set(tabId, { url, streams });
        }

        // Merge live entries captured before hydration resolved so nothing new is overwritten.
        for (const [tabId, liveBucket] of tabBuckets) {
          const existing = hydrated.get(tabId);
          if (!existing) {
            hydrated.set(tabId, liveBucket);
          } else if (existing.url && liveBucket.url && existing.url !== liveBucket.url) {
            hydrated.delete(tabId);
            hydrated.set(tabId, liveBucket);
          } else {
            const mergedStreams = new Map(existing.streams);
            for (const [key, entry] of liveBucket.streams) {
              mergedStreams.delete(key);
              mergedStreams.set(key, entry);
            }
            while (mergedStreams.size > MAX_STREAMS_PER_TAB) {
              const oldestKey = mergedStreams.keys().next().value;
              if (oldestKey === undefined) break;
              mergedStreams.delete(oldestKey);
            }
            hydrated.delete(tabId);
            hydrated.set(tabId, {
              url: liveBucket.url || existing.url,
              streams: mergedStreams,
            });
          }
        }

        while (hydrated.size > MAX_TABS) {
          const oldestTab = hydrated.keys().next().value;
          if (oldestTab === undefined) break;
          hydrated.delete(oldestTab);
        }

        tabBuckets.clear();
        for (const [tabId, bucket] of hydrated) {
          tabBuckets.set(tabId, bucket);
        }
      } catch {
        // Degrade gracefully when session storage is unavailable or fails
      } finally {
        hydrationDone = true;
        clearedDuringHydration.clear();
      }
    })();
    return hydrationPromise;
  }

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
    if (typeof global.__pdmBg?.sanitizeFilename === "function") {
      return global.__pdmBg.sanitizeFilename(raw);
    }
    if (!raw || typeof raw !== "string") return "";
    let cleaned = (raw.split(/[/\\]/).pop() || "")
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\p{Cf}]+/gu, "")
      .replace(/["<>:|?*]+/g, "")
      .trim()
      .replace(/[.\s]+$/, "");
    if (!cleaned || cleaned === "." || cleaned === "..") return "";
    if (cleaned.length > 200) cleaned = cleaned.slice(0, 200).replace(/[.\s]+$/, "");
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*\..*)?$/i.test(cleaned)) {
      cleaned = `_${cleaned}`.slice(0, 200);
    }
    return cleaned;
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
    const out = cleanTitle.toLowerCase().endsWith(ext.toLowerCase()) ? cleanTitle : `${cleanTitle}${ext}`;
    return sanitizeCleanName(out);
  }

  async function mergeCookiesForUrls(targetUrl, _pageUrl, collectCookiesFn) {
    if (!targetUrl || typeof collectCookiesFn !== "function") return "";
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    } catch {
      return "";
    }
    return (await collectCookiesFn(targetUrl)) || "";
  }

  function stripUrlHash(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return "";
    try {
      const parsed = new URL(rawUrl);
      parsed.hash = "";
      return parsed.href;
    } catch {
      return rawUrl.split("#")[0];
    }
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

  function getOriginSafe(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      return parsed.origin;
    } catch {
      return "";
    }
  }

  function getTabStreams(tabId, filter) {
    const bucket = tabBuckets.get(tabId);
    if (!bucket) return [];
    const hasFilter = filter && typeof filter === "object";
    const filterFrameId = hasFilter && typeof filter.frameId === "number" ? filter.frameId : null;
    const filterOrigin = hasFilter && typeof filter.frameOrigin === "string" ? filter.frameOrigin : "";
    const filtered = [];
    for (const entry of bucket.streams.values()) {
      if (filterFrameId !== null) {
        const entryFrameId = typeof entry.frameId === "number" ? entry.frameId : 0;
        if (filterOrigin && entry.origin && entry.origin !== filterOrigin) continue;
        if (filterFrameId === 0) {
          if (entryFrameId !== 0) continue;
        } else {
          const sameFrame = entryFrameId === filterFrameId;
          const sameOrigin = Boolean(filterOrigin && entry.origin && entry.origin === filterOrigin);
          if (!sameFrame && !sameOrigin) continue;
        }
      }
      filtered.push(entry);
    }
    return sortStreams(filtered).map((entry) => ({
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
    const deleted = tabBuckets.delete(tabId);
    if (!hydrationDone) {
      clearedDuringHydration.add(tabId);
      schedulePersistBuckets();
    } else if (deleted) {
      schedulePersistBuckets();
    }
  }

  function schedulePushToTab(tabId) {
    if (pushTimers.has(tabId)) clearTimeout(pushTimers.get(tabId));
    const timer = setTimeout(() => {
      pushTimers.delete(tabId);
      const tabsApi = typeof chrome !== "undefined" ? chrome.tabs : null;
      if (!tabsApi || typeof tabsApi.sendMessage !== "function") return;
      const bucket = tabBuckets.get(tabId);
      if (!bucket) return;
      const frameIds = new Set([0]);
      for (const entry of bucket.streams.values()) {
        if (typeof entry.frameId === "number" && entry.frameId > 0) {
          frameIds.add(entry.frameId);
        }
      }
      for (const frameId of frameIds) {
        try {
          const payload = {
            type: "MEDIA_STREAMS_UPDATED",
            streams: getTabStreams(tabId, { frameId }),
          };
          const res = tabsApi.sendMessage(tabId, payload, { frameId });
          if (res && typeof res.catch === "function") res.catch(() => {});
        } catch {
          // Tab closed or frame has no content script
        }
      }
    }, PUSH_DEBOUNCE_MS);
    pushTimers.set(tabId, timer);
  }

  function processHeadersReceived(details) {
    if (!details || typeof details.tabId !== "number" || details.tabId < 0) return null;
    if (typeof details.statusCode === "number" && (details.statusCode < 200 || details.statusCode >= 300)) return null;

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
    if (!bucket.url) {
      if (details.frameId === 0 && typeof details.documentUrl === "string") {
        bucket.url = stripUrlHash(details.documentUrl);
      } else {
        const tabsApi = typeof chrome !== "undefined" ? chrome.tabs : null;
        if (tabsApi && typeof tabsApi.get === "function") {
          try {
            tabsApi.get(details.tabId, (tab) => {
              if (chrome.runtime?.lastError) return;
              const currentBucket = tabBuckets.get(details.tabId);
              if (currentBucket && !currentBucket.url && typeof tab?.url === "string") {
                currentBucket.url = stripUrlHash(tab.url);
                schedulePersistBuckets();
              }
            });
          } catch {
            // Tab closed or unavailable
          }
        }
      }
    }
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

    const entryFrameId = typeof details.frameId === "number" && details.frameId >= 0 ? details.frameId : 0;
    const entryOrigin =
      getOriginSafe(details.documentUrl) ||
      getOriginSafe(details.initiator) ||
      (entryFrameId === 0 ? getOriginSafe(bucket.url) : "") ||
      "";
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
      frameId: entryFrameId,
      origin: entryOrigin,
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
    schedulePersistBuckets();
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
            target: { tabId: tab.id, allFrames: false },
            files: TOP_FRAME_SCRIPT_FILES,
          });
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

  function resetBucketForUrl(tabId, bucket, nextBase) {
    const timer = pushTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      pushTimers.delete(tabId);
    }
    bucket.streams.clear();
    bucket.url = nextBase;
    schedulePersistBuckets();
  }

  function startMediaSniffer() {
    if (snifferStarted) return;
    snifferStarted = true;
    hydrateTabBuckets();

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
        if (!changeInfo) return;
        const hasUrl = typeof changeInfo.url === "string";
        const isLoading = changeInfo.status === "loading";
        if (!hydrationDone && (hasUrl || isLoading)) {
          const bucket = tabBuckets.get(tabId);
          const nextBase = hasUrl ? stripUrlHash(changeInfo.url) : "";
          if (hasUrl && !isLoading && bucket && bucket.url === nextBase) {
            return;
          }
          clearedDuringHydration.add(tabId);
          if (bucket) {
            resetBucketForUrl(tabId, bucket, nextBase);
          } else {
            schedulePersistBuckets();
          }
          return;
        }
        if (!hasUrl) return;
        const nextBase = stripUrlHash(changeInfo.url);
        const bucket = tabBuckets.get(tabId);
        if (!bucket) return;
        if (!bucket.url) {
          if (isLoading) {
            resetBucketForUrl(tabId, bucket, nextBase);
          } else {
            bucket.url = nextBase;
            schedulePersistBuckets();
          }
          return;
        }
        if (bucket.url !== nextBase) {
          resetBucketForUrl(tabId, bucket, nextBase);
        }
      });
    }

    if (chrome.tabs?.onRemoved?.addListener) {
      chrome.tabs.onRemoved.addListener((tabId) => {
        clearTabStreams(tabId);
      });
    }
  }

  hydrateTabBuckets();

  global.__pdmBg = Object.assign(global.__pdmBg || {}, {
    CONTENT_SCRIPT_FILES,
    TOP_FRAME_SCRIPT_FILES,
    SESSION_BUCKETS_KEY,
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
    hydrateTabBuckets,
    persistTabBuckets,
    injectContentScriptsIntoOpenTabs,
    startMediaSniffer,
  });
})(globalThis);
