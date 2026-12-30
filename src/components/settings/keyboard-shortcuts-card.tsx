"use client";

import { useMemo, useState, type KeyboardEvent } from "react";
import { AlertCircle, Keyboard, RotateCcw } from "lucide-react";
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

export function KeyboardShortcutsCard() {
  const keyboardShortcuts = useDownloadStore((state) => state.keyboardShortcuts);
  const setKeyboardShortcut = useDownloadStore((state) => state.setKeyboardShortcut);
  const resetKeyboardShortcuts = useDownloadStore((state) => state.resetKeyboardShortcuts);

  const [recordingId, setRecordingId] = useState<KeyboardShortcutActionId | null>(null);
  const [conflictMessage, setConflictMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [saving, setSaving] = useState(false);

  const isMac = useMemo(() => isMacPlatform(), []);
  const hasCustomBindings = SHORTCUT_ACTION_IDS.some(
    (id) => keyboardShortcuts[id] !== DEFAULT_SHORTCUT_BINDINGS[id]
  );

  const startRecording = (actionId: KeyboardShortcutActionId) => {
    if (saving) {
      return;
    }
    setConflictMessage("");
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
      setConflictMessage("");
      return;
    }

    const candidate = eventToShortcutBinding(e);
    if (!candidate) {
      return;
    }

    const conflictId = findShortcutConflict(keyboardShortcuts, actionId, candidate);
    if (conflictId) {
      const label = formatShortcutLabel(candidate, isMac);
      setConflictMessage(
        `${label} is already assigned to ${SHORTCUT_ACTION_META[conflictId].label}.`
      );
      setErrorMessage("");
      return;
    }

    setConflictMessage("");
    setErrorMessage("");
    setRecordingId(null);
    setSaving(true);
    try {
      await setKeyboardShortcut(actionId, candidate);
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
      setConflictMessage(
        `Cannot reset to ${formatShortcutLabel(defaultBinding, isMac)} because it is assigned to ${SHORTCUT_ACTION_META[conflictId].label}.`
      );
      setErrorMessage("");
      return;
    }

    setConflictMessage("");
    setErrorMessage("");
    setRecordingId(null);
    setSaving(true);
    try {
      await setKeyboardShortcut(actionId, defaultBinding);
    } catch (err) {
      setErrorMessage(formatInvokeError(err, "Failed to reset keyboard shortcut."));
    } finally {
      setSaving(false);
    }
  };

  const handleResetAll = async () => {
    setConflictMessage("");
    setErrorMessage("");
    setRecordingId(null);
    setSaving(true);
    try {
      await resetKeyboardShortcuts();
    } catch (err) {
      setErrorMessage(formatInvokeError(err, "Failed to reset keyboard shortcuts."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 text-amber-500 dark:text-amber-400 min-w-0">
          <Keyboard className="h-4 w-4 shrink-0" aria-hidden="true" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground truncate">
            Keyboard Shortcuts
          </h2>
        </div>
        {hasCustomBindings && (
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

      <div className="divide-y divide-border/50 text-xs">
        {SHORTCUT_ACTION_IDS.map((actionId) => {
          const meta = SHORTCUT_ACTION_META[actionId];
          const binding = keyboardShortcuts[actionId];
          const isDefault = binding === DEFAULT_SHORTCUT_BINDINGS[actionId];
          const isRecording = recordingId === actionId;

          return (
            <div
              key={actionId}
              className="flex items-center justify-between gap-3 py-2 min-w-0"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-xs font-medium text-foreground truncate">
                  {meta.label}
                </div>
                <p className="text-[11px] text-muted-foreground truncate">
                  {meta.description}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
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
                  onClick={() => startRecording(actionId)}
                  onKeyDown={(e) => void handleRecorderKeyDown(actionId, e)}
                  onBlur={() => {
                    if (recordingId === actionId) {
                      setRecordingId(null);
                      setConflictMessage("");
                    }
                  }}
                  className={cn(
                    "min-w-[84px] h-7 px-2.5 rounded-md border text-[11px] font-mono font-medium transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    saving && "opacity-60 cursor-wait",
                    isRecording
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border bg-muted/60 text-foreground hover:bg-muted"
                  )}
                >
                  {isRecording ? "Press keys…" : formatShortcutLabel(binding, isMac)}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {conflictMessage && (
        <div
          role="alert"
          className="flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{conflictMessage}</span>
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

      <p className="text-[11px] text-muted-foreground">
        Escape is reserved for closing dialogs and panels.
      </p>
    </section>
  );
}
