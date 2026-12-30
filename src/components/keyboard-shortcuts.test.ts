import { describe, it, expect } from "vitest";
import {
  classifyShortcut,
  hasOpenDialog,
  hasOtherOpenDialog,
  isEditableTarget,
  resolveDeleteRequestDownload,
  shouldClearMissingDeleteRequest,
  type ShortcutContext,
} from "./keyboard-shortcuts";

function makeContext(overrides: Partial<ShortcutContext> = {}): ShortcutContext {
  return {
    isCommandPaletteOpen: false,
    isAddDownloadOpen: false,
    hasStagedDownload: false,
    hasStagedBatch: false,
    hasStagedPlaylist: false,
    hasPendingPostQueueAction: false,
    deleteRequestGid: null,
    isClearCompletedOpen: false,
    selectedDownloadId: null,
    hasSearchInput: true,
    hasOtherDialogOpen: false,
    hasFloatingMenuOpen: false,
    ...overrides,
  };
}

describe("keyboard-shortcuts - isEditableTarget", () => {
  it("returns true for input, textarea, and select elements", () => {
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
  });

  it("returns true for contenteditable elements and nested children", () => {
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(
      isEditableTarget({
        tagName: "DIV",
        getAttribute: (name) => (name === "contenteditable" ? "true" : null),
      })
    ).toBe(true);
    expect(
      isEditableTarget({
        tagName: "SPAN",
        closest: (selector) => (selector.includes("contenteditable") ? {} : null),
      })
    ).toBe(true);
  });

  it("returns false for contenteditable=false, plain elements, and null", () => {
    expect(
      isEditableTarget({
        tagName: "DIV",
        isContentEditable: false,
        getAttribute: (name) => (name === "contenteditable" ? "false" : null),
      })
    ).toBe(false);
    expect(
      isEditableTarget({
        tagName: "DIV",
        isContentEditable: false,
        getAttribute: (name) => (name === "contenteditable" ? "FALSE" : null),
      })
    ).toBe(false);
    expect(isEditableTarget({ tagName: "DIV" })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("keyboard-shortcuts - dialog guards", () => {
  it("detects open dialogs from DOM roles or store flags", () => {
    expect(hasOpenDialog({ querySelector: () => null }, {})).toBe(false);
    expect(
      hasOpenDialog(
        { querySelector: ((sel: string) => (sel.includes('role="dialog"') ? ({} as Element) : null)) as Document["querySelector"] },
        {}
      )
    ).toBe(true);
    expect(hasOpenDialog({ querySelector: () => null }, { isCommandPaletteOpen: true })).toBe(true);
    expect(hasOpenDialog({ querySelector: () => null }, { isAddDownloadOpen: true })).toBe(true);
    expect(hasOpenDialog({ querySelector: () => null }, { deleteRequestGid: "gid-1" })).toBe(true);
    expect(hasOpenDialog({ querySelector: () => null }, { isClearCompletedOpen: true })).toBe(true);
  });

  it("distinguishes the command palette from other open dialogs", () => {
    expect(hasOtherOpenDialog({ querySelector: () => null }, { isCommandPaletteOpen: true })).toBe(false);
    expect(
      hasOtherOpenDialog(
        {
          querySelector: ((sel: string) =>
            sel.includes(":not([data-pdm-command-palette])") ? ({} as Element) : null) as Document["querySelector"],
        },
        { isCommandPaletteOpen: true }
      )
    ).toBe(true);
    expect(
      hasOtherOpenDialog({ querySelector: () => null }, { isCommandPaletteOpen: true, hasStagedDownload: true })
    ).toBe(true);
  });
});

describe("keyboard-shortcuts - classifyShortcut", () => {
  it("toggles command palette on Ctrl/Cmd+K even inside an input", () => {
    const input = { tagName: "INPUT" };
    expect(classifyShortcut({ key: "k", ctrlKey: true, target: input }, makeContext())).toBe(
      "toggle-command-palette"
    );
    expect(
      classifyShortcut(
        { key: "K", metaKey: true, target: input },
        makeContext({ isCommandPaletteOpen: true })
      )
    ).toBe("toggle-command-palette");
    expect(
      classifyShortcut({ key: "k", ctrlKey: true, target: input }, makeContext({ hasOtherDialogOpen: true }))
    ).toBeNull();
    expect(
      classifyShortcut({ key: "k", ctrlKey: true }, makeContext({ isAddDownloadOpen: true }))
    ).toBeNull();
  });

  it("opens Add Download on Ctrl/Cmd+N only when no dialog is open", () => {
    expect(classifyShortcut({ key: "n", ctrlKey: true }, makeContext())).toBe("open-add-download");
    expect(classifyShortcut({ key: "N", metaKey: true }, makeContext())).toBe("open-add-download");
    expect(
      classifyShortcut({ key: "n", ctrlKey: true }, makeContext({ isCommandPaletteOpen: true }))
    ).toBeNull();
    expect(
      classifyShortcut({ key: "n", ctrlKey: true }, makeContext({ hasOtherDialogOpen: true }))
    ).toBeNull();
  });

  it("focuses search on Ctrl/Cmd+F when search input exists and no dialog is open", () => {
    expect(classifyShortcut({ key: "f", ctrlKey: true }, makeContext())).toBe("focus-search");
    expect(classifyShortcut({ key: "F", metaKey: true }, makeContext())).toBe("focus-search");
    expect(classifyShortcut({ key: "f", ctrlKey: true }, makeContext({ hasSearchInput: false }))).toBeNull();
    expect(
      classifyShortcut({ key: "f", ctrlKey: true }, makeContext({ hasOtherDialogOpen: true }))
    ).toBeNull();
  });

  it("toggles pause/resume on Space only with a selected download and safe target", () => {
    const ctx = makeContext({ selectedDownloadId: "gid-1" });
    expect(classifyShortcut({ key: " ", code: "Space", target: { tagName: "DIV" } }, ctx)).toBe(
      "toggle-pause-selected"
    );
    expect(classifyShortcut({ key: " ", target: { tagName: "INPUT" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", target: { tagName: "TEXTAREA" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", target: { tagName: "SELECT" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", target: { tagName: "BUTTON" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", target: { tagName: "A" } }, ctx)).toBeNull();
    expect(
      classifyShortcut(
        { key: " ", target: { tagName: "DIV", getAttribute: (n) => (n === "role" ? "menuitem" : null) } },
        ctx
      )
    ).toBeNull();
    expect(classifyShortcut({ key: " ", target: { tagName: "DIV", isContentEditable: true } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", ctrlKey: true, target: { tagName: "DIV" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", shiftKey: true, target: { tagName: "DIV" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", repeat: true, target: { tagName: "DIV" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: " ", target: { tagName: "DIV" } }, makeContext())).toBeNull();
    expect(
      classifyShortcut(
        { key: " ", target: { tagName: "DIV" } },
        makeContext({ selectedDownloadId: "gid-1", hasOtherDialogOpen: true })
      )
    ).toBeNull();
  });

  it("requests Delete confirmation dialog on Delete with strict input and modal guards", () => {
    const ctx = makeContext({ selectedDownloadId: "gid-1" });
    expect(classifyShortcut({ key: "Delete", target: { tagName: "DIV" } }, ctx)).toBe(
      "request-delete-selected"
    );
    expect(classifyShortcut({ key: "Backspace", target: { tagName: "DIV" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: "Delete", target: { tagName: "INPUT" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: "Delete", target: { tagName: "BUTTON" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: "Delete", target: { tagName: "A" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: "Delete", target: { tagName: "DIV", isContentEditable: true } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: "Delete", ctrlKey: true, target: { tagName: "DIV" } }, ctx)).toBeNull();
    expect(classifyShortcut({ key: "Delete", repeat: true, target: { tagName: "DIV" } }, ctx)).toBeNull();
    expect(
      classifyShortcut(
        { key: "Delete", target: { tagName: "DIV" } },
        makeContext({ selectedDownloadId: "gid-1", isCommandPaletteOpen: true })
      )
    ).toBeNull();
    expect(classifyShortcut({ key: "Delete", target: { tagName: "DIV" } }, makeContext())).toBeNull();
  });

  it("layers Escape from topmost overlay down to details panel", () => {
    expect(
      classifyShortcut(
        { key: "Escape" },
        makeContext({ isCommandPaletteOpen: true, selectedDownloadId: "gid-1" })
      )
    ).toBe("close-command-palette");
    expect(
      classifyShortcut(
        { key: "Escape" },
        makeContext({
          isCommandPaletteOpen: true,
          hasOtherDialogOpen: true,
          selectedDownloadId: "gid-1",
        })
      )
    ).toBeNull();
    expect(
      classifyShortcut(
        { key: "Escape" },
        makeContext({ hasOtherDialogOpen: true, selectedDownloadId: "gid-1" })
      )
    ).toBeNull();
    expect(
      classifyShortcut(
        { key: "Escape" },
        makeContext({ hasFloatingMenuOpen: true, selectedDownloadId: "gid-1" })
      )
    ).toBeNull();
    expect(
      classifyShortcut(
        { key: "Escape", target: { tagName: "INPUT" } },
        makeContext({ selectedDownloadId: "gid-1" })
      )
    ).toBeNull();
    expect(
      classifyShortcut(
        { key: "Escape", target: { tagName: "DIV", isContentEditable: true } },
        makeContext({ selectedDownloadId: "gid-1" })
      )
    ).toBeNull();
    expect(
      classifyShortcut(
        { key: "Escape", target: { tagName: "INPUT" } },
        makeContext({ isCommandPaletteOpen: true, selectedDownloadId: "gid-1" })
      )
    ).toBe("close-command-palette");
    expect(classifyShortcut({ key: "Escape" }, makeContext({ selectedDownloadId: "gid-1" }))).toBe(
      "close-details-panel"
    );
    expect(
      classifyShortcut({ key: "Escape", defaultPrevented: true }, makeContext({ selectedDownloadId: "gid-1" }))
    ).toBeNull();
    expect(classifyShortcut({ key: "Escape" }, makeContext())).toBeNull();
  });

  it("clears delete request when target download disappears externally", () => {
    const makeItem = (gid: string) => ({
      gid,
      status: "paused" as const,
      totalLength: "100",
      completedLength: "0",
      downloadSpeed: "0",
      connections: "0",
      dir: "/downloads",
      files: [],
    });
    const downloads = [makeItem("gid-1"), makeItem("gid-2")];
    expect(shouldClearMissingDeleteRequest(null, downloads)).toBe(false);
    expect(shouldClearMissingDeleteRequest("gid-1", downloads)).toBe(false);
    expect(shouldClearMissingDeleteRequest("gid-missing", downloads)).toBe(true);
    expect(resolveDeleteRequestDownload("gid-missing", downloads)).toBeNull();
    expect(resolveDeleteRequestDownload("gid-1", downloads)?.gid).toBe("gid-1");
  });
});
