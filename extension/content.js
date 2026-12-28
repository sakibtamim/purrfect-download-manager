// content.js - Purrfect Download Manager Hash Sniffer
// Strategy: Deterministic DOM matching, click-time detection, and bounded same-origin checksum parsing.

// Labeled hashes: e.g. "sha256:abc123" or "SHA-256 = abc..."
const LABELED_REGEX = /(md5|sha[\-\s]?1|sha[\-\s]?224|sha[\-\s]?256|sha[\-\s]?384|sha[\-\s]?512)[\s\:\=\-]+([a-fA-F0-9]{32,128})\b/gi;
// Raw hashes: fallback for unlabeled hex digests
const RAW_HEX_REGEX = /\b([a-fA-F0-9]{32,128})\b/g;

const EXPECTED_HEX_LENGTH = {
  md5: 32,
  sha1: 40,
  sha224: 56,
  sha256: 64,
  sha384: 96,
  sha512: 128,
};

const MAX_CHECKSUM_FILE_BYTES = 256 * 1024; // 256 KiB strict stream cap
const MAX_CHECKSUM_FETCHES_PER_PAGE = 5;
const CHECKSUM_FETCH_TIMEOUT_MS = 5000;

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

const STRENGTH_ORDER = ["sha512", "sha384", "sha256", "sha224", "sha1", "md5"];

function selectStrongest(hashes) {
  if (hashes.length === 0) return null;
  if (hashes.length === 1) return hashes[0];
  return hashes.sort(
    (a, b) => STRENGTH_ORDER.indexOf(a.algorithm) - STRENGTH_ORDER.indexOf(b.algorithm)
  )[0];
}

/**
 * Returns ALL hashes found in text, with labeled ones prioritized.
 */
