// content-checksums.js - Hardened hash sniffer & bounded same-origin checksum file parser.
(function initPdmContentChecksums(global) {
  if (global.__pdmContentChecksumsLoaded) return;
  global.__pdmContentChecksumsLoaded = true;

  const LABELED_REGEX = /(md5|sha[\-\s]?1|sha[\-\s]?224|sha[\-\s]?256|sha[\-\s]?384|sha[\-\s]?512)[\s\:\=\-]+([a-fA-F0-9]{32,128})\b/gi;
  const RAW_HEX_REGEX = /\b([a-fA-F0-9]{32,128})\b/g;

  const EXPECTED_HEX_LENGTH = {
    md5: 32,
    sha1: 40,
    sha224: 56,
    sha256: 64,
    sha384: 96,
    sha512: 128,
  };
  const STRENGTH_ORDER = ["sha512", "sha384", "sha256", "sha224", "sha1", "md5"];

  const MAX_CHECKSUM_FILE_BYTES = 256 * 1024;
  const MAX_CHECKSUM_FETCHES_PER_PAGE = 5;
  const CHECKSUM_FETCH_TIMEOUT_MS = 5000;

  const CHECKSUM_FILE_PATTERNS = [
    /SHA224SUMS$/i,
    /SHA256SUMS$/i,
    /SHA384SUMS$/i,
    /SHA512SUMS$/i,
    /CHECKSUMS$/i,
    /checksums\.txt$/i,
    /md5sums$/i,
    /\.sha224$/i,
    /\.sha256$/i,
    /\.sha384$/i,
    /\.sha512$/i,
    /\.md5$/i,
    /\.sha1$/i,
  ];

  const fetchedChecksumUrls = new Set();
  let checksumFetchCount = 0;

  function normalizeAlgorithm(label) {
    const normalized = label.toLowerCase().replace(/[\s\-_]/g, "");
    return Object.prototype.hasOwnProperty.call(EXPECTED_HEX_LENGTH, normalized)
      ? normalized
      : null;
  }

  function inferAlgorithmFromLength(length) {
    switch (length) {
      case 32: return "md5";
      case 40: return "sha1";
      case 56: return "sha224";
      case 64: return "sha256";
      case 96: return "sha384";
      case 128: return "sha512";
      default: return null;
    }
  }

  function selectStrongest(hashes) {
    if (hashes.length === 0) return null;
    if (hashes.length === 1) return hashes[0];
    return hashes.sort(
      (a, b) => STRENGTH_ORDER.indexOf(a.algorithm) - STRENGTH_ORDER.indexOf(b.algorithm)
    )[0];
  }

  function extractHashesFromText(text) {
    if (!text) return [];
    const results = [];

    LABELED_REGEX.lastIndex = 0;
    let match;
    while ((match = LABELED_REGEX.exec(text)) !== null) {
      const algo = normalizeAlgorithm(match[1]);
      if (algo && match[2].length === EXPECTED_HEX_LENGTH[algo]) {
        results.push({ algorithm: algo, digest: match[2].toLowerCase(), source: "labeled" });
      }
    }

    if (results.length === 0) {
      RAW_HEX_REGEX.lastIndex = 0;
      while ((match = RAW_HEX_REGEX.exec(text)) !== null) {
        const algo = inferAlgorithmFromLength(match[1].length);
        if (algo) {
          results.push({ algorithm: algo, digest: match[1].toLowerCase(), source: "raw-length" });
        }
      }
    }

    return results;
  }

  function extractFilenameFromUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
      const parsed = new URL(rawUrl, window.location.href);
      const segment = parsed.pathname.split("/").pop() || "";
      try {
        return decodeURIComponent(segment) || null;
      } catch {
        return segment || null;
      }
    } catch {
      const withoutFragment = rawUrl.split("#")[0].split("?")[0];
      return withoutFragment.split("/").pop() || null;
    }
  }

  function resolveHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("javascript:") ||
      lower.startsWith("mailto:") ||
      lower.startsWith("blob:") ||
      lower.startsWith("data:") ||
      lower.startsWith("mediastream:")
    ) {
      return null;
    }
    try {
      const parsed = new URL(trimmed, window.location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  function isHttpUrl(rawUrl) {
    return resolveHttpUrl(rawUrl) !== null;
  }

  function verifyFilenameAssociation(containerText, linkFilename) {
    if (!linkFilename) return true;
    return containerText.toLowerCase().includes(linkFilename.toLowerCase());
  }

  function findChecksumForLink(link) {
    const linkFilename = link.href ? extractFilenameFromUrl(link.href) : null;

    const row = link.closest("tr");
    if (row) {
      const hashes = extractHashesFromText(row.textContent);
      if (hashes.length > 0) return selectStrongest(hashes);
    }

    const li = link.closest("li");
    if (li) {
      const hashes = extractHashesFromText(li.textContent);
      if (hashes.length > 0) return selectStrongest(hashes);
    }

    const container = link.closest(
      '[class*="card"], [class*="artifact"], [class*="release"], ' +
        '[class*="asset"], [class*="download"], [class*="item"]'
    );
    if (container) {
      const hashes = extractHashesFromText(container.textContent);
      if (hashes.length === 1) return hashes[0];
      if (hashes.length > 1 && verifyFilenameAssociation(container.textContent, linkFilename)) {
        return selectStrongest(hashes);
      }
    }

    return null;
  }

  function sendHash(url, checksum, filename) {
    if (!isHttpUrl(url) || !checksum) return;
    try {
      const message = { type: "HASH_FOUND", url, checksum };
      if (filename && typeof filename === "string") message.filename = filename;
      chrome.runtime.sendMessage(message);
    } catch {
      // Extension context may be invalidated
    }
  }

  function isSameOriginChecksumUrl(rawHref) {
    if (!rawHref || typeof rawHref !== "string") return null;
    try {
      const parsed = new URL(rawHref, window.location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.origin !== window.location.origin) return null;
      const filename = parsed.pathname.split("/").pop() || "";
      if (!CHECKSUM_FILE_PATTERNS.some((p) => p.test(filename))) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function readResponseTextWithCap(response, maxBytes) {
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel("Checksum file exceeded byte cap");
              return null;
            }
            chunks.push(value);
          }
        }
      } catch {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return null;
      }

      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder("utf-8", { fatal: false }).decode(merged);
    }

    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) return null;
    return text;
  }

  const ALLOWED_CONTENT_TYPES = new Set(["text/plain", "application/octet-stream"]);
  const MAX_CHECKSUM_DOM_SCANS = 20;
  let checksumDomScanCount = 0;

  function isTopFrame() {
    try {
      return typeof window !== "undefined" && window.top === window;
    } catch {
      return false;
    }
  }

  function isLinkVisible(el) {
    if (!el) return false;
    if (el.hidden) return false;
    if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (typeof el.checkVisibility === "function") {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch {
        // ignore unsupported option errors
      }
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
        const style = window.getComputedStyle(el);
        if (style) {
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            parseFloat(style.opacity) === 0
          ) {
            return false;
          }
        }
      } catch {
        // ignore
      }
    }
    if (typeof el.getBoundingClientRect === "function") {
      try {
        const rect = el.getBoundingClientRect();
        if (
          rect &&
          typeof rect.width === "number" &&
          typeof rect.height === "number" &&
          rect.width <= 0 &&
          rect.height <= 0
        ) {
          return false;
        }
      } catch {
        // ignore
      }
    }
    return true;
  }

  async function fetchAndParseChecksumFile(parsedUrl) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CHECKSUM_FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(parsedUrl.href, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) return;

      const rawContentType = response.headers?.get("content-type") || "";
      const contentType = rawContentType.split(";")[0].trim().toLowerCase();
      if (!ALLOWED_CONTENT_TYPES.has(contentType)) return;

      if (response.url) {
        const finalUrl = new URL(response.url);
        if (
          (finalUrl.protocol !== "http:" && finalUrl.protocol !== "https:") ||
          finalUrl.origin !== window.location.origin
        ) {
          return;
        }
      }

      const contentLength = response.headers.get("content-length");
      if (contentLength) {
        const parsedLen = parseInt(contentLength, 10);
        if (Number.isFinite(parsedLen) && parsedLen > MAX_CHECKSUM_FILE_BYTES) return;
      }

      const text = await readResponseTextWithCap(response, MAX_CHECKSUM_FILE_BYTES);
      if (!text) return;

      const lines = text.trim().split("\n");
      const filenameMatch = parsedUrl.pathname.match(/(sha1|sha224|sha256|sha384|sha512|md5)/i);
      const defaultAlgo = filenameMatch ? normalizeAlgorithm(filenameMatch[1]) : "sha256";

      let targetFilename = extractFilenameFromUrl(parsedUrl.href);
      if (targetFilename && targetFilename.includes(".")) {
        targetFilename = targetFilename.replace(/\.(sha\d+|md5|sum|txt|sig)$/i, "");
      }

      lines.forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let match = trimmed.match(/^([a-fA-F0-9]{32,128})\s+\*?(.+)$/);
        if (match) {
          const digest = match[1].toLowerCase();
          const filename = match[2].trim().split(/[/\\]/).pop();
          const algo = inferAlgorithmFromLength(digest.length) || defaultAlgo;
          if (algo && filename) {
            sendHash(parsedUrl.href, { algorithm: algo, digest, source: "checksum-file" }, filename);
          }
          return;
        }

        match = trimmed.match(/^([a-fA-F0-9]{32,128})$/);
        if (match && targetFilename && !/^(sha|md5|checksum)/i.test(targetFilename)) {
          const digest = match[1].toLowerCase();
          const algo = inferAlgorithmFromLength(digest.length) || defaultAlgo;
          if (algo) {
            sendHash(
              parsedUrl.href,
              { algorithm: algo, digest, source: "checksum-file" },
              targetFilename
            );
          }
        }
      });
    } catch (err) {
      console.warn("Failed to fetch checksum file:", err);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  function scanForChecksumFiles(observerRef) {
    if (!isTopFrame()) return;
    if (!document.body) return;
    if (
      checksumFetchCount >= MAX_CHECKSUM_FETCHES_PER_PAGE ||
      checksumDomScanCount >= MAX_CHECKSUM_DOM_SCANS
    ) {
      if (observerRef) observerRef.disconnect();
      return;
    }
    checksumDomScanCount += 1;

    const links = document.querySelectorAll("a[href]");
    for (const link of links) {
      if (checksumFetchCount >= MAX_CHECKSUM_FETCHES_PER_PAGE) {
        if (observerRef) observerRef.disconnect();
        break;
      }
      if (!isLinkVisible(link)) continue;

      const parsedUrl = isSameOriginChecksumUrl(link.href);
      if (!parsedUrl) continue;

      const dedupeKey = `${parsedUrl.origin}${parsedUrl.pathname}`;
      if (fetchedChecksumUrls.has(dedupeKey) || link.dataset.pdmChecksumFetched) continue;

      fetchedChecksumUrls.add(dedupeKey);
      link.dataset.pdmChecksumFetched = "true";
      checksumFetchCount += 1;
      fetchAndParseChecksumFile(parsedUrl);
    }
  }

  const MAX_RAW_HASH_SCAN_CHARS = 100000;

  function readBodyTextCapped(root, maxChars) {
    if (
      typeof document !== "undefined" &&
      typeof document.createTreeWalker === "function" &&
      typeof NodeFilter !== "undefined"
    ) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const parts = [];
      let totalChars = 0;
      let node;
      while ((node = walker.nextNode())) {
        const value = node.nodeValue;
        if (!value) continue;
        totalChars += value.length;
        if (totalChars > maxChars) {
          return null;
        }
        parts.push(value);
      }
      return totalChars > 0 ? parts.join("") : "";
    }
    const text = root.textContent;
    if (!text || text.length > maxChars) return null;
    return text;
  }

  function scanPageForRawHashes() {
    if (!isTopFrame()) return;
    if (!document.body) return;
    const text = readBodyTextCapped(document.body, MAX_RAW_HASH_SCAN_CHARS);
    if (!text) return;

    const allHashes = extractHashesFromText(text);
    if (allHashes.length === 0) return;

    const uniqueDigests = new Set(allHashes.map((h) => h.digest));
    if (uniqueDigests.size <= 3) {
      sendHash(window.location.href, selectStrongest(allHashes));
    }
  }

  global.__pdmContent = Object.assign(global.__pdmContent || {}, {
    MAX_CHECKSUM_FETCHES_PER_PAGE,
    MAX_CHECKSUM_DOM_SCANS,
    getChecksumFetchCount: () => checksumFetchCount,
    getChecksumDomScanCount: () => checksumDomScanCount,
    extractFilenameFromUrl,
    resolveHttpUrl,
    isHttpUrl,
    isElementVisible: isLinkVisible,
    findChecksumForLink,
    sendHash,
    scanForChecksumFiles,
    scanPageForRawHashes,
  });
})(globalThis);
