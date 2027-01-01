"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Command,
  Keyboard,
  Lock,
  Pause,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDownloadStore } from "@/store/downloadStore";
import { formatInvokeError } from "@/lib/diagnostics";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_ACTION_META,
  eventToShortcutBinding,
  findShortcutConflict,
  formatShortcutLabel,
  isMacPlatform,
  type KeyboardShortcutActionId,
} from "@/lib/keyboardShortcuts";
import { cn } from "@/lib/utils";

const SAVED_BADGE_DURATION_MS = 1800;

const SHORTCUT_ACTION_ICONS: Record<KeyboardShortcutActionId, LucideIcon> = {
  commandPalette: Command,
  newDownload: Plus,
  focusSearch: Search,
  togglePauseResume: Pause,
  deleteSelected: Trash2,
};

const MAC_MODIFIER_PREFIXES = new Set(["⌥", "⇧", "⌘"]);

interface ConflictState {
  actionLabel: string;
  binding: string;
  reason: "assigned" | "reset";
}

function getShortcutKeycaps(binding: string, isMac: boolean): string[] {
  const label = formatShortcutLabel(binding, isMac);
  if (!isMac) {
    if (label === "+") {
      return ["+"];
    }
    if (label.endsWith("++")) {
      return [...label.slice(0, -2).split("+").filter(Boolean), "+"];
    }
    return label.split("+").filter(Boolean);
  }

  const caps: string[] = [];
  let rest = label;
  while (rest.length > 1) {
    const first = rest[0];
    if (!MAC_MODIFIER_PREFIXES.has(first)) {
      break;
    }
    caps.push(first);
    rest = rest.slice(1);
  }
  if (rest) {
    caps.push(rest);
  }
  return caps;
}

function Keycap({ children, className }: { children: string; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex items-center justify-center rounded-md border border-border/80 bg-muted/80 px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none text-foreground shadow-[0_1px_0_0_rgba(0,0,0,0.2)] dark:shadow-[0_1px_0_0_rgba(0,0,0,0.45)]",
        className
      )}
    >
      {children}
    </kbd>
  );
}

function ShortcutKeycaps({
  binding,
  isMac,
  keycapClassName,
}: {
  binding: string;
  isMac: boolean;
  keycapClassName?: string;
}) {
  const caps = getShortcutKeycaps(binding, isMac);
  return (
    <span className={cn("inline-flex items-center flex-wrap", isMac ? "gap-0.5" : "gap-1")}>
      {caps.map((cap, idx) => (
        <span key={`${cap}-${idx}`} className="inline-flex items-center gap-1">
          {!isMac && idx > 0 && (
            <span className="text-[10px] text-muted-foreground/70 select-none" aria-hidden="true">
              +
            </span>
          )}
          <Keycap className={keycapClassName}>{cap}</Keycap>
        </span>
      ))}
    </span>
  );
}

function SavedBadge() {
  return (
    <span
      role="status"
      aria-live="polite"
      className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-emerald-700 dark:text-emerald-300 shrink-0"
    >
      <Check className="h-2.5 w-2.5" aria-hidden="true" />
      Saved
    </span>
  );
}

