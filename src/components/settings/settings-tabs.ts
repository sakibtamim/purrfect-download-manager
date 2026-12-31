export type SettingsTabId = "general" | "downloads" | "network" | "extension" | "advanced";

export interface SettingsTabMeta {
  id: SettingsTabId;
  label: string;
  description: string;
}

export const DEFAULT_SETTINGS_TAB: SettingsTabId = "general";

export const SETTINGS_TABS: readonly SettingsTabMeta[] = [
  {
    id: "general",
    label: "General",
    description: "Appearance, theme, system tray, and keyboard shortcuts.",
  },
  {
    id: "downloads",
    label: "Downloads",
    description: "Save directory, concurrency, speed unit, and folder routing.",
  },
  {
    id: "network",
    label: "Network",
    description: "Bandwidth scheduling and proxy routing rules.",
  },
  {
    id: "extension",
    label: "Extension",
    description: "Browser companion setup and native messaging bridge.",
  },
  {
    id: "advanced",
    label: "Advanced",
    description: "App updates, engine status, and companion binaries.",
  },
] as const;

const SETTINGS_TAB_ID_SET: ReadonlySet<string> = new Set(SETTINGS_TABS.map((tab) => tab.id));

export function parseSettingsTabHash(hash: string | null | undefined): SettingsTabId {
  if (!hash) return DEFAULT_SETTINGS_TAB;
  const normalized = hash.trim().replace(/^#/, "").trim().toLowerCase();
  return SETTINGS_TAB_ID_SET.has(normalized)
    ? (normalized as SettingsTabId)
    : DEFAULT_SETTINGS_TAB;
}

export function getNextSettingsTabId(current: SettingsTabId, key: string): SettingsTabId | null {
  const index = SETTINGS_TABS.findIndex((tab) => tab.id === current);
  if (index === -1) return null;

  switch (key) {
    case "ArrowRight":
      return SETTINGS_TABS[(index + 1) % SETTINGS_TABS.length].id;
    case "ArrowLeft":
      return SETTINGS_TABS[(index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length].id;
    case "Home":
      return SETTINGS_TABS[0].id;
    case "End":
      return SETTINGS_TABS[SETTINGS_TABS.length - 1].id;
    default:
      return null;
  }
}
