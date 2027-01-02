import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DiagnosticsCard, getFriendlySourceLabel } from "./diagnostics-card";
import type { DiagnosticsReport } from "@/lib/diagnostics";

const baseReport: DiagnosticsReport = {
  appVersion: "0.1.2",
  platform: "linux",
  arch: "x86_64",
  aria2Port: 6800,
  binaries: [
    { name: "aria2c", source: "system", version: "1.37.0", path: "/usr/bin/aria2c" },
    { name: "yt-dlp", source: "system", version: "2025.01.26", path: "/usr/bin/yt-dlp" },
    { name: "ffmpeg", source: "system", version: "7.1", path: "/usr/bin/ffmpeg" },
    { name: "node", source: "system", version: "22.12.0", path: "/usr/bin/node" },
  ],
  nativeMessaging: {
    registered: true,
    hostName: "com.purrfect.dm",
    manifestCount: 1,
    extraOriginCount: 0,
  },
  ytdlpManagedOverride: { active: false },
  logs: [],
};

describe("getFriendlySourceLabel", () => {
  it("maps binary sources to plain human-readable labels", () => {
    expect(getFriendlySourceLabel("managed")).toBe(
      "Downloaded into app data (verified)"
    );
    expect(getFriendlySourceLabel("bundled")).toBe(
      "Built into Purrfect Download Manager"
    );
    expect(getFriendlySourceLabel("system")).toBe("Installed on your system");
    expect(getFriendlySourceLabel("missing")).toBe("Not found on this device");
  });
});

