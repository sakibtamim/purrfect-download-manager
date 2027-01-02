import { describe, it, expect } from "vitest";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  bindingHasModifier,
  eventToShortcutBinding,
  findShortcutConflict,
  formatShortcutLabel,
  matchesShortcutBinding,
  normalizeKeyboardShortcutBindings,
  normalizeShortcutBinding,
} from "./keyboardShortcuts";

describe("keyboardShortcuts - normalizeShortcutBinding", () => {
  it("normalizes modifier aliases and key casing into canonical format", () => {
    expect(normalizeShortcutBinding("ctrl+k")).toBe("Mod+K");
    expect(normalizeShortcutBinding("cmd+shift+n")).toBe("Mod+Shift+N");
    expect(normalizeShortcutBinding("option+control+f")).toBe("Mod+Alt+F");
    expect(normalizeShortcutBinding("meta+alt+shift+1")).toBe("Mod+Alt+Shift+1");
    expect(normalizeShortcutBinding("spacebar")).toBe("Space");
    expect(normalizeShortcutBinding("del")).toBe("Delete");
    expect(normalizeShortcutBinding("return")).toBe("Enter");
    expect(normalizeShortcutBinding("f5")).toBe("F5");
    expect(normalizeShortcutBinding("arrowup")).toBe("ArrowUp");
  });

  it("rejects Escape, Tab, bare modifiers, and malformed strings", () => {
    expect(normalizeShortcutBinding("Escape")).toBeNull();
    expect(normalizeShortcutBinding("esc")).toBeNull();
    expect(normalizeShortcutBinding("Mod+Escape")).toBeNull();
    expect(normalizeShortcutBinding("Tab")).toBeNull();
    expect(normalizeShortcutBinding("Shift+Tab")).toBeNull();
    expect(normalizeShortcutBinding("Mod+Tab")).toBeNull();
    expect(normalizeShortcutBinding("Control")).toBeNull();
    expect(normalizeShortcutBinding("Meta")).toBeNull();
    expect(normalizeShortcutBinding("Shift")).toBeNull();
    expect(normalizeShortcutBinding("Alt")).toBeNull();
    expect(normalizeShortcutBinding("Mod+Shift")).toBeNull();
    expect(normalizeShortcutBinding("Mod+Mod+K")).toBeNull();
    expect(normalizeShortcutBinding("")).toBeNull();
    expect(normalizeShortcutBinding("Mod+")).toBeNull();
    expect(normalizeShortcutBinding("Unknown+K")).toBeNull();
    expect(normalizeShortcutBinding("F13")).toBeNull();
    expect(normalizeShortcutBinding(123)).toBeNull();
  });
});

describe("keyboardShortcuts - eventToShortcutBinding", () => {
  it("converts keyboard events into canonical bindings and ignores pure modifiers", () => {
    expect(eventToShortcutBinding({ key: "k", ctrlKey: true })).toBe("Mod+K");
    expect(eventToShortcutBinding({ key: "N", metaKey: true, shiftKey: true })).toBe("Mod+Shift+N");
    expect(eventToShortcutBinding({ key: " " })).toBe("Space");
    expect(eventToShortcutBinding({ key: "Delete" })).toBe("Delete");
    expect(eventToShortcutBinding({ key: "Backspace", altKey: true })).toBe("Alt+Backspace");
    expect(eventToShortcutBinding({ key: "!", shiftKey: true, code: "Digit1" })).toBe("Shift+1");
    expect(eventToShortcutBinding({ key: "˚", altKey: true, code: "KeyK" })).toBe("Alt+K");
    expect(eventToShortcutBinding({ key: "Dead", code: "KeyE", altKey: true })).toBe("Alt+E");
    expect(eventToShortcutBinding({ key: "Dead", code: "KeyE" })).toBeNull();
    expect(matchesShortcutBinding({ key: "Dead", code: "KeyE", altKey: true }, "Alt+E")).toBe(true);

    expect(eventToShortcutBinding({ key: "Control", ctrlKey: true })).toBeNull();
    expect(eventToShortcutBinding({ key: "Shift", shiftKey: true })).toBeNull();
    expect(eventToShortcutBinding({ key: "Alt", altKey: true })).toBeNull();
    expect(eventToShortcutBinding({ key: "Meta", metaKey: true })).toBeNull();
    expect(eventToShortcutBinding({ key: "Escape" })).toBeNull();
    expect(eventToShortcutBinding({ key: "Tab" })).toBeNull();
  });
});

