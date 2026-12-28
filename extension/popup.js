const PDM_APP_ID = "purrfect-download-manager";
const PDM_PROTOCOL_VERSION = 1;
const PDM_PORT_START = 6801;
const PDM_PORT_END = 6810;
const PDM_HEALTH_TIMEOUT_MS = 250;
const PDM_ACTION_TIMEOUT_MS = 2000;

const STORAGE_KEYS = {
  ENABLED: "pdm_enabled",
  PAIRING_TOKEN: "pairingToken",
  TOKEN_REJECTED: "pdm_token_rejected",
};

function isValidPdmHealth(data) {
  return Boolean(
    data &&
      typeof data === "object" &&
      data.app === PDM_APP_ID &&
      data.protocol === PDM_PROTOCOL_VERSION
  );
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function findActivePdmPort(token = "") {
  for (let port = PDM_PORT_START; port <= PDM_PORT_END; port++) {
    try {
      const res = await fetchWithTimeout(
        `http://127.0.0.1:${port}/health`,
        { method: "GET" },
        PDM_HEALTH_TIMEOUT_MS
      );
      if (!res.ok) continue;
      const data = await res.json();
      if (!isValidPdmHealth(data)) continue;

      let paired = Boolean(data.paired);
      if (token && !paired) {
        const authRes = await fetchWithTimeout(
          `http://127.0.0.1:${port}/health`,
          {
            method: "GET",
            headers: { "X-PDM-Token": token },
          },
          PDM_HEALTH_TIMEOUT_MS
        );
        if (authRes.ok) {
          const authData = await authRes.json();
          if (isValidPdmHealth(authData)) {
            paired = Boolean(authData.paired);
          }
        }
      }

      return { port, paired };
    } catch {
      // Ignore unreachable or non-JSON ports and continue scanning
    }
  }
  return null;
}

document.addEventListener("DOMContentLoaded", async () => {
  const statusDot = document.getElementById("status-dot");
  const statusText = document.getElementById("status-text");
  const toggleSwitch = document.getElementById("intercept-toggle");
  const openAppBtn = document.getElementById("open-app-btn");
  const tokenInput = document.getElementById("pairing-token-input");
  const saveTokenBtn = document.getElementById("save-token-btn");
  const clearTokenBtn = document.getElementById("clear-token-btn");
  const pairingFeedback = document.getElementById("pairing-feedback");

  let pairingToken = "";
  let tokenRejected = false;
  let isCheckingHealth = false;

  function setStatus(state, message) {
    statusDot.className = `status-indicator ${state}`;
    statusText.innerText = message;
    if (state === "online") {
      statusText.style.color = "#22c55e";
    } else if (state === "warning") {
      statusText.style.color = "#f59e0b";
    } else {
      statusText.style.color = "#ef4444";
    }
  }

  function setFeedback(message, isError = false) {
    pairingFeedback.innerText = message;
    pairingFeedback.className = isError
      ? "pairing-feedback error"
      : "pairing-feedback";
  }

  // Load persisted state
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.ENABLED,
    STORAGE_KEYS.PAIRING_TOKEN,
    STORAGE_KEYS.TOKEN_REJECTED,
  ]);
  toggleSwitch.checked = data[STORAGE_KEYS.ENABLED] !== false;
  pairingToken =
    typeof data[STORAGE_KEYS.PAIRING_TOKEN] === "string"
      ? data[STORAGE_KEYS.PAIRING_TOKEN].trim()
      : "";
  tokenRejected = Boolean(data[STORAGE_KEYS.TOKEN_REJECTED]);
  tokenInput.value = pairingToken;

  chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== "local") return;
    let shouldRecheck = false;
    if (changes[STORAGE_KEYS.TOKEN_REJECTED]) {
      tokenRejected = Boolean(changes[STORAGE_KEYS.TOKEN_REJECTED].newValue);
      shouldRecheck = true;
    }
    if (changes[STORAGE_KEYS.PAIRING_TOKEN]) {
      const next = changes[STORAGE_KEYS.PAIRING_TOKEN].newValue;
      pairingToken = typeof next === "string" ? next.trim() : "";
      if (document.activeElement !== tokenInput) {
        tokenInput.value = pairingToken;
      }
      shouldRecheck = true;
    }
    if (shouldRecheck) {
      checkHealth();
    }
  });

  // Handle toggle changes
  toggleSwitch.addEventListener("change", (e) => {
    chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: e.target.checked });
  });

  // Save pairing token
  saveTokenBtn.addEventListener("click", async () => {
    const trimmed = tokenInput.value.trim();
    if (!trimmed) {
      setFeedback("Enter a pairing token from PDM Settings.", true);
      tokenInput.focus();
      return;
    }
    pairingToken = trimmed;
    tokenRejected = false;
    await chrome.storage.local.set({
      [STORAGE_KEYS.PAIRING_TOKEN]: trimmed,
      [STORAGE_KEYS.TOKEN_REJECTED]: false,
    });
    setFeedback("Token saved.");
    checkHealth();
  });

  // Clear pairing token
  clearTokenBtn.addEventListener("click", async () => {
    pairingToken = "";
    tokenRejected = false;
    tokenInput.value = "";
    await chrome.storage.local.remove([
      STORAGE_KEYS.PAIRING_TOKEN,
      STORAGE_KEYS.TOKEN_REJECTED,
    ]);
    setFeedback("Token cleared.");
    checkHealth();
  });

  // Handle open app button without silently closing on offline/unpaired/rejected
  openAppBtn.addEventListener("click", async () => {
    const active = await findActivePdmPort(pairingToken);
    if (!active) {
      setStatus("offline", "PDM is Offline");
      setFeedback("Start the PDM desktop app and try again.", true);
      return;
    }

    if (!pairingToken) {
      setStatus("warning", "Unpaired — paste token from PDM Settings");
      setFeedback("Save a pairing token before opening PDM.", true);
      tokenInput.focus();
      return;
    }

    try {
      const res = await fetchWithTimeout(
        `http://127.0.0.1:${active.port}/show`,
        {
          method: "GET",
          headers: {
            "X-PDM-Client": "purrfect-extension",
            "X-PDM-Token": pairingToken,
          },
        },
        PDM_ACTION_TIMEOUT_MS
      );

      if (res.ok) {
        tokenRejected = false;
        await chrome.storage.local.set({ [STORAGE_KEYS.TOKEN_REJECTED]: false });
        window.close();
        return;
      }

      if (res.status === 401 || res.status === 403) {
        tokenRejected = true;
        await chrome.storage.local.set({ [STORAGE_KEYS.TOKEN_REJECTED]: true });
        setStatus("offline", "Token Rejected — update from PDM Settings");
        setFeedback("Pairing token rejected — update it from PDM Settings.", true);
        return;
      }

      setFeedback(`Could not open PDM (HTTP ${res.status}).`, true);
    } catch {
      setStatus("offline", "PDM is Offline");
      setFeedback("Lost connection to PDM. Please try again.", true);
    }
  });

  // Check connection to PDM with overlap guard
  async function checkHealth() {
    if (isCheckingHealth) return;
    isCheckingHealth = true;
    try {
      const active = await findActivePdmPort(pairingToken);
      if (!active) {
        setStatus("offline", "PDM is Offline");
        return;
      }

      if (!pairingToken) {
        setStatus("warning", "Unpaired — paste token from PDM Settings");
        return;
      }

      if (tokenRejected || !active.paired) {
        setStatus("offline", "Token Rejected — update from PDM Settings");
        return;
      }

      setStatus("online", "Connected & Paired");
    } finally {
      isCheckingHealth = false;
    }
  }

  // Initial check and poll every 3 seconds while popup is open
  checkHealth();
  setInterval(checkHealth, 3000);
});
