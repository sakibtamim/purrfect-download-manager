import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import {
  formatBytes,
  formatAddedAt,
  dedupeDownloadsByGid,
  openDownloadFile,
  revealDownloadInFolder,
  getDownloadByteMetrics,
  getDownloadFileName,
  formatEta,
} from "./downloadUiHelpers";

describe("downloadUiHelpers", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  describe("formatBytes", () => {
    it("formats B, KB, MB, GB, and TB properly", () => {
      expect(formatBytes(512)).toBe("512 B");
      expect(formatBytes(1024)).toBe("1 KB");
      expect(formatBytes(1024 * 1024 * 2.5)).toBe("2.5 MB");
      expect(formatBytes(1024 ** 3 * 3)).toBe("3 GB");
      expect(formatBytes(1024 ** 4 * 1.25)).toBe("1.25 TB");
      expect(formatBytes("2048")).toBe("2 KB");
      expect(formatBytes(1536, 1)).toBe("1.5 KB");
    });

    it("guards zero, negative, NaN, Infinity, and undefined as 0 B", () => {
      expect(formatBytes(0)).toBe("0 B");
      expect(formatBytes(-1024)).toBe("0 B");
      expect(formatBytes(NaN)).toBe("0 B");
      expect(formatBytes(Infinity)).toBe("0 B");
      expect(formatBytes("not-a-number")).toBe("0 B");
      expect(formatBytes(undefined)).toBe("0 B");
      expect(formatBytes(0.5)).toBe("0.5 B");
    });
  });

  describe("formatAddedAt", () => {
    it("returns empty string for invalid or missing timestamps", () => {
      expect(formatAddedAt(undefined)).toBe("");
      expect(formatAddedAt(0)).toBe("");
      expect(formatAddedAt(-100)).toBe("");
      expect(formatAddedAt(NaN)).toBe("");
    });

    it("formats today and historical timestamps", () => {
      const now = Date.now();
      expect(formatAddedAt(now).length).toBeGreaterThan(0);

      const old = new Date("2022-01-15T12:00:00Z").getTime();
      expect(formatAddedAt(old).length).toBeGreaterThan(0);
      expect(formatAddedAt(old, { dateOnly: true }).length).toBeGreaterThan(0);
    });
  });

  describe("dedupeDownloadsByGid", () => {
    it("removes duplicate and empty GIDs while preserving order", () => {
      const items = [
        { gid: "a", name: "first" },
        { gid: "", name: "empty" },
        { gid: "b", name: "second" },
        { gid: "a", name: "duplicate" },
        { gid: "c", name: "third" },
      ];
      expect(dedupeDownloadsByGid(items)).toEqual([
        { gid: "a", name: "first" },
        { gid: "b", name: "second" },
        { gid: "c", name: "third" },
      ]);
    });
  });

  describe("openDownloadFile", () => {
    it("dispatches open_file for valid paths and handles missing paths or IPC errors gracefully", async () => {
      const dispatched: Array<{ cmd: string; args: unknown }> = [];
      invokeMock.mockImplementation(async (cmd: string, args: unknown) => {
        dispatched.push({ cmd, args });
        if ((args as { path: string }).path === "/downloads/broken.mp4") {
          throw new Error("EACCES");
        }
      });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(openDownloadFile(undefined)).resolves.toBeUndefined();
      await expect(openDownloadFile("/downloads/movie.mp4")).resolves.toBeUndefined();
      await expect(openDownloadFile("/downloads/broken.mp4")).resolves.toBeUndefined();

      expect(dispatched).toEqual([
        { cmd: "open_file", args: { path: "/downloads/movie.mp4" } },
        { cmd: "open_file", args: { path: "/downloads/broken.mp4" } },
      ]);
      expect(dispatched.some((entry) => entry.cmd === "show_item_in_folder")).toBe(false);
      expect(errSpy.mock.calls).toHaveLength(1);
      errSpy.mockRestore();
    });
  });

  describe("revealDownloadInFolder", () => {
    it("falls back to reveal_in_folder on dir when path fails and never invokes show_item_in_folder", async () => {
      const dispatched: Array<{ cmd: string; args: unknown }> = [];
      invokeMock.mockImplementation(async (cmd: string, args: unknown) => {
        dispatched.push({ cmd, args });
        if ((args as { path: string }).path === "/downloads/missing.mp4") {
          throw new Error("missing file");
        }
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(revealDownloadInFolder("/downloads/missing.mp4", "/downloads")).resolves.toBeUndefined();
      await expect(revealDownloadInFolder(undefined, "/downloads/archive")).resolves.toBeUndefined();

      expect(dispatched).toEqual([
        { cmd: "reveal_in_folder", args: { path: "/downloads/missing.mp4" } },
        { cmd: "reveal_in_folder", args: { path: "/downloads" } },
        { cmd: "reveal_in_folder", args: { path: "/downloads/archive" } },
      ]);
      expect(dispatched.some((entry) => entry.cmd === "show_item_in_folder")).toBe(false);
      warnSpy.mockRestore();
    });
  });

  describe("download metrics and ETA helpers", () => {
    it("resolves file lengths safely even when files array is empty", () => {
      expect(
        getDownloadByteMetrics({
          totalLength: "0",
          completedLength: "0",
          files: [],
        })
      ).toEqual({ totalLength: 0, completedLength: 0 });

      expect(
        getDownloadByteMetrics({
          totalLength: "0",
          completedLength: "0",
          files: [{ length: "2048", completedLength: "1024" }],
        })
      ).toEqual({ totalLength: 2048, completedLength: 1024 });

      expect(getDownloadFileName({ files: [] })).toBe("Unknown File");
      expect(getDownloadFileName({ files: [{ path: "/downloads/video%20file.mp4" }] })).toBe("video file.mp4");
      expect(formatEta(1024, 512, "left")).toBe("2s left");
      expect(formatEta(0, 512)).toBeNull();
    });
  });
});
