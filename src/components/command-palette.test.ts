import { describe, it, expect, vi } from "vitest";
import type { Aria2Download } from "@/lib/aria2Client";
import {
  buildCommandPaletteActions,
  filterCommandActions,
  fuzzyMatchCommand,
  getNextCommandIndex,
  type CommandPaletteActionContext,
} from "./command-palette";

function makeDownload(status: Aria2Download["status"], gid = "gid-1"): Aria2Download {
  return {
    gid,
    status,
    totalLength: "1000",
    completedLength: "500",
    downloadSpeed: "100",
    connections: "2",
    dir: "/downloads",
    files: [
      {
        path: "/downloads/example-file.zip",
        length: "1000",
        completedLength: "500",
        uris: [{ uri: "https://example.com/example-file.zip", status: "used" }],
      },
    ],
  };
}

function makeActionContext(
  overrides: Partial<CommandPaletteActionContext> = {}
): CommandPaletteActionContext {
  return {
    selectedDownload: null,
    completedCount: 0,
    resolvedTheme: "dark",
    isPlayfulMode: false,
    onAddDownload: vi.fn(),
    onPauseAll: vi.fn(),
    onResumeAll: vi.fn(),
    onClearCompleted: vi.fn(),
    onFocusSearch: vi.fn(),
    onNavigate: vi.fn(),
    onPauseDownload: vi.fn(),
    onResumeDownload: vi.fn(),
    onOpenDetails: vi.fn(),
    onDeleteDownload: vi.fn(),
    onToggleTheme: vi.fn(),
    onTogglePlayfulMode: vi.fn(),
    ...overrides,
  };
}

describe("command-palette - fuzzy filtering", () => {
  it("matches case-insensitive substrings and ordered subsequences", () => {
    expect(fuzzyMatchCommand("", "Add Download")).toBe(true);
    expect(fuzzyMatchCommand("add", "Add Download")).toBe(true);
    expect(fuzzyMatchCommand("adnld", "Add Download")).toBe(true);
    expect(fuzzyMatchCommand("zzz", "Add Download")).toBe(false);
  });

  it("filters actions and ranks label prefix matches before fuzzy matches", () => {
    const actions = buildCommandPaletteActions(makeActionContext({ completedCount: 2 }));
    expect(filterCommandActions(actions, "")).toHaveLength(actions.length);

    const searchMatches = filterCommandActions(actions, "search");
    expect(searchMatches[0]?.id).toBe("download-focus-search");

    const archiveMatches = filterCommandActions(actions, "arch");
    expect(archiveMatches[0]?.id).toBe("nav-cat-archives");

    expect(filterCommandActions(actions, "definitely-no-command-here")).toEqual([]);
  });
});

describe("command-palette - getNextCommandIndex", () => {
  it("wraps forward and backward cleanly", () => {
    expect(getNextCommandIndex(0, 1, 5)).toBe(1);
    expect(getNextCommandIndex(4, 1, 5)).toBe(0);
    expect(getNextCommandIndex(0, -1, 5)).toBe(4);
    expect(getNextCommandIndex(2, -1, 5)).toBe(1);
  });

  it("handles empty lists and out-of-range indices", () => {
    expect(getNextCommandIndex(0, 1, 0)).toBe(-1);
    expect(getNextCommandIndex(-1, 1, 3)).toBe(0);
    expect(getNextCommandIndex(-1, -1, 3)).toBe(2);
  });
});

