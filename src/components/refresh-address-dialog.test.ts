import { describe, it, expect } from "vitest";
import {
  getDisplayHost,
  isOriginChanged,
  parseHeaderTextarea,
  validateRefreshUrl,
} from "./refresh-address-dialog";

describe("refresh-address-dialog helpers", () => {
  it("validates HTTP/HTTPS URLs and rejects empty, non-HTTP, and range-proxy URLs", () => {
    expect(validateRefreshUrl("https://cdn.example.com/file.zip?sig=abc")).toBeNull();
    expect(validateRefreshUrl("http://example.com/archive.tar.gz")).toBeNull();

    expect(validateRefreshUrl("   ")).toMatch(/enter a download url/i);
    expect(validateRefreshUrl("ftp://example.com/file.zip")).toMatch(/HTTP\/HTTPS/i);
    expect(validateRefreshUrl("file:///tmp/secret")).toMatch(/HTTP\/HTTPS/i);
    expect(validateRefreshUrl("http://127.0.0.1:45678/stream/token123")).toMatch(/temporary accelerated link/i);
  });

  it("parses and sanitizes header textarea lines", () => {
    const parsed = parseHeaderTextarea(
      "  Referer: https://example.com/  \n\nHost: evil.com\nCookie: a=1\nInvalidLine\n"
    );
    expect(parsed).toEqual(["Referer: https://example.com/", "Cookie: a=1"]);
  });

  it("detects display host and origin changes accurately", () => {
    expect(getDisplayHost("https://cdn.example.com:8443/path")).toBe("cdn.example.com:8443");
    expect(getDisplayHost("not-a-url")).toBeNull();

    expect(
      isOriginChanged(
        "https://cdn.example.com/old.zip",
        "https://cdn.example.com/new.zip?token=2"
      )
    ).toBe(false);
    expect(
      isOriginChanged(
        "https://cdn-a.example.com/file.zip",
        "https://cdn-b.example.org/file.zip"
      )
    ).toBe(true);
  });
});