function extractHashesFromText(text) {
  if (!text) return [];
  const results = [];

  // 1. Labeled
  LABELED_REGEX.lastIndex = 0;
  let match;
  while ((match = LABELED_REGEX.exec(text)) !== null) {
    const algo = normalizeAlgorithm(match[1]);
    if (algo && match[2].length === EXPECTED_HEX_LENGTH[algo]) {
      results.push({
        algorithm: algo,
        digest: match[2].toLowerCase(),
        source: "labeled",
      });
    }
  }

  // 2. Raw fallback (only if no labeled found)
  if (results.length === 0) {
    RAW_HEX_REGEX.lastIndex = 0;
    while ((match = RAW_HEX_REGEX.exec(text)) !== null) {
      const algo = inferAlgorithmFromLength(match[1].length);
      if (algo) {
        results.push({
          algorithm: algo,
          digest: match[1].toLowerCase(),
          source: "raw-length",
        });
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

function verifyFilenameAssociation(containerText, linkFilename) {
  if (!linkFilename) return true;
  return containerText.toLowerCase().includes(linkFilename.toLowerCase());
}

/**
 * Deterministic rules to find a checksum for a clicked link.
 */
function findChecksumForLink(link) {
  const linkFilename = link.href ? extractFilenameFromUrl(link.href) : null;

  // Rule 1: Same table row
  const row = link.closest("tr");
  if (row) {
    const hashes = extractHashesFromText(row.textContent);
    if (hashes.length > 0) return selectStrongest(hashes);
  }

  // Rule 2: Same list item
  const li = link.closest("li");
  if (li) {
    const hashes = extractHashesFromText(li.textContent);
    if (hashes.length > 0) return selectStrongest(hashes);
  }

  // Rule 3: Hash explicitly references filename in same semantic container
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

  // Rule 4: No match. Don't guess wildly.
  return null;
}

function isHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl, window.location.href);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sendHash(url, checksum, filename) {
  if (!isHttpUrl(url) || !checksum) return;
  try {
    const message = {
      type: "HASH_FOUND",
      url,
      checksum,
    };
    if (filename && typeof filename === "string") {
      message.filename = filename;
    }
    chrome.runtime.sendMessage(message);
  } catch {
    // Extension context may be invalidated
  }
}

// --- Checksum File Parsing ---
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

  // Fallback when ReadableStream body is unavailable
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return null;
  }
  return text;
}

async function fetchAndParseChecksumFile(parsedUrl) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CHECKSUM_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(parsedUrl.href, {
      method: "GET",
      credentials: "same-origin",
      signal: controller.signal,
    });
    if (!response.ok) return;

    // Ensure any redirect remained same-origin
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
      if (Number.isFinite(parsedLen) && parsedLen > MAX_CHECKSUM_FILE_BYTES) {
        return;
      }
    }

    const text = await readResponseTextWithCap(response, MAX_CHECKSUM_FILE_BYTES);
    if (!text) return;

    const lines = text.trim().split("\n");

    const filenameMatch = parsedUrl.pathname.match(
      /(sha1|sha224|sha256|sha384|sha512|md5)/i
    );
    const defaultAlgo = filenameMatch ? normalizeAlgorithm(filenameMatch[1]) : "sha256";

    let targetFilename = extractFilenameFromUrl(parsedUrl.href);
    if (targetFilename && targetFilename.includes(".")) {
      targetFilename = targetFilename.replace(/\.(sha\d+|md5|sum|txt|sig)$/i, "");
    }

    lines.forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      // 1. Standard format: "hash *filename" or "hash  filename"
      let match = trimmed.match(/^([a-fA-F0-9]{32,128})\s+\*?(.+)$/);
      if (match) {
        const digest = match[1].toLowerCase();
        const filename = match[2].trim().split(/[/\\]/).pop();
        const algo = inferAlgorithmFromLength(digest.length) || defaultAlgo;
        if (algo && filename) {
          sendHash(
            parsedUrl.href,
            {
              algorithm: algo,
              digest,
              source: "checksum-file",
            },
            filename
          );
        }
        return;
      }

      // 2. Raw hash format: just a hash on a line
      match = trimmed.match(/^([a-fA-F0-9]{32,128})$/);
      if (match && targetFilename && !/^(sha|md5|checksum)/i.test(targetFilename)) {
        const digest = match[1].toLowerCase();
        const algo = inferAlgorithmFromLength(digest.length) || defaultAlgo;
        if (algo) {
          sendHash(
            parsedUrl.href,
            {
              algorithm: algo,
              digest,
              source: "checksum-file",
            },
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
  if (!document.body) return;
  if (checksumFetchCount >= MAX_CHECKSUM_FETCHES_PER_PAGE) {
    if (observerRef) observerRef.disconnect();
    return;
  }

  const links = document.querySelectorAll("a[href]");
  for (const link of links) {
    if (checksumFetchCount >= MAX_CHECKSUM_FETCHES_PER_PAGE) {
      if (observerRef) observerRef.disconnect();
      break;
    }
    if (link.hidden || link.getAttribute("aria-hidden") === "true") continue;

    const parsedUrl = isSameOriginChecksumUrl(link.href);
    if (!parsedUrl) continue;

    const dedupeKey = `${parsedUrl.origin}${parsedUrl.pathname}`;
    if (fetchedChecksumUrls.has(dedupeKey) || link.dataset.pdmChecksumFetched) {
      continue;
    }

    fetchedChecksumUrls.add(dedupeKey);
    link.dataset.pdmChecksumFetched = "true";
    checksumFetchCount += 1;
    fetchAndParseChecksumFile(parsedUrl);
  }
}

// --- Global Page Scanning for Auto-Downloads ---
function scanPageForRawHashes() {
  if (!document.body) return;
  const text = document.body.textContent;
  if (!text || text.length > 100000) return;

  const allHashes = extractHashesFromText(text);
  if (allHashes.length === 0) return;

  const uniqueDigests = new Set(allHashes.map((h) => h.digest));
  if (uniqueDigests.size <= 3) {
    sendHash(window.location.href, selectStrongest(allHashes));
  }
}

// --- Click-time detection (catches dynamic/SPA pages) ---
document.addEventListener(
  "click",
  (event) => {
    if (!event.target || typeof event.target.closest !== "function") return;
    const link = event.target.closest("a[href]");
    const button = event.target.closest("button");
    const clickable = link || button;
    if (!clickable) return;

    const checksum = findChecksumForLink(clickable);
    if (!checksum) return;

    if (link && link.href && isHttpUrl(link.href)) {
      sendHash(link.href, checksum);
      return;
    }

    sendHash(window.location.href, checksum);
  },
  true
);

// --- Proactive scanning for Checksum files ---
let scanTimeout = null;
const observer = new MutationObserver(() => {
  if (checksumFetchCount >= MAX_CHECKSUM_FETCHES_PER_PAGE) {
    observer.disconnect();
    return;
  }
  if (scanTimeout) clearTimeout(scanTimeout);
  scanTimeout = setTimeout(() => scanForChecksumFiles(observer), 1000);
});

scanForChecksumFiles(observer);
scanPageForRawHashes();
setTimeout(() => {
  scanForChecksumFiles(observer);
  scanPageForRawHashes();
}, 3000);

if (document.body && checksumFetchCount < MAX_CHECKSUM_FETCHES_PER_PAGE) {
  observer.observe(document.body, { childList: true, subtree: true });
}
