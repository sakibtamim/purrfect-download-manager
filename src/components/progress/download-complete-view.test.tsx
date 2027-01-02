import React from "react";
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DownloadCompleteView } from "./download-complete-view";

describe("DownloadCompleteView", () => {
  it("renders heading, exact bytes, read-only address and saved path inputs, actions, and checkbox", () => {
    const html = renderToStaticMarkup(
      React.createElement(DownloadCompleteView, {
        address: "https://example.com/archive.tar.gz",
        savedPath: "/home/user/Downloads/archive.tar.gz",
        dir: "/home/user/Downloads",
        totalBytes: 2_097_152,
        dontShowAgain: false,
        onToggleDontShowAgain: () => {},
        onClose: () => {},
      })
    );

    expect(html).toContain("Download complete");
    expect(html).toContain("2 MB");
    expect(html).toContain("2,097,152 Bytes");
    expect(html).toContain('value="https://example.com/archive.tar.gz"');
    expect(html).toContain('value="/home/user/Downloads/archive.tar.gz"');
    expect(html).toContain("Show in Folder");
    expect(html).toContain("Close");
    expect(html).toContain("Don&#x27;t show this dialog again");
  });
});