describe("DiagnosticsCard", () => {
  it("shows friendly defaults and hides raw endpoints and paths until toggled", () => {
    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: baseReport })
    );

    expect(html).toContain("PDM v0.1.2");
    expect(html).toContain("Healthy");
    expect(html).toContain("Ready to download");
    expect(html).toContain("Connected");
    expect(html).toContain("Browser integration ready");
    expect(html).toContain("Show technical details");
    expect(html).not.toContain("Copy report");
    expect(html).toContain("Show paths");
    expect(html).toContain("Helper tools that power downloads and media.");
    expect(html).toContain("Installed on your system");
    expect(html).toContain("Managed by your system");
    expect(html).toContain("Update yt-dlp");
    expect(html).toContain("Check for Updates");

    // Verify 3rd Diagnostics card and manual Refresh button are removed
    const sectionCount = (html.match(/<section\b/g) ?? []).length;
    expect(sectionCount).toBe(2);
    const firstCard = html.split("</section>")[0];
    expect(firstCard).toContain("Show technical details");
    expect(firstCard).not.toContain("Copy report");

    expect(html).not.toContain(">Diagnostics<");
    expect(html).not.toContain(
      "Copy safe system info if you&#x27;re reporting an issue."
    );
    expect(html).not.toContain("Refresh");
    expect(html).not.toContain("Copy Redacted Report");
    expect(html).not.toContain("Diagnostics &amp; Health");
    expect(html).not.toContain("Redacted Logs");
    expect(html).not.toContain("Recent app events (personal info hidden).");
    expect(html).not.toContain("127.0.0.1:6800");
    expect(html).not.toContain("com.purrfect.dm");
    expect(html).not.toContain("/usr/bin/aria2c");
    expect(html).not.toContain("/usr/bin/yt-dlp");
    expect(html).not.toContain('aria-label="Copy aria2c path"');
    expect(html).not.toContain("Use Built-in Version");
  });

  it("does not render an on-screen log viewer even when logs are present", () => {
    const reportWithLogs: DiagnosticsReport = {
      ...baseReport,
      logs: [
        {
          timestamp: "2026-12-30 12:30:00",
          level: "info",
          target: "scheduler",
          message: "Schedule state updated (active=false, action=Unlimited, limit_kbps=0)",
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: reportWithLogs })
    );

    expect(html).toContain("Show technical details");
    expect(html).not.toContain("Copy report");
    expect(html).not.toContain(">Diagnostics<");
    expect(html).not.toContain("Refresh");
    expect(html).not.toContain("Copy Redacted Report");
    expect(html).not.toContain("Redacted Logs");
    expect(html).not.toContain("Schedule state updated");
    expect(html).not.toContain("Bounded 200-entry buffer");
  });

  it("reveals technical details and paths when toggles are expanded", () => {
    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, {
        initialReport: baseReport,
        defaultShowTechnicalDetails: true,
        defaultShowPaths: true,
      })
    );

    expect(html).toContain("Hide technical details");
    expect(html).toContain("Local RPC:");
    expect(html).toContain("127.0.0.1:6800");
    expect(html).toContain("Native Host:");
    expect(html).toContain("com.purrfect.dm");
    expect(html).toContain("Manifests:");
    expect(html).toContain("Custom origins:");
    expect(html).toContain("Hide paths");
    expect(html).toContain("/usr/bin/aria2c");
    expect(html).toContain('aria-label="Copy aria2c path"');
  });

  it("shows Update and Reset buttons when managed yt-dlp override is active", () => {
    const managedReport: DiagnosticsReport = {
      ...baseReport,
      binaries: baseReport.binaries.map((b) =>
        b.name === "yt-dlp"
          ? {
              name: "yt-dlp",
              source: "managed",
              version: "2025.02.01",
              path: "~/.local/share/pdm/bin/yt-dlp",
            }
          : b
      ),
      ytdlpManagedOverride: {
        active: true,
        version: "2025.02.01",
        path: "~/.local/share/pdm/bin/yt-dlp",
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: managedReport })
    );

    expect(html).toContain("Update yt-dlp");
    expect(html).toContain("Use Built-in Version");
    expect(html).toContain("Managed");
    expect(html).toContain("Downloaded into app data (verified)");
    expect(html).not.toContain("~/.local/share/pdm/bin/yt-dlp");
  });

  it("renders degraded aria2 status and hides copy path button for missing binaries", () => {
    const degradedReport: DiagnosticsReport = {
      ...baseReport,
      aria2Port: 0,
      aria2Error: "RPC port failed to bind",
      binaries: [
        ...baseReport.binaries,
        { name: "deno", source: "missing" },
      ],
      nativeMessaging: {
        ...baseReport.nativeMessaging,
        registered: false,
        manifestCount: 0,
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, {
        initialReport: degradedReport,
        defaultShowPaths: true,
      })
    );

    expect(html).toContain("Offline");
    expect(html).toContain("RPC port failed to bind");
    expect(html).toContain("Not set up");
    expect(html).toContain("Set up in Extension tab");
    expect(html).toContain("Not found on this device");
    expect(html).toContain('aria-label="Copy aria2c path"');
    expect(html).not.toContain('aria-label="Copy deno path"');
    expect(html).toContain("aria-controls=");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-expanded="true"');
  });

  it("shows install hints only for missing known binaries and keeps yt-dlp updater", () => {
    const missingReport: DiagnosticsReport = {
      ...baseReport,
      binaries: [
        { name: "aria2c", source: "missing" },
        { name: "yt-dlp", source: "missing" },
        { name: "ffmpeg", source: "system", version: "7.1", path: "/usr/bin/ffmpeg" },
        { name: "node", source: "missing" },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: missingReport })
    );

    expect(html).toContain("Install aria2 via apt, dnf, or pacman.");
    expect(html).toContain("Install yt-dlp via apt, dnf, or pacman.");
    expect(html).toContain("Install nodejs via apt, dnf, or pacman.");
    expect(html).not.toContain("Install ffmpeg via apt, dnf, or pacman.");
    expect(html).toContain("Update yt-dlp");
    expect(html).toContain(
      "Download a verified copy of yt-dlp into app data — system files stay untouched."
    );
  });

  it("does not show Linux install hints on non-Linux platforms", () => {
    const windowsReport: DiagnosticsReport = {
      ...baseReport,
      platform: "windows",
      binaries: [
        { name: "aria2c", source: "missing" },
        { name: "yt-dlp", source: "missing" },
        { name: "ffmpeg", source: "missing" },
        { name: "node", source: "missing" },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: windowsReport })
    );

    expect(html).not.toContain("via apt, dnf, or pacman");
    expect(html).toContain("Update yt-dlp");
  });

  it("does not show install hints when all companion binaries are present", () => {
    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: baseReport })
    );

    expect(html).not.toContain("via apt, dnf, or pacman");
  });
});
