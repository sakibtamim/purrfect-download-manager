"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Gauge, Bell } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { CompletionOptions } from "@/store/types";
import { formatInvokeError } from "@/lib/diagnostics";
import { clampSpeedLimitKbps } from "./progressHelpers";

export interface SpeedLimiterTabProps {
  initialEnabled: boolean;
  initialKbps: number;
  disabled?: boolean;
  onApply: (enabled: boolean, kbps: number) => Promise<void>;
}

export function SpeedLimiterTab({
  initialEnabled,
  initialKbps,
  disabled = false,
  onApply,
}: SpeedLimiterTabProps) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [kbpsInput, setKbpsInput] = useState(String(clampSpeedLimitKbps(initialKbps)));
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");

  const handleSave = async () => {
    const parsed = Number(kbpsInput);
    const clamped = clampSpeedLimitKbps(parsed);
    setKbpsInput(String(clamped));
    setStatus("saving");
    setMessage("");
    try {
      await onApply(enabled, clamped);
      setStatus("saved");
      setMessage(
        enabled ? `Speed limit set to ${clamped.toLocaleString()} KB/s.` : "Speed limit disabled (unlimited)."
      );
    } catch (err) {
      setStatus("error");
      setMessage(formatInvokeError(err, "Failed to update speed limit."));
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="rounded-lg border border-border bg-card/60 p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="space-y-0.5">
            <Label htmlFor="speed-limiter-toggle" className="text-xs font-medium text-foreground flex items-center gap-1.5 cursor-pointer">
              <Gauge className="w-3.5 h-3.5 text-primary" />
              Use speed limiter for this download
            </Label>
            <p className="text-[11px] text-muted-foreground">
              Throttle bandwidth for this task without affecting other downloads.
            </p>
          </div>
          <Switch
            id="speed-limiter-toggle"
            checked={enabled}
            disabled={disabled || status === "saving"}
            onCheckedChange={(checked) => {
              setEnabled(checked);
              if (status !== "idle") setStatus("idle");
            }}
            aria-label="Enable per-download speed limiter"
          />
        </div>

        <div className="flex items-center gap-2 pt-2 border-t border-border/50">
          <Label htmlFor="speed-limiter-kbps" className="text-[11px] text-muted-foreground shrink-0">
            Maximum download speed:
          </Label>
          <Input
            id="speed-limiter-kbps"
            type="number"
            min={1}
            max={1_000_000}
            step={1}
            value={kbpsInput}
            disabled={!enabled || disabled || status === "saving"}
            onChange={(e) => {
              setKbpsInput(e.target.value);
              if (status !== "idle") setStatus("idle");
            }}
            className="h-8 w-28 text-xs font-mono bg-background"
          />
          <span className="text-[11px] text-muted-foreground font-mono">KB/s</span>
          <Button
            type="button"
            size="sm"
            disabled={disabled || status === "saving"}
            onClick={() => void handleSave()}
            className="h-8 px-3 text-xs ml-auto"
          >
            {status === "saving" ? "Applying..." : "Apply"}
          </Button>
        </div>

        <p className="text-[10px] text-muted-foreground">
          Range: 1 to 1,000,000 KB/s. Values outside this range are clamped automatically.
        </p>

        {status === "error" && message && (
          <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{message}</span>
          </p>
        )}
        {status === "saved" && message && (
          <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>{message}</span>
          </p>
        )}
      </div>
    </div>
  );
}

export interface CompletionOptionsTabProps {
  options: CompletionOptions;
  onChange: (next: CompletionOptions) => Promise<void>;
}

export function CompletionOptionsTab({ options, onChange }: CompletionOptionsTabProps) {
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");

  const handleToggle = async (key: keyof CompletionOptions, checked: boolean) => {
    const next: CompletionOptions = { ...options, [key]: checked };
    setSaveError("");
    setSaveMessage("");
    try {
      await onChange(next);
      setSaveMessage("Saved.");
    } catch (err) {
      setSaveError(formatInvokeError(err, "Failed to save completion options."));
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="rounded-lg border border-border bg-card/60 p-3 space-y-2.5">
        <div className="flex items-center gap-1.5 text-foreground font-medium">
          <Bell className="w-3.5 h-3.5 text-primary" />
          <span>When this download completes</span>
        </div>

        <label className="flex items-center gap-2.5 py-1 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={Boolean(options.notifyOnComplete)}
            onChange={(e) => void handleToggle("notifyOnComplete", e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer"
          />
          <span className="text-foreground">Notify when complete</span>
        </label>

        <label className="flex items-center gap-2.5 py-1 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={Boolean(options.openFileOnComplete)}
            onChange={(e) => void handleToggle("openFileOnComplete", e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer"
          />
          <span className="text-foreground">Open file</span>
        </label>

        <label className="flex items-center gap-2.5 py-1 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={Boolean(options.revealInFolderOnComplete)}
            onChange={(e) => void handleToggle("revealInFolderOnComplete", e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer"
          />
          <span className="text-foreground">Reveal in folder</span>
        </label>

        <p className="text-[10px] text-muted-foreground pt-1 border-t border-border/50">
          Actions run once when the download finishes.
        </p>

        {saveError && (
          <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{saveError}</span>
          </p>
        )}
        {saveMessage && !saveError && (
          <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{saveMessage}</p>
        )}
      </div>
    </div>
  );
}
