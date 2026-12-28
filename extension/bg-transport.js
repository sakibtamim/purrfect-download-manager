// bg-transport.js - Native Messaging transport and gated legacy HTTP bridge fallback.
(function initPdmBgTransport(global) {
  const PDM_APP_ID = "purrfect-download-manager";
  const PDM_NATIVE_HOST = "com.purrfectsoftwareltd.pdm";
  const PDM_NATIVE_PROTOCOL_VERSION = 2;
  const PDM_LEGACY_PROTOCOL_VERSION = 1;
  const PDM_PORT_START = 6801;
  const PDM_PORT_END = 6810;
  const PDM_HEALTH_TIMEOUT_MS = 250;
  const PDM_REQUEST_TIMEOUT_MS = 2000;
  const PDM_NATIVE_TIMEOUT_MS = 4000;

  const STORAGE_KEYS = {
    ENABLED: "pdm_enabled",
    FLOATING_CHIP_ENABLED: "floatingChipEnabled",
    MEDIA_OVERLAY_ENABLED: "mediaOverlayEnabled",
    MUTED_HOSTS: "mutedHosts",
    PAIRING_TOKEN: "pairingToken",
    LEGACY_FALLBACK_ENABLED: "legacyFallbackEnabled",
    TOKEN_REJECTED: "pdm_token_rejected",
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

  function isValidLegacyHealth(data) {
    return Boolean(
      data &&
        typeof data === "object" &&
        data.app === PDM_APP_ID &&
        (data.protocol === PDM_LEGACY_PROTOCOL_VERSION ||
          data.protocol === PDM_NATIVE_PROTOCOL_VERSION)
    );
  }

  function sendNative(payload, timeoutMs = PDM_NATIVE_TIMEOUT_MS) {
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

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function findActivePdmPort(token) {
    for (let port = PDM_PORT_START; port <= PDM_PORT_END; port++) {
      try {
        const response = await fetchWithTimeout(
          `http://127.0.0.1:${port}/health`,
          { method: "GET" },
          PDM_HEALTH_TIMEOUT_MS
        );
        if (!response.ok) continue;
        const data = await response.json();
        if (!isValidLegacyHealth(data)) continue;

        let paired = Boolean(data.paired);
        if (token && !paired) {
          const authResponse = await fetchWithTimeout(
            `http://127.0.0.1:${port}/health`,
            { method: "GET", headers: { "X-PDM-Token": token } },
            PDM_HEALTH_TIMEOUT_MS
          );
          if (authResponse.ok) {
            const authData = await authResponse.json();
            if (isValidLegacyHealth(authData)) paired = Boolean(authData.paired);
          }
        }

        return { port, paired };
      } catch {
        // Ignore unreachable or non-JSON ports and continue scanning
      }
    }
    return null;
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

  async function postLegacyJson(port, path, body, token, onTokenRejected) {
    try {
      const response = await fetchWithTimeout(
        `http://127.0.0.1:${port}${path}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-PDM-Client": "purrfect-extension",
            "X-PDM-Token": token,
          },
          body: JSON.stringify(body),
        },
        PDM_REQUEST_TIMEOUT_MS
      );

      if (response.ok) {
        let data = {};
        try {
          data = await response.json();
        } catch {
          // empty JSON body allowed on 2xx
        }
        onTokenRejected(false);
        return { ok: true, transport: "legacy-http", port, data };
      }

      if (response.status === 401 || response.status === 403) {
        onTokenRejected(true);
        return {
          ok: false,
          reason: "unauthorized",
          status: response.status,
          transport: "legacy-http",
          port,
        };
      }

      return {
        ok: false,
        reason: "error",
        status: response.status,
        transport: "legacy-http",
        port,
      };
    } catch (err) {
      console.error(`Error posting to legacy PDM endpoint ${path}:`, err);
      return { ok: false, reason: "offline", transport: "legacy-http", port };
    }
  }

  async function getLegacyShow(port, token, onTokenRejected) {
    try {
      const res = await fetchWithTimeout(
        `http://127.0.0.1:${port}/show`,
        {
          method: "GET",
          headers: {
            "X-PDM-Client": "purrfect-extension",
            "X-PDM-Token": token,
          },
        },
        PDM_REQUEST_TIMEOUT_MS
      );

      if (res.ok) {
        onTokenRejected(false);
        return { ok: true, transport: "legacy-http", port };
      }
      if (res.status === 401 || res.status === 403) {
        onTokenRejected(true);
        return {
          ok: false,
          reason: "unauthorized",
          status: res.status,
          transport: "legacy-http",
        };
      }
      return { ok: false, reason: "error", status: res.status, transport: "legacy-http" };
    } catch {
      return { ok: false, reason: "offline", transport: "legacy-http" };
    }
  }

  global.__pdmBg = Object.assign(global.__pdmBg || {}, {
    STORAGE_KEYS,
    isValidNativeHealth,
    sendNative,
    findActivePdmPort,
    getUserAgent,
    buildDownloadPayload,
    postLegacyJson,
    getLegacyShow,
  });
})(globalThis);
