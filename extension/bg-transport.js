// bg-transport.js - Native Messaging transport for Purrfect Download Manager.
(function initPdmBgTransport(global) {
  const PDM_APP_ID = "purrfect-download-manager";
  const PDM_NATIVE_HOST = "com.purrfectsoftwareltd.pdm";
  const PDM_NATIVE_PROTOCOL_VERSION = 2;
  const PDM_NATIVE_TIMEOUT_MS = 4000;

  const STORAGE_KEYS = {
    ENABLED: "pdm_enabled",
    FLOATING_CHIP_ENABLED: "floatingChipEnabled",
    MEDIA_OVERLAY_ENABLED: "mediaOverlayEnabled",
    MUTED_HOSTS: "mutedHosts",
  };

  function isValidNativeHealth(data) {
    return Boolean(
      data &&
        typeof data === "object" &&
        data.ok === true &&
        data.app === PDM_APP_ID &&
        data.protocol === PDM_NATIVE_PROTOCOL_VERSION
    );
  }

  function sendNativeMessage(payload, timeoutMs = PDM_NATIVE_TIMEOUT_MS) {
    return new Promise((resolve) => {
      if (
        typeof chrome === "undefined" ||
        !chrome.runtime ||
        typeof chrome.runtime.sendNativeMessage !== "function"
      ) {
        resolve({ ok: false, nativeError: true, error: "Native Messaging API unavailable" });
        return;
      }

      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, nativeError: true, error: "Native Messaging host timed out" });
      }, timeoutMs);

      try {
        const maybePromise = chrome.runtime.sendNativeMessage(
          PDM_NATIVE_HOST,
          payload,
          (response) => {
            const lastError = chrome.runtime.lastError;
            if (lastError) {
              finish({
                ok: false,
                nativeError: true,
                error: lastError.message || "Native Messaging error",
              });
              return;
            }
            if (!response || typeof response !== "object") {
              finish({
                ok: false,
                nativeError: true,
                error: "Empty Native Messaging response",
              });
              return;
            }
            finish(response);
          }
        );

        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(
            (response) => {
              if (!response || typeof response !== "object") {
                finish({
                  ok: false,
                  nativeError: true,
                  error: "Empty Native Messaging response",
                });
                return;
              }
              finish(response);
            },
            (err) => {
              finish({
                ok: false,
                nativeError: true,
                error: err?.message || "Native Messaging error",
              });
            }
          );
        }
      } catch (err) {
        finish({
          ok: false,
          nativeError: true,
          error: err?.message || "Native Messaging invocation failed",
        });
      }
    });
  }

  function normalizeNativeError(res, fallbackError, offlineError = "PDM is offline.") {
    if (res && !res.nativeError) {
      return {
        ok: false,
        reason: res.reason || "error",
        ...(res.status !== undefined ? { status: res.status } : {}),
        error: res.error || fallbackError,
        transport: "native",
      };
    }
    return {
      ok: false,
      reason: "offline",
      error: res?.error || offlineError,
      transport: "native",
    };
  }

  async function probeNativeHealth() {
    const nativeHealth = await sendNativeMessage({ type: "health" });
    if (isValidNativeHealth(nativeHealth)) {
      return {
        available: true,
        running: Boolean(nativeHealth.running),
        protocol: nativeHealth.protocol,
      };
    }
    return {
      available: false,
      running: false,
      error: nativeHealth?.error || "Native Messaging host unavailable",
    };
  }

  async function sendNativeDownload(payload) {
    const res = await sendNativeMessage({ type: "download", ...payload });
    if (res && res.ok === true) {
      return { ok: true, transport: "native" };
    }
    return normalizeNativeError(
      res,
      "PDM rejected download request.",
      "PDM desktop app is unreachable."
    );
  }

  async function sendNativeBatch(body, fallbackCount = 0) {
    const res = await sendNativeMessage({ type: "download_batch", ...body });
    if (res && res.ok === true) {
      return {
        ok: true,
        transport: "native",
        count: typeof res.count === "number" ? res.count : fallbackCount,
      };
    }
    return normalizeNativeError(res, "PDM rejected batch download.");
  }

  async function sendNativeGrabMedia(body) {
    const res = await sendNativeMessage({ type: "grab_media", ...body });
    if (res && res.ok === true) {
      return { ok: true, transport: "native" };
    }
    return normalizeNativeError(res, "PDM rejected media grab.");
  }

  async function sendNativeShow() {
    const res = await sendNativeMessage({ type: "show" });
    if (res && res.ok === true) {
      return { ok: true, transport: "native" };
    }
    return normalizeNativeError(res, "Could not open PDM.");
  }

  function getUserAgent() {
    return typeof navigator !== "undefined" && navigator.userAgent
      ? navigator.userAgent
      : "";
  }

  function buildDownloadPayload({ url, referrer, cookies, filename, fileSize, checksum }) {
    const { isHttpUrl } = global.__pdmBg;
    const payload = {
      url,
      referrer: isHttpUrl(referrer) ? referrer : "",
      cookies: cookies || "",
      userAgent: getUserAgent(),
      filename: filename || "",
      fileSize: fileSize || 0,
    };
    if (checksum) payload.checksum = checksum;
    return payload;
  }

  global.__pdmBg = Object.assign(global.__pdmBg || {}, {
    STORAGE_KEYS,
    PDM_NATIVE_HOST,
    isValidNativeHealth,
    sendNativeMessage,
    probeNativeHealth,
    sendNativeDownload,
    sendNativeBatch,
    sendNativeGrabMedia,
    sendNativeShow,
    getUserAgent,
    buildDownloadPayload,
  });
})(globalThis);
