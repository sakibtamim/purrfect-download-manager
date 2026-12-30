export type KeyboardShortcutActionId =
  | "commandPalette"
  | "newDownload"
  | "focusSearch"
  | "togglePauseResume"
  | "deleteSelected";

export type KeyboardShortcutBindings = Record<KeyboardShortcutActionId, string>;

export interface ShortcutActionMeta {
  id: KeyboardShortcutActionId;
  label: string;
  description: string;
  allowBareKey: boolean;
}

export const SHORTCUT_ACTION_IDS: readonly KeyboardShortcutActionId[] = [
  "commandPalette",
  "newDownload",
  "focusSearch",
  "togglePauseResume",
  "deleteSelected",
];

export const DEFAULT_SHORTCUT_BINDINGS: KeyboardShortcutBindings = {
  commandPalette: "Mod+K",
  newDownload: "Mod+N",
  focusSearch: "Mod+F",
  togglePauseResume: "Space",
  deleteSelected: "Delete",
};

export const SHORTCUT_ACTION_META: Record<KeyboardShortcutActionId, ShortcutActionMeta> = {
  commandPalette: {
    id: "commandPalette",
    label: "Command Palette",
    description: "Open quick command search",
    allowBareKey: true,
  },
  newDownload: {
    id: "newDownload",
    label: "New Download",
    description: "Open the add download dialog",
    allowBareKey: true,
  },
  focusSearch: {
    id: "focusSearch",
    label: "Focus Search",
    description: "Jump to the downloads filter input",
    allowBareKey: true,
  },
  togglePauseResume: {
    id: "togglePauseResume",
    label: "Pause / Resume Selected",
    description: "Toggle pause or resume on the selected download",
    allowBareKey: true,
  },
  deleteSelected: {
    id: "deleteSelected",
    label: "Delete Selected",
    description: "Open delete confirmation for the selected download",
    allowBareKey: true,
  },
};

