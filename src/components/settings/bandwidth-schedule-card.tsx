"use client";

import { useState, useEffect, useRef } from "react";
import { AlertCircle, CalendarClock, Plus, Trash2, Check } from "lucide-react";
import { useDownloadStore } from "@/store/downloadStore";
import { formatInvokeError } from "@/lib/diagnostics";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  DAY_LABELS,
  DAY_NAMES,
  minutesToTimeString,
  timeStringToMinutes,
  validateBandwidthSchedule,
  type BandwidthScheduleAction,
  type BandwidthScheduleConfig,
  type BandwidthScheduleRule,
} from "@/lib/bandwidthSchedule";
import { cn, createId } from "@/lib/utils";

function makeRuleId(): string {
  return createId("rule");
}

export function BandwidthScheduleCard() {
  const storedSchedule = useDownloadStore((state) => state.bandwidthSchedule);
  const setBandwidthSchedule = useDownloadStore((state) => state.setBandwidthSchedule);

  const [editedDraft, setEditedDraft] = useState<BandwidthScheduleConfig | null>(null);
  const editedDraftRef = useRef<BandwidthScheduleConfig | null>(null);
  const savingRef = useRef(false);
  const draft = editedDraft ?? storedSchedule;
  const setDraft = (updater: (prev: BandwidthScheduleConfig) => BandwidthScheduleConfig) => {
    setEditedDraft((prev) => {
      const next = updater(prev ?? storedSchedule);
      editedDraftRef.current = next;
      return next;
    });
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    if (!savedNotice) return;
    const t = window.setTimeout(() => setSavedNotice(false), 2500);
    return () => window.clearTimeout(t);
  }, [savedNotice]);

  const handleAddRule = () => {
    const newRule: BandwidthScheduleRule = {
      id: makeRuleId(),
      days: [1, 2, 3, 4, 5],
      startMin: 9 * 60,
      endMin: 17 * 60,
      action: "limit",
      limitKbps: 500,
      label: `Rule ${draft.rules.length + 1}`,
    };
    setError("");
    setDraft((prev) => ({ ...prev, rules: [...prev.rules, newRule] }));
  };

  const handleUpdateRule = (id: string, patch: Partial<BandwidthScheduleRule>) => {
    setError("");
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    }));
  };

  const handleToggleDay = (id: string, day: number) => {
    setError("");
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) => {
        if (r.id !== id) return r;
        const exists = r.days.includes(day);
        const days = exists
          ? r.days.filter((d) => d !== day)
          : [...r.days, day].sort((a, b) => a - b);
        return { ...r, days };
      }),
    }));
  };

  const handleDeleteRule = (id: string) => {
    setError("");
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.filter((r) => r.id !== id),
    }));
  };

  const handleToggleEnabled = async (checked: boolean) => {
    if (savingRef.current) return;
    const nextStored: BandwidthScheduleConfig = { ...storedSchedule, enabled: checked };
    const validationErr = validateBandwidthSchedule(nextStored);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      await setBandwidthSchedule(nextStored);
      const hadDraft = editedDraftRef.current !== null;
      setEditedDraft((prev) => {
        const next = prev ? { ...prev, enabled: checked } : null;
        editedDraftRef.current = next;
        return next;
      });
      if (!hadDraft) setSavedNotice(true);
    } catch (err) {
      setError(formatInvokeError(err, "Failed to update bandwidth scheduler."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    const validationErr = validateBandwidthSchedule(draft);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      await setBandwidthSchedule(draft);
      editedDraftRef.current = null;
      setEditedDraft(null);
      setSavedNotice(true);
    } catch (err) {
      setError(formatInvokeError(err, "Failed to save bandwidth schedule."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-violet-500 dark:text-violet-400">
          <CalendarClock className="h-4 w-4 shrink-0" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Bandwidth Scheduler
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="scheduler-enabled" className="text-[11px] text-muted-foreground cursor-pointer">
            {draft.enabled ? "Enabled" : "Disabled"}
          </Label>
          <Switch
            id="scheduler-enabled"
            checked={draft.enabled}
            disabled={saving}
            onCheckedChange={(checked) => {
              void handleToggleEnabled(checked);
            }}
            aria-label="Toggle bandwidth scheduler"
          />
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Automatically apply speed limits or pause the queue based on local time of day. Overnight ranges (e.g. 23:00–06:00) wrap past midnight.
      </p>

      <div className="flex items-center justify-between gap-3 pt-1">
        <div>
          <Label htmlFor="scheduler-default-limit" className="text-xs font-medium text-foreground">
            Default Speed Limit (KB/s)
          </Label>
          <p className="text-[11px] text-muted-foreground">Used outside active rules (0 = unlimited).</p>
        </div>
        <Input
          id="scheduler-default-limit"
          type="number"
          min={0}
          className="w-28 h-8 text-xs font-mono"
          value={draft.defaultLimitKbps}
          onChange={(e) => {
            const parsed = parseInt(e.target.value, 10);
            setError("");
            setDraft((prev) => ({
              ...prev,
              defaultLimitKbps: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0,
            }));
          }}
        />
      </div>

      <div className="space-y-2 pt-2 border-t border-border/50">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-foreground">Schedule Rules</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs gap-1"
            onClick={handleAddRule}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Rule
          </Button>
        </div>

        {draft.rules.length === 0 ? (
          <p className="text-[11px] text-muted-foreground italic py-1">
            No rules configured. Only the default limit will apply when enabled.
          </p>
        ) : (
          <div className="space-y-2">
            {draft.rules.map((rule) => (
              <div
                key={rule.id}
                className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  <Input
                    type="text"
                    placeholder="Rule label"
                    aria-label="Rule label"
                    className="h-7 text-xs flex-1 min-w-0"
                    value={rule.label ?? ""}
                    onChange={(e) => handleUpdateRule(rule.id, { label: e.target.value })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground hover:text-destructive shrink-0"
                    aria-label={`Delete ${rule.label || "rule"}`}
                    onClick={() => handleDeleteRule(rule.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1" role="group" aria-label="Days of week">
                    {DAY_LABELS.map((shortLabel, dayIdx) => {
                      const active = rule.days.includes(dayIdx);
                      return (
                        <button
                          key={dayIdx}
                          type="button"
                          title={DAY_NAMES[dayIdx]}
                          aria-label={DAY_NAMES[dayIdx]}
                          aria-pressed={active}
                          onClick={() => handleToggleDay(rule.id, dayIdx)}
                          className={cn(
                            "h-6 w-6 rounded text-[10px] font-semibold border transition-colors",
                            active
                              ? "bg-primary text-primary-foreground border-primary"
                              : "bg-background text-muted-foreground border-border hover:text-foreground"
                          )}
                        >
                          {shortLabel}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="time"
                      aria-label="Start time"
                      className="h-7 rounded-md border border-border bg-background px-1.5 text-xs font-mono text-foreground"
                      value={minutesToTimeString(rule.startMin)}
                      onChange={(e) => {
                        const mins = timeStringToMinutes(e.target.value);
                        if (mins !== null) handleUpdateRule(rule.id, { startMin: mins });
                      }}
                    />
                    <span className="text-muted-foreground text-[11px]">–</span>
                    <input
                      type="time"
                      aria-label="End time"
                      className="h-7 rounded-md border border-border bg-background px-1.5 text-xs font-mono text-foreground"
                      value={minutesToTimeString(rule.endMin)}
                      onChange={(e) => {
                        const mins = timeStringToMinutes(e.target.value);
                        if (mins !== null) handleUpdateRule(rule.id, { endMin: mins });
                      }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Rule action"
                    className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                    value={rule.action}
                    onChange={(e) => {
                      const action = e.target.value as BandwidthScheduleAction;
                      handleUpdateRule(rule.id, {
                        action,
                        limitKbps: action === "limit" ? (rule.limitKbps && rule.limitKbps > 0 ? rule.limitKbps : 500) : undefined,
                      });
                    }}
                  >
                    <option value="limit">Limit</option>
                    <option value="unlimited">Unlimited</option>
                    <option value="pause_queue">Pause Queue</option>
                  </select>

                  {rule.action === "limit" && (
                    <div className="flex items-center gap-1">
                      <Input
                        type="number"
                        min={1}
                        aria-label="Rule speed limit in KB/s"
                        className="h-7 w-24 text-xs font-mono"
                        value={rule.limitKbps ?? ""}
                        onChange={(e) => {
                          const parsed = parseInt(e.target.value, 10);
                          handleUpdateRule(rule.id, {
                            limitKbps: Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
                          });
                        }}
                      />
                      <span className="text-[11px] text-muted-foreground">KB/s</span>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        {savedNotice && (
          <span className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
            <Check className="h-3 w-3" />
            Saved
          </span>
        )}
        <Button type="button" size="sm" className="h-7 text-xs px-3" disabled={saving} onClick={() => void handleSave()}>
          {saving ? "Saving..." : "Save Schedule"}
        </Button>
      </div>
    </section>
  );
}