export function KeyboardShortcutsCard() {
  const keyboardShortcuts = useDownloadStore((state) => state.keyboardShortcuts);
  const setKeyboardShortcut = useDownloadStore((state) => state.setKeyboardShortcut);
  const resetKeyboardShortcuts = useDownloadStore((state) => state.resetKeyboardShortcuts);

  const [recordingId, setRecordingId] = useState<KeyboardShortcutActionId | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedTarget, setSavedTarget] = useState<KeyboardShortcutActionId | "all" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  const isMac = useMemo(() => isMacPlatform(), []);
  const hasCustomBindings = SHORTCUT_ACTION_IDS.some(
    (id) => keyboardShortcuts[id] !== DEFAULT_SHORTCUT_BINDINGS[id]
  );

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const flashSaved = (target: KeyboardShortcutActionId | "all") => {
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
    }
    setSavedTarget(target);
    savedTimerRef.current = window.setTimeout(() => {
      setSavedTarget(null);
      savedTimerRef.current = null;
    }, SAVED_BADGE_DURATION_MS);
  };

  const startRecording = (actionId: KeyboardShortcutActionId) => {
    if (saving) {
      return;
    }
    setConflict(null);
    setErrorMessage("");
    setRecordingId((prev) => (prev === actionId ? null : actionId));
  };

  const handleRecorderKeyDown = async (
    actionId: KeyboardShortcutActionId,
    e: KeyboardEvent<HTMLButtonElement>
  ) => {
    if (saving || recordingId !== actionId) {
      return;
    }

    if (e.key === "Tab") {
      setRecordingId(null);
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    if (e.key === "Escape") {
      setRecordingId(null);
      setConflict(null);
      return;
    }

    const candidate = eventToShortcutBinding(e);
    if (!candidate) {
      return;
    }

    const conflictId = findShortcutConflict(keyboardShortcuts, actionId, candidate);
    if (conflictId) {
      setConflict({
        actionLabel: SHORTCUT_ACTION_META[conflictId].label,
        binding: candidate,
        reason: "assigned",
      });
      setErrorMessage("");
      return;
    }

    setConflict(null);
    setErrorMessage("");
    setRecordingId(null);
    setSaving(true);
    try {
      await setKeyboardShortcut(actionId, candidate);
      flashSaved(actionId);
    } catch (err) {
      setErrorMessage(formatInvokeError(err, "Failed to save keyboard shortcut."));
    } finally {
      setSaving(false);
    }
  };

  const handleResetOne = async (actionId: KeyboardShortcutActionId) => {
    const defaultBinding = DEFAULT_SHORTCUT_BINDINGS[actionId];
    const conflictId = findShortcutConflict(keyboardShortcuts, actionId, defaultBinding);
    if (conflictId) {
      setConflict({
        actionLabel: SHORTCUT_ACTION_META[conflictId].label,
        binding: defaultBinding,
        reason: "reset",
      });
      setErrorMessage("");
      return;
    }

    setConflict(null);
    setErrorMessage("");
    setRecordingId(null);
    setSaving(true);
    try {
      await setKeyboardShortcut(actionId, defaultBinding);
      flashSaved(actionId);
    } catch (err) {
      setErrorMessage(formatInvokeError(err, "Failed to reset keyboard shortcut."));
    } finally {
      setSaving(false);
    }
  };

  const handleResetAll = async () => {
    setConflict(null);
    setErrorMessage("");
    setRecordingId(null);
    setSaving(true);
    try {
      await resetKeyboardShortcuts();
      flashSaved("all");
    } catch (err) {
      setErrorMessage(formatInvokeError(err, "Failed to reset keyboard shortcuts."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 text-amber-500 dark:text-amber-400 min-w-0">
            <Keyboard className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground truncate">
              Keyboard Shortcuts
            </h2>
            {savedTarget === "all" && <SavedBadge />}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {hasCustomBindings
              ? "Custom shortcuts active. Expand to view or change bindings."
              : "Using default shortcuts. Expand to customize bindings."}
          </p>
        </div>
        {expanded && hasCustomBindings && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => void handleResetAll()}
            className="h-7 px-2 text-[11px] gap-1 shrink-0"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            Reset All
          </Button>
        )}
      </div>

      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-controls="keyboard-shortcuts-list"
        className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span>Customize shortcuts</span>
      </button>

      {expanded && (
      <>
      <div id="keyboard-shortcuts-list" className="divide-y divide-border/50 text-xs">
        {SHORTCUT_ACTION_IDS.map((actionId) => {
          const meta = SHORTCUT_ACTION_META[actionId];
          const Icon = SHORTCUT_ACTION_ICONS[actionId];
          const binding = keyboardShortcuts[actionId];
          const isDefault = binding === DEFAULT_SHORTCUT_BINDINGS[actionId];
          const isRecording = recordingId === actionId;
          const isSaved = savedTarget === actionId;

          return (
            <div key={actionId} className="py-2 space-y-1 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0">
                <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
                  <span
                    className={cn(
                      "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border p-1.5 transition-colors",
                      isRecording
                        ? "border-primary/40 bg-primary/10 text-primary"
                        : "border-border/50 bg-muted/40 text-muted-foreground"
                    )}
                    aria-hidden="true"
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-foreground truncate">
                        {meta.label}
                      </span>
                      {!isDefault && !isSaved && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[9px] font-medium leading-none text-primary shrink-0">
                          <span className="h-1 w-1 rounded-full bg-primary" aria-hidden="true" />
                          Custom
                        </span>
                      )}
                      {isSaved && <SavedBadge />}
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {meta.description}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                  {!isDefault && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={saving}
                      onClick={() => void handleResetOne(actionId)}
                      aria-label={`Reset ${meta.label} shortcut to default`}
                      title={`Reset to ${formatShortcutLabel(DEFAULT_SHORTCUT_BINDINGS[actionId], isMac)}`}
                      className="h-7 w-7 text-muted-foreground hover:text-foreground shrink-0"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  )}
                  <button
                    type="button"
                    aria-disabled={saving}
                    data-pdm-shortcut-recorder={isRecording ? "true" : undefined}
                    aria-label={`Record shortcut for ${meta.label}`}
                    aria-pressed={isRecording}
                    title={isRecording ? "Press a new key combination" : "Click to change shortcut"}
                    onClick={() => startRecording(actionId)}
                    onKeyDown={(e) => void handleRecorderKeyDown(actionId, e)}
                    onBlur={() => {
                      if (recordingId === actionId) {
                        setRecordingId(null);
                        setConflict(null);
                      }
                    }}
                    className={cn(
                      "group inline-flex min-h-[30px] min-w-[92px] items-center justify-center gap-2 rounded-lg border px-2 py-1 text-[11px] font-medium transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                      saving && "opacity-60 cursor-wait",
                      isRecording
                        ? "border-primary bg-primary/10 text-primary ring-2 ring-primary/25"
                        : !isDefault
                          ? "border-primary/35 bg-background/70 text-foreground hover:border-primary/50 hover:bg-primary/5"
                          : "border-border/70 bg-background/60 text-foreground hover:border-primary/50 hover:bg-primary/5"
                    )}
                  >
                    {isRecording ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse"
                          aria-hidden="true"
                        />
                        Press keys…
                      </span>
                    ) : (
                      <>
                        <ShortcutKeycaps binding={binding} isMac={isMac} />
                        <Pencil
                          className="h-3 w-3 text-muted-foreground/60 transition-colors group-hover:text-primary group-focus-visible:text-primary"
                          aria-hidden="true"
                        />
                      </>
                    )}
                  </button>
                </div>
              </div>

              {isRecording && (
                <p className="text-[10px] text-muted-foreground text-right pr-0.5">
                  Esc to cancel · Tab to exit
                </p>
              )}
            </div>
          );
        })}

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2 opacity-75 min-w-0">
          <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/50 bg-muted/40 p-1.5 text-muted-foreground"
              aria-hidden="true"
            >
              <Lock className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-xs font-medium text-foreground truncate">
                Close Dialogs &amp; Panels
              </div>
              <p className="text-[11px] text-muted-foreground truncate">
                Reserved for closing overlays and cancelling edits
              </p>
            </div>
          </div>
          <div className="shrink-0 ml-auto pr-2">
            <Keycap className="text-muted-foreground">Esc</Keycap>
          </div>
        </div>
      </div>

      {conflict && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-300"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="inline-flex flex-wrap items-center gap-1.5 min-w-0">
            {conflict.reason === "reset" ? "Cannot reset to" : null}
            <ShortcutKeycaps
              binding={conflict.binding}
              isMac={isMac}
              keycapClassName="border-amber-500/40 bg-amber-500/15 text-amber-900 dark:text-amber-200 shadow-[0_1px_0_0_rgba(180,83,9,0.2)]"
            />
            <span>
              {conflict.reason === "reset" ? "— already assigned to " : "is already assigned to "}
              <strong className="font-semibold">{conflict.actionLabel}</strong>.
            </span>
          </span>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}
      </>
      )}
    </section>
  );
}