export interface ParsedShortcutBinding {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export interface ShortcutEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

const PURE_MODIFIER_KEYS = new Set([
  "control",
  "ctrl",
  "meta",
  "cmd",
  "command",
  "super",
  "os",
  "alt",
  "altgraph",
  "option",
  "shift",
  "capslock",
  "numlock",
  "scrolllock",
  "fn",
  "fnlock",
  "hyper",
  "unidentified",
  "process",
  "compose",
]);

const NAMED_KEY_MAP: Record<string, string> = {
  space: "Space",
  spacebar: "Space",
  delete: "Delete",
  del: "Delete",
  backspace: "Backspace",
  enter: "Enter",
  return: "Enter",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
  ins: "Insert",
};

const DISPLAY_KEY_MAP: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

function normalizeKeyToken(rawKey: string): string | null {
  if (rawKey === " ") {
    return "Space";
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (lower === "escape" || lower === "esc" || lower === "tab" || lower === "dead") {
    return null;
  }
  if (PURE_MODIFIER_KEYS.has(lower)) {
    return null;
  }

  const named = NAMED_KEY_MAP[lower];
  if (named) {
    return named;
  }

  const fnMatch = /^f([1-9]|1[0-2])$/.exec(lower);
  if (fnMatch) {
    return `F${fnMatch[1]}`;
  }

  if (/^[a-z0-9]$/.test(lower)) {
    return lower.toUpperCase();
  }

  return null;
}

function keyFromCode(code?: string): string | null {
  if (!code) return null;
  if (code === "Space") return "Space";
  const keyMatch = /^Key([A-Z])$/.exec(code);
  if (keyMatch) return keyMatch[1];
  const digitMatch = /^Digit([0-9])$/.exec(code);
  if (digitMatch) return digitMatch[1];
  const fnMatch = /^F([1-9]|1[0-2])$/.exec(code);
  if (fnMatch) return `F${fnMatch[1]}`;
  return null;
}

function parseShortcutBinding(raw: unknown): ParsedShortcutBinding | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const parts = trimmed.split("+");
  if (parts.length === 0 || parts.some((p) => p.trim().length === 0)) {
    return null;
  }

  let mod = false;
  let alt = false;
  let shift = false;

  const keyToken = parts[parts.length - 1];
  const modifierTokens = parts.slice(0, -1);

  for (const rawMod of modifierTokens) {
    const token = rawMod.trim().toLowerCase();
    if (token === "mod" || token === "ctrl" || token === "control" || token === "cmd" || token === "command" || token === "meta") {
      if (mod) return null;
      mod = true;
    } else if (token === "alt" || token === "option") {
      if (alt) return null;
      alt = true;
    } else if (token === "shift") {
      if (shift) return null;
      shift = true;
    } else {
      return null;
    }
  }

  const key = normalizeKeyToken(keyToken);
  if (!key) {
    return null;
  }

  return { mod, alt, shift, key };
}

function serializeParsedBinding(parsed: ParsedShortcutBinding): string {
  const parts: string[] = [];
  if (parsed.mod) parts.push("Mod");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(parsed.key);
  return parts.join("+");
}

export function normalizeShortcutBinding(raw: unknown): string | null {
  const parsed = parseShortcutBinding(raw);
  return parsed ? serializeParsedBinding(parsed) : null;
}

/**
 * Returns true when the binding uses `Mod` (Ctrl/Cmd) or `Alt`.
 * Shift alone is excluded so combos like `Shift+K` are treated like typing
 * inside editable inputs.
 */
export function bindingHasModifier(binding: string): boolean {
  const parsed = parseShortcutBinding(binding);
  return Boolean(parsed && (parsed.mod || parsed.alt));
}

export function eventToShortcutBinding(event: ShortcutEventLike): string | null {
  const rawKey = event.key;
  if (typeof rawKey !== "string") {
    return null;
  }

  const lower = rawKey.toLowerCase();
  if (PURE_MODIFIER_KEYS.has(lower) || lower === "escape" || lower === "esc" || lower === "tab") {
    return null;
  }

  const mod = Boolean(event.ctrlKey || event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);

  let key = normalizeKeyToken(rawKey);
  if (!key && (mod || alt || shift)) {
    key = keyFromCode(event.code);
  }
  if (!key) {
    return null;
  }

  return serializeParsedBinding({ mod, alt, shift, key });
}

export function matchesShortcutBinding(event: ShortcutEventLike, binding: string): boolean {
  const parsed = parseShortcutBinding(binding);
  if (!parsed) {
    return false;
  }

  const mod = Boolean(event.ctrlKey || event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);

  if (mod !== parsed.mod || alt !== parsed.alt || shift !== parsed.shift) {
    return false;
  }

  if (parsed.key === "Space") {
    return event.key === " " || event.code === "Space" || event.key.toLowerCase() === "space";
  }

  const normalizedKey = normalizeKeyToken(event.key);
  if (normalizedKey) {
    return normalizedKey === parsed.key;
  }

  if (mod || alt || shift) {
    return keyFromCode(event.code) === parsed.key;
  }

  return false;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "";
  return /mac/i.test(platform);
}

export function formatShortcutLabel(
  binding: string,
  isMac: boolean = isMacPlatform()
): string {
  const parsed = parseShortcutBinding(binding);
  if (!parsed) {
    return binding;
  }

  const keyLabel = DISPLAY_KEY_MAP[parsed.key] ?? parsed.key;

  if (isMac) {
    const parts: string[] = [];
    if (parsed.alt) parts.push("⌥");
    if (parsed.shift) parts.push("⇧");
    if (parsed.mod) parts.push("⌘");
    parts.push(keyLabel);
    return parts.join("");
  }

  const parts: string[] = [];
  if (parsed.mod) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(keyLabel);
  return parts.join("+");
}

export function findShortcutConflict(
  bindings: KeyboardShortcutBindings,
  actionId: KeyboardShortcutActionId,
  candidate: string
): KeyboardShortcutActionId | null {
  const normalized = normalizeShortcutBinding(candidate);
  if (!normalized) {
    return null;
  }

  for (const id of SHORTCUT_ACTION_IDS) {
    if (id === actionId) continue;
    if (normalizeShortcutBinding(bindings[id]) === normalized) {
      return id;
    }
  }

  return null;
}

export function normalizeKeyboardShortcutBindings(raw: unknown): KeyboardShortcutBindings {
  const result = {} as Partial<KeyboardShortcutBindings>;
  const used = new Set<string>();

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const id of SHORTCUT_ACTION_IDS) {
      const normalized = normalizeShortcutBinding(record[id]);
      if (normalized && !used.has(normalized)) {
        result[id] = normalized;
        used.add(normalized);
      }
    }
  }

  for (const id of SHORTCUT_ACTION_IDS) {
    if (result[id]) continue;
    const defaultBinding = DEFAULT_SHORTCUT_BINDINGS[id];
    if (!used.has(defaultBinding)) {
      result[id] = defaultBinding;
      used.add(defaultBinding);
    } else {
      const fallback =
        SHORTCUT_ACTION_IDS.map((fallbackId) => DEFAULT_SHORTCUT_BINDINGS[fallbackId]).find(
          (binding) => !used.has(binding)
        ) ?? defaultBinding;
      result[id] = fallback;
      used.add(fallback);
    }
  }

  return result as KeyboardShortcutBindings;
}
