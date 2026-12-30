import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DiagnosticsCard } from "./diagnostics-card";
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

describe("DiagnosticsCard", () => {
  it("shows system package manager notice and opt-in override button for system yt-dlp", () => {
    const html = renderToStaticMarkup(
      React.createElement(DiagnosticsCard, { initialReport: baseReport })
    );

    expect(html).toContain("Diagnostics &amp; Health");
    expect(html).toContain("Managed by system package manager");
    expect(html).toContain("Install Managed Override");
    expect(html).toContain("Copy Redacted Report");
    expect(html).toContain("Check for Updates");
    expect(html).toContain("127.0.0.1:6800");
    expect(html).not.toContain("Reset to System/Bundled");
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
    expect(html).toContain("Reset to System/Bundled");
    expect(html).toContain("Managed");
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
      React.createElement(DiagnosticsCard, { initialReport: degradedReport })
    );

    expect(html).toContain("Offline");
    expect(html).toContain("RPC port failed to bind");
    expect(html).toContain("Not registered");
    expect(html).toContain('aria-label="Copy aria2c path"');
    expect(html).not.toContain('aria-label="Copy deno path"');
    expect(html).toContain("aria-controls=");
    expect(html).toContain('aria-expanded="false"');
  });
});
