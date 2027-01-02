import { describe, expect, it } from "vitest";
import {
  formatBinarySourceLabel,
  formatDiagnosticsBundle,
  formatInvokeError,
  getMissingBinaryHint,
  getYtdlpDiagnostic,
  isSafePdmReleaseUrl,
  type DiagnosticsReport,
} from "./diagnostics";

const sampleReport: DiagnosticsReport = {
  appVersion: "0.1.2",
  platform: "linux",
  arch: "x86_64",
  aria2Port: 6800,
  binaries: [
    { name: "aria2c", source: "system", version: "1.37.0", path: "/usr/bin/aria2c" },
    { name: "yt-dlp", source: "system", version: "2025.01.26", path: "/usr/bin/yt-dlp" },
    { name: "ffmpeg", source: "bundled", version: "7.1", path: "/opt/pdm/pdm-ffmpeg" },
    { name: "node", source: "missing" },
  ],
  nativeMessaging: {
    registered: true,
    hostName: "com.purrfect.dm",
    manifestCount: 2,
    extraOriginCount: 0,
  },
  ytdlpManagedOverride: { active: false },
  logs: [
    {
      timestamp: "2026-12-30T10:00:00Z",
      level: "info",
      target: "aria2",
      message: "Starting aria2 daemon (system binary) on port 6800",
    },
  ],
};

describe("diagnostics helpers", () => {
  it("formats binary source labels", () => {
    expect(formatBinarySourceLabel("managed")).toBe("Managed");
    expect(formatBinarySourceLabel("bundled")).toBe("Bundled");
    expect(formatBinarySourceLabel("system")).toBe("System");
    expect(formatBinarySourceLabel("missing")).toBe("Missing");
  });

  it("validates safe PDM GitHub release URLs", () => {
    expect(
      isSafePdmReleaseUrl(
        "https://github.com/sakibtamim/purrfect-download-manager/releases/tag/v0.2.0"
      )
    ).toBe(true);
    expect(
      isSafePdmReleaseUrl(
        "http://github.com/sakibtamim/purrfect-download-manager/releases/tag/v0.2.0"
      )
    ).toBe(false);
    expect(
      isSafePdmReleaseUrl("https://evil.example.com/sakibtamim/purrfect-download-manager/")
    ).toBe(false);
  });

  it("extracts yt-dlp entry and formats bundle JSON without secrets", () => {
    expect(getYtdlpDiagnostic(sampleReport)?.source).toBe("system");
    const json = formatDiagnosticsBundle(sampleReport);
    const parsed = JSON.parse(json) as DiagnosticsReport;
    expect(parsed.appVersion).toBe("0.1.2");
    expect(parsed.aria2Port).toBe(6800);
    expect(parsed.logs).toHaveLength(1);
    expect(json).not.toContain("secret");
  });

  it("formats Tauri invoke errors from strings, Error instances, and fallbacks", () => {
    expect(formatInvokeError("  Blocked redirect outside allowed host  ", "fallback")).toBe(
      "Blocked redirect outside allowed host"
    );
    expect(formatInvokeError("   ", "fallback")).toBe("fallback");
    expect(formatInvokeError(new Error("Network error"), "fallback")).toBe(
      "Network error"
    );
    expect(formatInvokeError(new Error("   "), "fallback")).toBe("fallback");
    expect(formatInvokeError(null, "fallback")).toBe("fallback");
    expect(formatInvokeError({ code: 500 }, "fallback")).toBe("fallback");
  });

  it("returns concise Linux install hints for known missing companion binaries", () => {
    expect(getMissingBinaryHint("aria2c", "linux")).toBe(
      "Install aria2 via apt, dnf, or pacman."
    );
    expect(getMissingBinaryHint("aria2", "Linux")).toBe(
      "Install aria2 via apt, dnf, or pacman."
    );
    expect(getMissingBinaryHint("yt-dlp", "linux")).toBe(
      "Install yt-dlp via apt, dnf, or pacman."
    );
    expect(getMissingBinaryHint("ffmpeg", "linux")).toBe(
      "Install ffmpeg via apt, dnf, or pacman."
    );
    expect(getMissingBinaryHint("node", "linux")).toBe(
      "Install nodejs via apt, dnf, or pacman."
    );
    expect(getMissingBinaryHint("deno", "linux")).toBeNull();
    expect(getMissingBinaryHint("unknown-tool", "linux")).toBeNull();
    expect(getMissingBinaryHint("aria2c", "windows")).toBeNull();
    expect(getMissingBinaryHint("ffmpeg", "macos")).toBeNull();
    expect(getMissingBinaryHint("yt-dlp")).toBeNull();
  });
});
