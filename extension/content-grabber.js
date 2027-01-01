// content-grabber.js - Selection URL extraction, overlay-proof player hit testing, media resolution, and DOM link scanning.
(function initPdmContentGrabber(global) {
  if (global.__pdmContentGrabberLoaded) return;
  global.__pdmContentGrabberLoaded = true;

  const contentApi = global.__pdmContent || {};
  const resolveHttpUrl =
    typeof contentApi.resolveHttpUrl === "function"
      ? contentApi.resolveHttpUrl
      : (rawUrl) => {
          if (!rawUrl || typeof rawUrl !== "string") return null;
          const trimmed = rawUrl.trim();
          if (!trimmed) return null;
          try {
            const parsed = new URL(trimmed, typeof window !== "undefined" ? window.location.href : undefined);
            return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
          } catch {
            return null;
          }
        };
  const extractFilenameFromUrl =
    typeof contentApi.extractFilenameFromUrl === "function"
      ? contentApi.extractFilenameFromUrl
      : (rawUrl) => {
          if (!rawUrl || typeof rawUrl !== "string") return null;
          try {
            const parsed = new URL(rawUrl, typeof window !== "undefined" ? window.location.href : undefined);
            const seg = parsed.pathname.split("/").pop() || "";
            try { return decodeURIComponent(seg) || null; } catch { return seg || null; }
          } catch {
            return null;
          }
        };

  const MAX_EXTRACTED_URLS = 100;
  const MAX_MUTED_HOSTS = 200;
  const MIN_VIDEO_WIDTH = 160;
  const MIN_VIDEO_HEIGHT = 100;
  const YT_PREVIEW_SELECTORS =
    "ytd-video-preview, #inline-preview-player, ytd-moving-thumbnail-renderer, ytd-thumbnail, #video-preview";
  const LITERAL_URL_REGEX = /https?:\/\/[^\s<>"'`)\]]+/gi;

  const DOWNLOADABLE_EXT_REGEX =
    /\.(?:7z|apk|appimage|avi|bat|bz2|chm|cmd|csv|deb|desktop|dmg|doc|docm|docx|epub|exe|flac|gz|hta|img|inf|iso|jar|js|jse|lnk|m4a|m4v|mkv|mov|mp3|mp4|msi|msix|ogg|opus|pdf|pkg|ppt|pptm|pptx|ps1|rar|reg|rpm|scr|sh|tar|tgz|torrent|url|vbs|vhd|vhdx|wav|webm|webloc|wsf|xls|xlsm|xlsx|xz|zip)(?:$|[?#])/i;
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
  const VIDEO_EXT_REGEX = /\.(?:avi|m4v|mkv|mov|mp4|ogv|webm)(?:$|[?#])/i;
  const AUDIO_EXT_REGEX = /\.(?:aac|flac|m4a|mp3|ogg|opus|wav)(?:$|[?#])/i;
  const DIRECT_MEDIA_URL_EXT_REGEX =
    /\.(?:mp4|mkv|webm|mov|avi|flv|wmv|m4v|mp3|m4a|aac|ogg|opus|flac|wav|m3u8|mpd)(?:$|[?#])/i;
  const YTDLP_HOSTS = [
    "facebook.com",
    "fb.watch",
    "youtube.com",
    "youtu.be",
    "instagram.com",
    "tiktok.com",
    "x.com",
    "twitter.com",
    "reddit.com",
    "v.redd.it",
    "vimeo.com",
    "dailymotion.com",
    "twitch.tv",
  ];
  const POST_CONTAINER_SELECTORS =
    'article, [role="article"], [data-testid="tweet"], ytd-reel-video-renderer, shreddit-post';
  const NESTED_CARD_SELECTORS =
    'article, [role="article"], [data-testid="tweet"], [data-testid="quoteTweet"], shreddit-post';
  const PREFERRED_PERMALINK_REGEX = /\/(?:status|reels?|videos?|comments|p)\//i;
  const GENERIC_SITE_TITLES = new Set([
    "facebook", "instagram", "youtube", "tiktok", "x", "twitter",
    "reddit", "vimeo", "dailymotion", "twitch", "watch", "reels", "reel",
  ]);
  const GENERIC_MEDIA_STEMS = new Set([
    "", "videoplayback", "index", "playlist", "master",
    "stream", "media", "chunk", "manifest", "video", "audio",
  ]);
  const OPAQUE_NAME_REGEX =
    /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|AQ[A-Za-z0-9_-]{14,})$/i;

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

  function getCurrentHost() {
    return normalizeHost(window.location?.hostname || "");
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function sendMessageAsync(message) {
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
        resolve({ ok: false, error: err?.message || "Extension context invalidated" });
      }
    });
  }

  function trimTrailingPunctuation(rawUrl) {
    return rawUrl.replace(/[.,;:!?)'"\]]+$/, "");
  }

  const FORMAT_AND_BIDI_REGEX = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\p{Cf}]+/gu;
  const isElementVisible =
    typeof contentApi.isElementVisible === "function"
      ? contentApi.isElementVisible
      : (el) => {
          if (!el || el.hidden) return false;
          if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") {
            return false;
          }
          if (typeof el.checkVisibility === "function") {
            try {
              if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
            } catch { /* ignore */ }
          }
          if (el.style && typeof el.style === "object") {
            if (
              el.style.display === "none" ||
              el.style.visibility === "hidden" ||
              el.style.visibility === "collapse" ||
              el.style.opacity === "0"
            ) {
              return false;
            }
          }
          if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
            try {
              const s = window.getComputedStyle(el);
              if (
                s &&
                (s.display === "none" ||
                  s.visibility === "hidden" ||
                  s.visibility === "collapse" ||
                  parseFloat(s.opacity) === 0)
              ) {
                return false;
              }
            } catch { /* ignore */ }
          }
          if (typeof el.getBoundingClientRect === "function") {
            try {
              const r = el.getBoundingClientRect();
              if (r && typeof r.width === "number" && typeof r.height === "number" && r.width <= 0 && r.height <= 0) {
                return false;
              }
            } catch { /* ignore */ }
          }
          return true;
        };

  function collectExtRiskReasons(rawCandidate, targetSet) {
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

  function classifyRiskyUrl(rawUrl, filenameHint) {
    const reasons = new Set();
    if (filenameHint && typeof filenameHint === "string") {
      collectExtRiskReasons(filenameHint, reasons);
    }
    const urlFilename = extractFilenameFromUrl(rawUrl);
    if (urlFilename) {
      collectExtRiskReasons(urlFilename, reasons);
    }
    const list = Array.from(reasons);
    return { risky: list.length > 0, riskReasons: list };
  }

  function addUniqueUrl(list, seen, rawUrl, filenameHint) {
    if (list.length >= MAX_EXTRACTED_URLS) return false;
    const resolved = resolveHttpUrl(rawUrl);
    if (!resolved || seen.has(resolved)) return false;
    seen.add(resolved);
    const filename =
      (typeof filenameHint === "string" && filenameHint.trim()) ||
      extractFilenameFromUrl(resolved) ||
      "";
    const risk = classifyRiskyUrl(resolved, filename);
    const entry = { url: resolved, filename };
    if (risk.risky) {
      entry.risky = true;
      entry.riskReasons = risk.riskReasons;
    }
    list.push(entry);
    return true;
  }

  function elementIntersectsRange(range, el) {
    if (typeof range.intersectsNode === "function") {
      try {
        return range.intersectsNode(el);
      } catch {
        // fall through
      }
    }
    const container = range.commonAncestorContainer;
    if (!container) return false;
    if (container === el) return true;
    return typeof container.contains === "function" ? container.contains(el) : false;
  }

  function extractUrlsFromSelection(selection) {
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return [];
    const text = selection.toString();
    if (!text || !text.trim()) return [];

    const urls = [];
    const seen = new Set();

    for (let i = 0; i < selection.rangeCount && urls.length < MAX_EXTRACTED_URLS; i++) {
      const range = selection.getRangeAt(i);
      if (!range || range.collapsed) continue;

      const common = range.commonAncestorContainer;
      const rootEl =
        common && common.nodeType === 1
          ? common
          : common && common.parentElement
            ? common.parentElement
            : null;

      if (rootEl) {
        if (typeof rootEl.closest === "function") {
          const ancestorAnchor = rootEl.closest("a[href]");
          if (ancestorAnchor && isElementVisible(ancestorAnchor)) {
            addUniqueUrl(
              urls,
              seen,
              ancestorAnchor.getAttribute("href") || ancestorAnchor.href,
              ancestorAnchor.getAttribute("download") || ""
            );
          }
        }
        if (typeof rootEl.querySelectorAll === "function") {
          for (const anchor of rootEl.querySelectorAll("a[href]")) {
            if (urls.length >= MAX_EXTRACTED_URLS) break;
            if (!elementIntersectsRange(range, anchor)) continue;
            if (!isElementVisible(anchor)) continue;
            addUniqueUrl(
              urls,
              seen,
              anchor.getAttribute("href") || anchor.href,
              anchor.getAttribute("download") || ""
            );
          }
        }
      }
    }

    LITERAL_URL_REGEX.lastIndex = 0;
    let match;
    while (
      (match = LITERAL_URL_REGEX.exec(text)) !== null &&
      urls.length < MAX_EXTRACTED_URLS
    ) {
      addUniqueUrl(urls, seen, trimTrailingPunctuation(match[0]), "");
    }

    return urls;
  }

  function classifyLinkKind(url, tagHint) {
    if (tagHint === "video" || VIDEO_EXT_REGEX.test(url)) return "video";
    if (tagHint === "audio" || AUDIO_EXT_REGEX.test(url)) return "audio";
    return "file";
  }

  function resolveMediaSource(mediaEl) {
    if (!mediaEl) return null;
    const candidates = [];
    if (mediaEl.currentSrc) candidates.push(mediaEl.currentSrc);
    if (typeof mediaEl.getAttribute === "function") {
      const attrSrc = mediaEl.getAttribute("src");
      if (attrSrc) candidates.push(attrSrc);
    }
    if (mediaEl.src) candidates.push(mediaEl.src);
    if (typeof mediaEl.querySelectorAll === "function") {
      for (const srcEl of mediaEl.querySelectorAll("source[src]")) {
        const s = srcEl.getAttribute("src") || srcEl.src;
        if (s) candidates.push(s);
      }
    }

    for (const candidate of candidates) {
      const resolved = resolveHttpUrl(candidate);
      if (resolved) return resolved;
    }
    return null;
  }

  function hasHost(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
  }

  const YTDLP_HOST_FAMILIES = {
    "fb.watch": "facebook.com",
    "youtu.be": "youtube.com",
    "twitter.com": "x.com",
    "v.redd.it": "reddit.com",
  };
  function getYtDlpHostFamily(rawHost) {
    const host = normalizeHost(rawHost);
    const matched = YTDLP_HOSTS.find((d) => hasHost(host, d));
    return matched ? (YTDLP_HOST_FAMILIES[matched] || matched) : "";
  }

  function isYtDlpSiteHost(rawHost) {
    return Boolean(getYtDlpHostFamily(rawHost));
  }

  function isYtDlpPageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (DIRECT_MEDIA_URL_EXT_REGEX.test(parsed.pathname)) return false;
    const host = normalizeHost(parsed.hostname);
    if (!isYtDlpSiteHost(host)) return false;
    const path = parsed.pathname;

    if (hasHost(host, "youtube.com")) {
      return (
        /^\/(?:watch(?:\/|$)|(?:shorts|live|embed|reel)\/[^/]+)/i.test(path) ||
        Boolean(parsed.searchParams.get("v"))
      );
    }
    if (hasHost(host, "youtu.be") || hasHost(host, "fb.watch") || hasHost(host, "v.redd.it")) {
      return /^\/[^/]+/.test(path);
    }
    if (hasHost(host, "x.com") || hasHost(host, "twitter.com")) {
      return /^\/(?:i\/(?:web\/)?status|i\/broadcasts|i\/spaces|[^/]+\/status)\/[^/]+/i.test(path);
    }
    if (hasHost(host, "facebook.com")) {
      return (
        /^\/(?:reels?\/[^/]+|watch\/[^/]+|(?:[^/]+\/){0,2}videos\/[^/]+|share\/[vr]\/[^/]+|(?:permalink|story)\.php(?:\/|$))/i.test(path) ||
        Boolean(parsed.searchParams.get("v"))
      );
    }
    if (hasHost(host, "instagram.com")) {
      return /^\/(?:p|reels?|tv|stories)\/[^/]+/i.test(path);
    }
    if (hasHost(host, "tiktok.com")) {
      return /^\/(?:@[^/]+\/video|t|v)\/[^/]+/i.test(path);
    }
    if (hasHost(host, "reddit.com")) {
      return /^\/(?:r\/[^/]+\/comments|comments|video|s)\/[^/]+/i.test(path);
    }
    if (hasHost(host, "vimeo.com")) {
      return /^\/(?:\d+|video\/\d+|channels\/[^/]+\/\d+|groups\/[^/]+\/videos\/\d+)(?:\/|$)/i.test(path);
    }
    if (hasHost(host, "dailymotion.com")) {
      return /^\/video\/[^/]+/i.test(path);
    }
    if (host === "clips.twitch.tv") {
      return /^\/[^/]+/.test(path);
    }
    if (hasHost(host, "twitch.tv")) {
      return /^\/(?:videos\/\d+|[^/]+\/clip\/[^/]+)(?:\/|$)/i.test(path);
    }
    return false;
  }

  function isCurrentPageYtDlpHost() {
    return !isDirectMediaDocument() && isYtDlpSiteHost(getCurrentHost());
  }

  function isInsideNestedCard(anchor, container) {
    let node = anchor.parentElement;
    while (node && node !== container) {
      if (typeof node.matches === "function") {
        try {
          if (node.matches(NESTED_CARD_SELECTORS)) return true;
        } catch {
          // ignore selector errors
        }
      }
      node = node.parentElement;
    }
    return false;
  }

  function findPermalinkInContainer(container) {
    if (!container || typeof container.querySelectorAll !== "function") return null;
    let anchors;
    try {
      anchors = container.querySelectorAll("a[href]");
    } catch {
      return null;
    }
    const currentFamily = getYtDlpHostFamily(getCurrentHost());
    let preferred = null;
    let fallback = null;
    for (const anchor of anchors) {
      if (!anchor || isInsideNestedCard(anchor, container)) continue;
      const rawHref =
        (typeof anchor.getAttribute === "function" ? anchor.getAttribute("href") : "") ||
        anchor.href;
      const resolved = resolveHttpUrl(rawHref);
      if (!resolved || !isYtDlpPageUrl(resolved)) continue;
      let linkHost = "";
      try { linkHost = new URL(resolved).hostname; } catch { continue; }
      if (!currentFamily || getYtDlpHostFamily(linkHost) !== currentFamily) continue;
      if (PREFERRED_PERMALINK_REGEX.test(resolved)) {
        if (!preferred) preferred = resolved;
        if (!/\/status\/[^/]+\/(?:analytics|likes|retweets|quotes|photo)/i.test(resolved)) {
          return resolved;
        }
      } else if (!fallback) {
        fallback = resolved;
      }
    }
    return preferred || fallback;
  }

  function resolveYtDlpTargetUrl(mediaEl) {
    if (isYtDlpModeActive()) {
      return typeof window !== "undefined" && window.location ? window.location.href : null;
    }
    if (!isCurrentPageYtDlpHost() || !mediaEl) return null;

    const docBody = typeof document !== "undefined" ? document.body : null;
    const docRoot = typeof document !== "undefined" ? document.documentElement : null;

    if (typeof mediaEl.closest === "function") {
      try {
        const card = mediaEl.closest(POST_CONTAINER_SELECTORS);
        if (card && card !== docBody && card !== docRoot) {
          return findPermalinkInContainer(card);
        }
      } catch {
        // fall through to parent walk
      }
    }

    let node = mediaEl.parentElement;
    for (let depth = 0; depth < 10 && node; depth++) {
      if (node === docBody || node === docRoot) break;
      const found = findPermalinkInContainer(node);
      if (found) return found;
      node = node.parentElement;
    }
    return null;
  }

  function isYtDlpModeActive() {
    if (isDirectMediaDocument()) return false;
    const href = typeof window !== "undefined" && window.location ? window.location.href : "";
    return isYtDlpPageUrl(href);
  }

  function cleanPageTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== "string") return "";
    let title = rawTitle.trim().replace(/^\(\d+\+?\)\s+/, "");
    title = title.replace(
      /\s*(?:\||-|–|—|\/)\s*(?:Facebook|YouTube|Instagram|TikTok|X|Twitter|Reddit|Vimeo|Dailymotion|Twitch)\s*$/i,
      ""
    );
    return title.replace(/\s+/g, " ").trim();
  }

  function getCleanPageTitle() {
    const rawDocTitle =
      typeof document !== "undefined" && typeof document.title === "string" ? document.title : "";
    const cleanedDoc = cleanPageTitle(rawDocTitle);
    const isGenericDoc = !cleanedDoc || GENERIC_SITE_TITLES.has(cleanedDoc.toLowerCase());

    if (isGenericDoc && typeof document !== "undefined" && typeof document.querySelector === "function") {
      try {
        const og = document.querySelector('meta[property="og:title"]');
        const ogContent =
          og && (typeof og.getAttribute === "function" ? og.getAttribute("content") : og.content);
        const cleanedOg = cleanPageTitle(ogContent);
        if (cleanedOg && !GENERIC_SITE_TITLES.has(cleanedOg.toLowerCase())) return cleanedOg;
      } catch {
        // ignore
      }
    }
    return cleanedDoc;
  }

  function isOpaqueOrGenericFilename(filename) {
    if (!filename || typeof filename !== "string") return true;
    const stem = (filename.split(/[/\\]/).pop() || "").replace(/\.[a-z0-9]{1,5}$/i, "").trim();
    if (!stem || GENERIC_MEDIA_STEMS.has(stem.toLowerCase())) return true;
    if (OPAQUE_NAME_REGEX.test(stem)) return true;
    if (stem.length >= 20 && /^[A-Za-z0-9_-]+$/.test(stem)) {
      const longest = stem.split(/[_-]+/).reduce((m, s) => (s.length > m.length ? s : m), "");
      if (longest.length >= 18 && /[A-Z]/.test(longest) && /[a-z]/.test(longest) && /\d/.test(longest)) {
        return true;
      }
    }
    return false;
  }

  function buildMediaGrabPayload(mediaEl) {
    const pageUrl = window.location.href;
    const ytDlpUrl = resolveYtDlpTargetUrl(mediaEl);
    if (ytDlpUrl) {
      return {
        type: "GRAB_MEDIA",
        url: ytDlpUrl,
        pageUrl: ytDlpUrl,
        referrer: pageUrl,
        filename: "",
        title: getCleanPageTitle(),
      };
    }
    const directUrl = resolveMediaSource(mediaEl);
    const title = typeof document !== "undefined" && document.title ? document.title : "";
    if (directUrl) {
      return {
        type: "GRAB_MEDIA",
        url: directUrl,
        pageUrl,
        referrer: pageUrl,
        filename: extractFilenameFromUrl(directUrl) || "",
        title,
      };
    }
    if (isCurrentPageYtDlpHost()) {
      return null;
    }
    // blob:, data:, mediastream:, or empty MSE stream → hand off pageUrl for yt-dlp
    return { type: "GRAB_MEDIA", url: pageUrl, pageUrl, referrer: pageUrl, filename: "", title };
  }

  function buildStreamGrabPayload(stream) {
    const pageUrl = window.location.href;
    const title = typeof document !== "undefined" && document.title ? document.title : "";
    return {
      type: "GRAB_MEDIA",
      url: stream.url,
      pageUrl,
      referrer: pageUrl,
      filename: stream.filename || extractFilenameFromUrl(stream.url) || "",
      title,
    };
  }

  function formatByteSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return "Stream";
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(n >= 10 * 1024 ** 2 ? 0 : 1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function isPointInsideRect(x, y, rect) {
    if (!rect) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function isVideoInViewport(rect, vw, vh) {
    if (!rect) return false;
    if (rect.width <= 0 || rect.height <= 0) return false;
    return !(rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw);
  }

  function isDirectMediaDocument() {
    const ct =
      typeof document !== "undefined" && typeof document.contentType === "string"
        ? document.contentType.toLowerCase()
        : "";
    return ct.startsWith("video/") || ct.startsWith("audio/");
  }

  function getMediaDismissKey(mediaEl) {
    if (mediaEl) {
      const src =
        mediaEl.currentSrc ||
        (typeof mediaEl.getAttribute === "function" ? mediaEl.getAttribute("src") : "") ||
        mediaEl.src ||
        "";
      if (src) return src;
    }
    return typeof window !== "undefined" && window.location ? window.location.href : "";
  }

  function findVideoAtPoint(x, y) {
    if (typeof document === "undefined") return null;

    if (typeof document.elementsFromPoint === "function") {
      try {
        const stack = document.elementsFromPoint(x, y);
        if (Array.isArray(stack)) {
          for (const node of stack) {
            if (!node || !node.tagName) continue;
            const tag = node.tagName.toLowerCase();
            if ((tag === "video" || tag === "audio") && isEligibleMediaElement(node)) {
              return node;
            }
          }
        }
      } catch {
        // Fall through to bounding-box scan
      }
    }

    if (typeof document.querySelectorAll !== "function") return null;
    let best = null;
    let bestArea = 0;
    for (const el of document.querySelectorAll("video, audio")) {
      if (!isEligibleMediaElement(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!isPointInsideRect(x, y, rect)) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function findBestVisibleVideo() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
      return null;
    }
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    let best = null;
    let bestScore = -1;
    for (const el of document.querySelectorAll("video, audio")) {
      if (!isEligibleMediaElement(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!isVideoInViewport(rect, vw, vh)) continue;
      const playingBonus = el.paused === false ? 10_000_000 : 0;
      const score = playingBonus + rect.width * rect.height;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  function mergeStreamsWithPageItems(pageItems, sniffedStreams) {
    const merged = [];
    const seen = new Set();
    const push = (item) => {
      if (!item || !item.url || merged.length >= MAX_EXTRACTED_URLS) return;
      const resolved = resolveHttpUrl(item.url);
      if (!resolved || seen.has(resolved)) return;
      seen.add(resolved);
      merged.push({
        url: resolved,
        filename: (item.filename || extractFilenameFromUrl(resolved) || "").trim(),
        kind: item.kind || classifyLinkKind(resolved),
      });
    };
    if (Array.isArray(sniffedStreams)) {
      for (const s of sniffedStreams) push(s);
    }
    if (Array.isArray(pageItems)) {
      for (const p of pageItems) push(p);
    }
    return merged;
  }

  function isEligibleMediaElement(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag !== "video" && tag !== "audio") return false;
    if (typeof el.getBoundingClientRect !== "function") return false;
    const rect = el.getBoundingClientRect();
    if (tag === "audio") return rect.width > 0 && rect.height > 0;
    if (rect.width < MIN_VIDEO_WIDTH || rect.height < MIN_VIDEO_HEIGHT) return false;

    const closest = typeof el.closest === "function" ? (sel) => el.closest(sel) : () => null;
    if (closest(YT_PREVIEW_SELECTORS)) return false;
    if (closest("a[href]") && !el.controls && (rect.width < 560 || rect.height < 315)) {
      return false;
    }
    if (el.muted && !el.controls && el.loop && (rect.width < 480 || rect.height < 270)) {
      return false;
    }
    return true;
  }

  function scanPageLinks() {
    const items = [];
    const seen = new Set();

    const pushItem = (rawUrl, kindHint, filenameHint) => {
      if (items.length >= MAX_EXTRACTED_URLS) return;
      const resolved = resolveHttpUrl(rawUrl);
      if (!resolved || seen.has(resolved)) return;
      seen.add(resolved);
      const filename =
        (typeof filenameHint === "string" && filenameHint.trim()) ||
        extractFilenameFromUrl(resolved) ||
        "";
      const risk = classifyRiskyUrl(resolved, filename);
      const entry = { url: resolved, filename, kind: classifyLinkKind(resolved, kindHint) };
      if (risk.risky) {
        entry.risky = true;
        entry.riskReasons = risk.riskReasons;
      }
      items.push(entry);
    };

    if (typeof document.querySelectorAll !== "function") return items;

    for (const video of document.querySelectorAll("video")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
      if (!isElementVisible(video)) continue;
      const direct = resolveMediaSource(video);
      if (direct) pushItem(direct, "video", "");
    }
    for (const audio of document.querySelectorAll("audio")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
      if (!isElementVisible(audio)) continue;
      const direct = resolveMediaSource(audio);
      if (direct) pushItem(direct, "audio", "");
    }
    for (const source of document.querySelectorAll("source[src]")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
      const parentMedia =
        typeof source.closest === "function" ? source.closest("video, audio") : source.parentElement;
      if (parentMedia && !isElementVisible(parentMedia)) continue;
      const typeAttr = (source.getAttribute("type") || "").toLowerCase();
      const hint = typeAttr.startsWith("video/")
        ? "video"
        : typeAttr.startsWith("audio/")
          ? "audio"
          : undefined;
      pushItem(source.getAttribute("src") || source.src, hint, "");
    }
    for (const anchor of document.querySelectorAll("a[href]")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
      if (!isElementVisible(anchor)) continue;
      const rawHref = anchor.getAttribute("href") || anchor.href;
      const resolved = resolveHttpUrl(rawHref);
      if (!resolved) continue;
      const hasDownloadAttr =
        typeof anchor.hasAttribute === "function" && anchor.hasAttribute("download");
      if (!hasDownloadAttr && !DOWNLOADABLE_EXT_REGEX.test(resolved)) continue;
      const downloadName =
        (typeof anchor.getAttribute === "function" && anchor.getAttribute("download")) || "";
      pushItem(resolved, undefined, downloadName);
    }

    return items;
  }

  global.__pdmContent = Object.assign(global.__pdmContent || {}, {
    sanitizeMutedHosts,
    getCurrentHost,
    clamp,
    sendMessageAsync,
    isElementVisible,
    classifyRiskyUrl,
    extractUrlsFromSelection,
    isYtDlpSiteHost,
    isYtDlpPageUrl,
    isYtDlpModeActive,
    isCurrentPageYtDlpHost,
    resolveYtDlpTargetUrl,
    cleanPageTitle,
    getCleanPageTitle,
    isOpaqueOrGenericFilename,
    buildMediaGrabPayload,
    buildStreamGrabPayload,
    formatByteSize,
    isPointInsideRect,
    isVideoInViewport,
    isDirectMediaDocument,
    getMediaDismissKey,
    findVideoAtPoint,
    findBestVisibleVideo,
    isEligibleMediaElement,
    mergeStreamsWithPageItems,
    scanPageLinks,
  });
})(globalThis);