describe("keyboardShortcuts - matchesShortcutBinding", () => {
  it("enforces exact modifier matching so extra modifiers do not trigger", () => {
    expect(matchesShortcutBinding({ key: "k", ctrlKey: true }, "Mod+K")).toBe(true);
    expect(matchesShortcutBinding({ key: "K", metaKey: true }, "Mod+K")).toBe(true);
    expect(matchesShortcutBinding({ key: "k", ctrlKey: true, shiftKey: true }, "Mod+K")).toBe(false);
    expect(matchesShortcutBinding({ key: "k", ctrlKey: true, altKey: true }, "Mod+K")).toBe(false);
    expect(matchesShortcutBinding({ key: "k" }, "Mod+K")).toBe(false);

    expect(matchesShortcutBinding({ key: " ", code: "Space" }, "Space")).toBe(true);
    expect(matchesShortcutBinding({ key: " ", ctrlKey: true }, "Space")).toBe(false);
    expect(matchesShortcutBinding({ key: "Delete" }, "Delete")).toBe(true);
    expect(matchesShortcutBinding({ key: "Delete", shiftKey: true }, "Delete")).toBe(false);
  });
});

describe("keyboardShortcuts - bindingHasModifier", () => {
  it("treats Mod and Alt as modifiers and excludes bare or Shift-only keys", () => {
    expect(bindingHasModifier("Mod+K")).toBe(true);
    expect(bindingHasModifier("Alt+K")).toBe(true);
    expect(bindingHasModifier("Mod+Shift+K")).toBe(true);
    expect(bindingHasModifier("Shift+K")).toBe(false);
    expect(bindingHasModifier("K")).toBe(false);
    expect(bindingHasModifier("Space")).toBe(false);
  });
});

describe("keyboardShortcuts - formatShortcutLabel", () => {
  it("formats bindings for non-Mac and Mac platforms", () => {
    expect(formatShortcutLabel("Mod+K", false)).toBe("Ctrl+K");
    expect(formatShortcutLabel("Mod+Shift+K", false)).toBe("Ctrl+Shift+K");
    expect(formatShortcutLabel("Del", false)).toBe("Delete");
    expect(formatShortcutLabel("Space", false)).toBe("Space");

    expect(formatShortcutLabel("Mod+K", true)).toBe("⌘K");
    expect(formatShortcutLabel("Mod+Alt+Shift+K", true)).toBe("⌥⇧⌘K");
    expect(formatShortcutLabel("Del", true)).toBe("Delete");
    expect(formatShortcutLabel("Space", true)).toBe("Space");
    expect(formatShortcutLabel("ArrowUp", false)).toBe("↑");
  });
});

describe("keyboardShortcuts - conflicts and normalization", () => {
  it("detects conflicts with other actions while ignoring self", () => {
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "newDownload", "Mod+K")).toBe(
      "commandPalette"
    );
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "commandPalette", "ctrl+k")).toBeNull();
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "newDownload", "Mod+P")).toBeNull();
  });

  it("fills missing or invalid entries from defaults", () => {
    expect(normalizeKeyboardShortcutBindings(null)).toEqual(DEFAULT_SHORTCUT_BINDINGS);
    expect(
      normalizeKeyboardShortcutBindings({
        commandPalette: "ctrl+p",
        newDownload: "Tab",
        focusSearch: "Escape",
        togglePauseResume: "Mod+Shift+P",
        deleteSelected: 42,
      })
    ).toEqual({
      commandPalette: "Mod+P",
      newDownload: DEFAULT_SHORTCUT_BINDINGS.newDownload,
      focusSearch: DEFAULT_SHORTCUT_BINDINGS.focusSearch,
      togglePauseResume: "Mod+Shift+P",
      deleteSelected: DEFAULT_SHORTCUT_BINDINGS.deleteSelected,
    });
  });

  it("preserves valid swaps and deduplicates explicit or fallback conflicts", () => {
    expect(
      normalizeKeyboardShortcutBindings({
        commandPalette: "Mod+N",
        newDownload: "Mod+K",
      })
    ).toEqual({
      ...DEFAULT_SHORTCUT_BINDINGS,
      commandPalette: "Mod+N",
      newDownload: "Mod+K",
    });

    const dupExplicit = normalizeKeyboardShortcutBindings({
      commandPalette: "Mod+P",
      newDownload: "Mod+P",
    });
    expect(dupExplicit.commandPalette).toBe("Mod+P");
    expect(dupExplicit.newDownload).toBe("Mod+N");
    expect(new Set(Object.values(dupExplicit)).size).toBe(5);

    const fallbackCollision = normalizeKeyboardShortcutBindings({
      commandPalette: "Mod+N",
    });
    expect(fallbackCollision.commandPalette).toBe("Mod+N");
    expect(fallbackCollision.newDownload).toBe("Mod+K");
    expect(new Set(Object.values(fallbackCollision)).size).toBe(5);
  });
});