describe("command-palette - buildCommandPaletteActions", () => {
  it("gates Clear Completed on completedCount > 0 and triggers confirmation callback", () => {
    const emptyActions = buildCommandPaletteActions(makeActionContext({ completedCount: 0 }));
    expect(emptyActions.some((a) => a.id === "download-clear-completed")).toBe(false);

    const onClearCompleted = vi.fn();
    const withCompleted = buildCommandPaletteActions(
      makeActionContext({ completedCount: 3, onClearCompleted })
    );
    const clearAction = withCompleted.find((a) => a.id === "download-clear-completed");
    expect(clearAction).toBeDefined();
    clearAction?.run();
    expect(onClearCompleted).toHaveBeenCalledTimes(1);
  });

  it("includes expected navigation routes and category links", () => {
    const onNavigate = vi.fn();
    const actions = buildCommandPaletteActions(makeActionContext({ onNavigate }));
    const navIds = actions.filter((a) => a.group === "Navigation").map((a) => a.id);
    expect(navIds).toEqual([
      "nav-all",
      "nav-active",
      "nav-completed",
      "nav-failed",
      "nav-settings",
      "nav-cat-software",
      "nav-cat-media",
      "nav-cat-documents",
      "nav-cat-archives",
    ]);

    actions.find((a) => a.id === "nav-cat-media")?.run();
    expect(onNavigate).toHaveBeenCalledWith("/category/media");
  });

  it("shows selected-download actions based on download status", () => {
    const noSelection = buildCommandPaletteActions(makeActionContext());
    expect(noSelection.some((a) => a.group === "Selected Download")).toBe(false);

    const onPauseDownload = vi.fn();
    const onResumeDownload = vi.fn();
    const onOpenDetails = vi.fn();
    const onDeleteDownload = vi.fn();

    const activeActions = buildCommandPaletteActions(
      makeActionContext({
        selectedDownload: makeDownload("active", "gid-active"),
        onPauseDownload,
        onResumeDownload,
        onOpenDetails,
        onDeleteDownload,
      })
    );
    const activeIds = activeActions
      .filter((a) => a.group === "Selected Download")
      .map((a) => a.id);
    expect(activeIds).toEqual(["selected-pause", "selected-details", "selected-delete"]);
    activeActions.find((a) => a.id === "selected-pause")?.run();
    expect(onPauseDownload).toHaveBeenCalledWith("gid-active");
    activeActions.find((a) => a.id === "selected-details")?.run();
    expect(onOpenDetails).toHaveBeenCalledWith("gid-active");
    activeActions.find((a) => a.id === "selected-delete")?.run();
    expect(onDeleteDownload).toHaveBeenCalledWith("gid-active");

    const pausedActions = buildCommandPaletteActions(
      makeActionContext({
        selectedDownload: makeDownload("paused", "gid-paused"),
        onResumeDownload,
      })
    );
    const pausedIds = pausedActions
      .filter((a) => a.group === "Selected Download")
      .map((a) => a.id);
    expect(pausedIds).toEqual(["selected-resume", "selected-details", "selected-delete"]);
    pausedActions.find((a) => a.id === "selected-resume")?.run();
    expect(onResumeDownload).toHaveBeenCalledWith("gid-paused");

    const completedActions = buildCommandPaletteActions(
      makeActionContext({ selectedDownload: makeDownload("complete", "gid-done") })
    );
    expect(
      completedActions.filter((a) => a.group === "Selected Download").map((a) => a.id)
    ).toEqual(["selected-details", "selected-delete"]);
  });

  it("wires appearance toggles accurately", () => {
    const onToggleTheme = vi.fn();
    const onTogglePlayfulMode = vi.fn();
    const actions = buildCommandPaletteActions(
      makeActionContext({
        resolvedTheme: "dark",
        isPlayfulMode: true,
        onToggleTheme,
        onTogglePlayfulMode,
      })
    );

    const themeAction = actions.find((a) => a.id === "appearance-theme");
    expect(themeAction?.label).toBe("Switch to Light Theme");
    themeAction?.run();
    expect(onToggleTheme).toHaveBeenCalledTimes(1);

    const playfulAction = actions.find((a) => a.id === "appearance-playful");
    expect(playfulAction?.label).toBe("Disable Playful Mode");
    playfulAction?.run();
    expect(onTogglePlayfulMode).toHaveBeenCalledTimes(1);
  });

  it("renders formatted custom shortcut labels for actions", () => {
    const actions = buildCommandPaletteActions(
      makeActionContext({
        selectedDownload: makeDownload("active", "gid-active"),
        isMac: false,
        shortcutBindings: {
          commandPalette: "Mod+P",
          newDownload: "Alt+N",
          focusSearch: "Mod+Shift+F",
          togglePauseResume: "P",
          deleteSelected: "Mod+Backspace",
        },
      })
    );

    expect(actions.find((a) => a.id === "download-add")?.shortcut).toBe("Alt+N");
    expect(actions.find((a) => a.id === "download-focus-search")?.shortcut).toBe("Ctrl+Shift+F");
    expect(actions.find((a) => a.id === "selected-pause")?.shortcut).toBe("P");
    expect(actions.find((a) => a.id === "selected-delete")?.shortcut).toBe("Ctrl+Backspace");

    const macActions = buildCommandPaletteActions(
      makeActionContext({
        isMac: true,
        shortcutBindings: {
          commandPalette: "Mod+P",
          newDownload: "Mod+N",
          focusSearch: "Mod+F",
          togglePauseResume: "Space",
          deleteSelected: "Delete",
        },
      })
    );
    expect(macActions.find((a) => a.id === "download-add")?.shortcut).toBe("⌘N");
    expect(macActions.find((a) => a.id === "download-focus-search")?.shortcut).toBe("⌘F");
  });
});
