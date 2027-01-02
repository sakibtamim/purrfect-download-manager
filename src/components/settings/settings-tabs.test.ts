import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TABS,
  getNextSettingsTabId,
  parseSettingsTabHash,
  type SettingsTabId,
} from "./settings-tabs";

describe("settings-tabs", () => {
  it("defines the 5 sub-settings tabs in canonical order with metadata", () => {
    expect(DEFAULT_SETTINGS_TAB).toBe("general");
    expect(SETTINGS_TABS.map((tab) => tab.id)).toEqual([
      "general",
      "downloads",
      "network",
      "extension",
      "advanced",
    ]);
    for (const tab of SETTINGS_TABS) {
      expect(tab.label.trim().length).toBeGreaterThan(0);
      expect(tab.description.trim().length).toBeGreaterThan(0);
    }
  });

  it("navigates and wraps with ArrowRight, ArrowLeft, Home, and End", () => {
    expect(getNextSettingsTabId("general", "ArrowRight")).toBe("downloads");
    expect(getNextSettingsTabId("downloads", "ArrowRight")).toBe("network");
    expect(getNextSettingsTabId("advanced", "ArrowRight")).toBe("general");

    expect(getNextSettingsTabId("general", "ArrowLeft")).toBe("advanced");
    expect(getNextSettingsTabId("downloads", "ArrowLeft")).toBe("general");
    expect(getNextSettingsTabId("advanced", "ArrowLeft")).toBe("extension");

    expect(getNextSettingsTabId("network", "Home")).toBe("general");
    expect(getNextSettingsTabId("general", "End")).toBe("advanced");

    expect(getNextSettingsTabId("general", "Enter")).toBeNull();
    expect(getNextSettingsTabId("general", "a")).toBeNull();
    expect(getNextSettingsTabId("unknown" as SettingsTabId, "ArrowRight")).toBeNull();
  });

  it("parses valid hashes case-insensitively and falls back to general", () => {
    expect(parseSettingsTabHash("#downloads")).toBe("downloads");
    expect(parseSettingsTabHash("network")).toBe("network");
    expect(parseSettingsTabHash(" #EXTENSION ")).toBe("extension");
    expect(parseSettingsTabHash("#advanced")).toBe("advanced");

    expect(parseSettingsTabHash("")).toBe("general");
    expect(parseSettingsTabHash("#")).toBe("general");
    expect(parseSettingsTabHash("#nonexistent")).toBe("general");
    expect(parseSettingsTabHash(null)).toBe("general");
    expect(parseSettingsTabHash(undefined)).toBe("general");
  });
});
