// content-grabber.js - Selection URL extraction, media source resolution, and live DOM link scanning.
(function initPdmContentGrabber(global) {
  const { resolveHttpUrl, extractFilenameFromUrl } = global.__pdmContent;

  const MAX_EXTRACTED_URLS = 100;
  const MAX_MUTED_HOSTS = 200;
  const MIN_VIDEO_WIDTH = 160;
  const MIN_VIDEO_HEIGHT = 100;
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
    if (directUrl) {
      return {
        type: "GRAB_MEDIA",
        url: directUrl,
        pageUrl,
        referrer: pageUrl,
        filename: extractFilenameFromUrl(directUrl) || "",
      };
    }
    // blob:, data:, mediastream:, or empty MSE stream → hand off pageUrl for yt-dlp
    return { type: "GRAB_MEDIA", url: pageUrl, pageUrl, referrer: pageUrl, filename: "" };
  }

  function isEligibleMediaElement(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag !== "video" && tag !== "audio") return false;
    if (typeof el.getBoundingClientRect !== "function") return false;
    const rect = el.getBoundingClientRect();
    return tag === "video"
      ? rect.width >= MIN_VIDEO_WIDTH && rect.height >= MIN_VIDEO_HEIGHT
      : rect.width > 0 && rect.height > 0;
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
    isEligibleMediaElement,
    scanPageLinks,
  });
})(globalThis);
