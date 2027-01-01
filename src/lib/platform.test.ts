import { describe, it, expect } from "vitest";
import { canOpenProgressWindow } from "./platform";

describe("canOpenProgressWindow", () => {
  it("accepts 1-64 hex aria2 GIDs", () => {
    expect(canOpenProgressWindow("a1b2c3d4e5f60708")).toBe(true);
    expect(canOpenProgressWindow("ABCDEF1234")).toBe(true);
    expect(canOpenProgressWindow("  0f  ")).toBe(true);
  });

  it("rejects ytdlp:* and invalid GIDs", () => {
    expect(canOpenProgressWindow("ytdlp:12345")).toBe(false);
    expect(canOpenProgressWindow("ytdlp:abcdef")).toBe(false);
    expect(canOpenProgressWindow("")).toBe(false);
    expect(canOpenProgressWindow("   ")).toBe(false);
    expect(canOpenProgressWindow("not-hex!")).toBe(false);
    expect(canOpenProgressWindow("a".repeat(65))).toBe(false);
  });
});
