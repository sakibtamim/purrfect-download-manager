// content-grabber.js - Selection URL extraction, overlay-proof player hit testing, media resolution, and DOM link scanning.
(function initPdmContentGrabber(global) {
  if (global.__pdmContentGrabberLoaded) return;
  global.__pdmContentGrabberLoaded = true;

  const { resolveHttpUrl, extractFilenameFromUrl } = global.__pdmContent;

  const MAX_EXTRACTED_URLS = 100;
  const MAX_MUTED_HOSTS = 200;
  const MIN_VIDEO_WIDTH = 160;
  const MIN_VIDEO_HEIGHT = 100;
  const YT_PREVIEW_SELECTORS =
    "ytd-video-preview, #inline-preview-player, ytd-moving-thumbnail-renderer, ytd-thumbnail, #video-preview";
  const LITERAL_URL_REGEX = /https?:\/\/[^\s<>"'`)\]]+/gi;

  const DOWNLOADABLE_EXT_REGEX =
    /\.(?:7z|apk|appimage|avi|bz2|csv|deb|dmg|doc|docx|epub|exe|flac|gz|iso|m4a|m4v|mkv|mov|mp3|mp4|msi|ogg|opus|pdf|pkg|ppt|pptx|rar|rpm|tar|tgz|torrent|wav|webm|xls|xlsx|xz|zip)(?:$|[?#])/i;
  const VIDEO_EXT_REGEX = /\.(?:avi|m4v|mkv|mov|mp4|ogv|webm)(?:$|[?#])/i;
  const AUDIO_EXT_REGEX = /\.(?:aac|flac|m4a|mp3|ogg|opus|wav)(?:$|[?#])/i;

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

  function addUniqueUrl(list, seen, rawUrl, filenameHint) {
    if (list.length >= MAX_EXTRACTED_URLS) return false;
    const resolved = resolveHttpUrl(rawUrl);
    if (!resolved || seen.has(resolved)) return false;
    seen.add(resolved);
    const filename =
      (typeof filenameHint === "string" && filenameHint.trim()) ||
      extractFilenameFromUrl(resolved) ||
      "";
    list.push({ url: resolved, filename });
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
          if (ancestorAnchor) {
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

  function buildMediaGrabPayload(mediaEl) {
    const directUrl = resolveMediaSource(mediaEl);
    const pageUrl = window.location.href;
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
      items.push({ url: resolved, filename, kind: classifyLinkKind(resolved, kindHint) });
    };

    if (typeof document.querySelectorAll !== "function") return items;

    for (const video of document.querySelectorAll("video")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
      const direct = resolveMediaSource(video);
      if (direct) pushItem(direct, "video", "");
    }
    for (const audio of document.querySelectorAll("audio")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
      const direct = resolveMediaSource(audio);
      if (direct) pushItem(direct, "audio", "");
    }
    for (const source of document.querySelectorAll("source[src]")) {
      if (items.length >= MAX_EXTRACTED_URLS) break;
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
    extractUrlsFromSelection,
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
