"use client";

import { useAppStore, type PostQueueAction } from "@/store";
import { aria2Client } from "@/lib/aria2Client";
import { formatInvokeError } from "@/lib/diagnostics";
import type { SchedulerStatus } from "@/lib/bandwidthSchedule";
import { isTauri } from "@/lib/platform";
import {
  parseQueueFileContent,
  serializeQueueJson,
  serializeQueueTxt,
  type QueueFileContent,
} from "@/lib/queueImportExport";
import {
  Activity,
  DownloadCloud,
  Gauge,
  Pause,
  Play,
  Plus,
  Trash2,
  AlertCircle,
  FileDown,
  FileUp,
  FolderInput,
  CalendarClock,
  Check,
  Bell,
  LogOut,
  Power,
  MoonStar,
  Ban,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { formatSpeed, cn } from "@/lib/utils";

const POST_QUEUE_OPTIONS: { value: PostQueueAction; label: string; icon: typeof Bell }[] = [
  { value: "none", label: "Do Nothing", icon: Ban },
  { value: "notify", label: "Notify", icon: Bell },
  { value: "quit", label: "Quit", icon: LogOut },
  { value: "sleep", label: "Sleep", icon: MoonStar },
  { value: "shutdown", label: "Shutdown", icon: Power },
];

export function getNextMenuFocusIndex(key: string, currentIndex: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowDown") {
    return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
  }
  if (key === "ArrowUp") {
    return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
  }
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

function getEnabledMenuItems(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)'
    )
  );
}

export function DashboardHeader() {
  const activeCount = useAppStore((state) => state.active.length);
  const completedCount = useAppStore((state) => state.completed.length);
  const globalSpeed = useAppStore((state) => state.globalSpeed);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const setSpeedLimit = useAppStore((state) => state.setSpeedLimit);
  const pauseAllDownloads = useAppStore((state) => state.pauseAllDownloads);
  const resumeAllDownloads = useAppStore((state) => state.resumeAllDownloads);
  const clearCompletedDownloads = useAppStore((state) => state.clearCompletedDownloads);
  const engineStatus = useAppStore((state) => state.engineStatus);
  const engineError = useAppStore((state) => state.engineError);
  const setAddDownloadOpen = useAppStore((state) => state.setAddDownloadOpen);
  const confirmClearOpen = useAppStore((state) => state.isClearCompletedOpen);
  const setConfirmClearOpen = useAppStore((state) => state.setClearCompletedOpen);
  const stageBatch = useAppStore((state) => state.stageBatch);
  const postQueueAction = useAppStore((state) => state.postQueueAction);
  const setPostQueueAction = useAppStore((state) => state.setPostQueueAction);
  const bandwidthScheduleEnabled = useAppStore((state) => state.bandwidthSchedule.enabled);

  const [limitInput, setLimitInput] = useState("");
  const [schedulerStatus, setSchedulerStatus] = useState<SchedulerStatus | null>(null);
  const [isClearing, setIsClearing] = useState(false);
  const [clearError, setClearError] = useState("");
  const [queueMenuOpen, setQueueMenuOpen] = useState(false);
  const [whenDoneMenuOpen, setWhenDoneMenuOpen] = useState(false);
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueNotice, setQueueNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const queueMenuRef = useRef<HTMLDivElement>(null);
  const queueTriggerRef = useRef<HTMLButtonElement>(null);
  const whenDoneMenuRef = useRef<HTMLDivElement>(null);
  const whenDoneTriggerRef = useRef<HTMLButtonElement>(null);
  const limitInputRef = useRef<HTMLInputElement>(null);
  const limitOnFocusRef = useRef("");

  useEffect(() => {
    let isMounted = true;
    aria2Client
      .getGlobalOption()
      .then((opts) => {
        if (!isMounted || !opts || document.activeElement === limitInputRef.current) return;
        const raw = opts["max-overall-download-limit"];
        if (typeof raw === "string") {
          const bytes = parseInt(raw, 10);
          if (Number.isFinite(bytes) && bytes > 0) {
            const val = String(Math.round(bytes / 1024));
            setLimitInput(val);
            limitOnFocusRef.current = val;
          }
        }
      })
      .catch((err) => {
        console.debug("Could not sync speed limit from aria2:", err);
      });
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let isMounted = true;

    (async () => {
      try {
        const [{ invoke }, { listen }] = await Promise.all([
          import("@tauri-apps/api/core"),
          import("@tauri-apps/api/event"),
        ]);
        const initial = await invoke<SchedulerStatus>("get_scheduler_status");
        if (isMounted && initial) {
          setSchedulerStatus(initial);
          if (
            initial.windowKey !== "disabled" &&
            initial.action !== "pause_queue" &&
            document.activeElement !== limitInputRef.current
          ) {
            const val = initial.limitKbps > 0 ? String(initial.limitKbps) : "";
            setLimitInput(val);
            limitOnFocusRef.current = val;
          }
        }
        const stop = await listen<SchedulerStatus>("scheduler-state-changed", (event) => {
          if (!isMounted || !event.payload) return;
          setSchedulerStatus(event.payload);
          if (
            event.payload.windowKey !== "disabled" &&
            event.payload.action !== "pause_queue" &&
            document.activeElement !== limitInputRef.current
          ) {
            const val = event.payload.limitKbps > 0 ? String(event.payload.limitKbps) : "";
            setLimitInput(val);
            limitOnFocusRef.current = val;
          }
        });
        if (isMounted) {
          unlisten = stop;
        } else {
          stop();
        }
      } catch (err) {
        console.debug("Could not subscribe to scheduler status:", err);
      }
    })();

    return () => {
      isMounted = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!queueMenuOpen && !whenDoneMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (queueMenuOpen && queueMenuRef.current && !queueMenuRef.current.contains(e.target as Node)) {
        setQueueMenuOpen(false);
      }
      if (whenDoneMenuOpen && whenDoneMenuRef.current && !whenDoneMenuRef.current.contains(e.target as Node)) {
        setWhenDoneMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const restoreTarget = queueMenuOpen
          ? queueTriggerRef.current
          : whenDoneMenuOpen
            ? whenDoneTriggerRef.current
            : null;
        setQueueMenuOpen(false);
        setWhenDoneMenuOpen(false);
        restoreTarget?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [queueMenuOpen, whenDoneMenuOpen]);

  useEffect(() => {
    const activeContainer = queueMenuOpen
      ? queueMenuRef.current
      : whenDoneMenuOpen
        ? whenDoneMenuRef.current
        : null;
    if (!activeContainer) return;
    const frameId = window.requestAnimationFrame(() => {
      const items = getEnabledMenuItems(activeContainer);
      items[0]?.focus();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [queueMenuOpen, whenDoneMenuOpen]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = getEnabledMenuItems(e.currentTarget);
    const activeEl = document.activeElement as HTMLButtonElement | null;
    const currentIndex = activeEl ? items.indexOf(activeEl) : -1;
    const nextIndex = getNextMenuFocusIndex(e.key, currentIndex, items.length);
    if (nextIndex === null) return;
    e.preventDefault();
    items[nextIndex]?.focus();
  };

  useEffect(() => {
    if (!queueNotice) return;
    const timer = window.setTimeout(() => setQueueNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [queueNotice]);

  const handleImportQueue = async () => {
    setQueueMenuOpen(false);
    if (!isTauri()) {
      setQueueNotice({ kind: "error", text: "Import requires the desktop app." });
      return;
    }
    setQueueBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const file = await invoke<QueueFileContent | null>("import_queue_file");
      if (!file) return;
      const parsed = parseQueueFileContent(file.name, file.content);
      if (parsed.items.length === 0) {
        setQueueNotice({
          kind: "error",
          text: `No valid URLs in ${file.name}${parsed.rejectedCount > 0 ? ` (${parsed.rejectedCount} rejected)` : ""}.`,
        });
        return;
      }
      stageBatch({ urls: parsed.items });
      setQueueNotice({
        kind: "ok",
        text: `Loaded ${parsed.items.length} URL(s) for review${parsed.rejectedCount > 0 ? ` (${parsed.rejectedCount} skipped)` : ""}.`,
      });
    } catch (err) {
      setQueueNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setQueueBusy(false);
    }
  };

  const handleExportQueue = async (format: "txt" | "json") => {
    setQueueMenuOpen(false);
    if (!isTauri()) {
      setQueueNotice({ kind: "error", text: "Export requires the desktop app." });
      return;
    }
    const { active, completed, failed, downloadMetadata } = useAppStore.getState();
    const allDownloads = [...active, ...completed, ...failed];
    const txtPreview = serializeQueueTxt(allDownloads, downloadMetadata);
    if (!txtPreview) {
      setQueueNotice({ kind: "error", text: "No exportable HTTP/HTTPS URLs in queue." });
      return;
    }
    const content =
      format === "json"
        ? serializeQueueJson(allDownloads, downloadMetadata)
        : txtPreview;

    setQueueBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const saved = await invoke<boolean>("export_queue_file", { content, format });
      if (saved) {
        setQueueNotice({ kind: "ok", text: `Exported queue as .${format}.` });
      }
    } catch (err) {
      setQueueNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setQueueBusy(false);
    }
  };

  const hasLiveSpeed = (Number(globalSpeed) || 0) > 0;

  const handleConfirmClear = async () => {
    setIsClearing(true);
    setClearError("");
    try {
      await clearCompletedDownloads();
      setConfirmClearOpen(false);
    } catch (err) {
      setClearError(formatInvokeError(err, "Failed to clear completed downloads."));
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <header className="relative z-40 h-12 shrink-0 flex items-center justify-between gap-1.5 px-2.5 lg:px-3.5 bg-background/90 glass border-b border-border select-none">
      {/* Left: Active badge + Queue actions */}
      <div className="flex items-center gap-1 lg:gap-1.5 min-w-0">
        <div
          className="flex items-center gap-1 px-1.5 lg:px-2 py-1 rounded-md bg-primary/10 text-primary border border-primary/20 text-xs font-medium shrink-0"
          title={`Active downloads: ${activeCount}`}
        >
          <DownloadCloud className="h-3.5 w-3.5 shrink-0" />
          <span>
            <span className="hidden lg:inline">Active: </span>
            <strong className="font-semibold">{activeCount}</strong>
          </span>
        </div>

        {engineStatus === "error" && (
          <div
            className="flex items-center gap-1 px-1.5 lg:px-2 py-1 rounded-md bg-destructive/15 text-destructive border border-destructive/30 text-xs font-semibold shrink-0"
            title={engineError || "Engine connection failure"}
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden lg:inline">Engine Offline</span>
          </div>
        )}

        <div className="flex items-center gap-0.5 shrink-0">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-amber-500 hover:bg-amber-500/10"
            title="Pause All"
            aria-label="Pause all downloads"
            onClick={() => void pauseAllDownloads().catch(console.warn)}
          >
            <Pause className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-emerald-500 hover:bg-emerald-500/10"
            title="Resume All"
            aria-label="Resume all downloads"
            onClick={() => {
              void (async () => {
                if (
                  bandwidthScheduleEnabled &&
                  schedulerStatus?.action === "pause_queue" &&
                  isTauri()
                ) {
                  const { invoke } = await import("@tauri-apps/api/core");
                  await invoke("set_scheduler_override", { limitKbps: 0 });
                }
                await resumeAllDownloads();
              })().catch(console.warn);
            }}
          >
            <Play className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-red-500 hover:bg-red-500/10"
            title="Clear Completed"
            aria-label="Clear completed downloads"
            disabled={completedCount === 0}
            onClick={() => {
              setClearError("");
              setConfirmClearOpen(true);
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>

          <div ref={queueMenuRef} className="relative">
            <Button
              ref={queueTriggerRef}
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-foreground"
              title="Import / Export Queue"
              aria-label="Import or export queue"
              aria-expanded={queueMenuOpen}
              aria-haspopup="menu"
              disabled={queueBusy}
              onClick={() => {
                setWhenDoneMenuOpen(false);
                setQueueMenuOpen((prev) => !prev);
              }}
            >
              <FolderInput className="h-3.5 w-3.5" />
            </Button>

            {queueMenuOpen && (
              <div
                role="menu"
                onKeyDown={handleMenuKeyDown}
                className="absolute left-0 top-full mt-1.5 z-50 w-52 rounded-md border border-border bg-popover text-popover-foreground shadow-xl p-1 text-xs"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleImportQueue()}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-foreground hover:bg-muted transition-colors"
                >
                  <FileUp className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>Import Queue (.txt/.json)</span>
                </button>
                <div className="my-1 h-px bg-border" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleExportQueue("txt")}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-foreground hover:bg-muted transition-colors"
                >
                  <FileDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>Export Queue (.txt)</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleExportQueue("json")}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-foreground hover:bg-muted transition-colors"
                >
                  <FileDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>Export Queue (.json)</span>
                </button>
              </div>
            )}
          </div>

          <div ref={whenDoneMenuRef} className="relative">
            <Button
              ref={whenDoneTriggerRef}
              variant="ghost"
              size="icon-sm"
              className={cn(
                "relative text-muted-foreground hover:text-foreground",
                postQueueAction !== "none" && "text-primary"
              )}
              title={
                postQueueAction !== "none"
                  ? `When done: ${POST_QUEUE_OPTIONS.find((o) => o.value === postQueueAction)?.label ?? postQueueAction}`
                  : "When Done"
              }
              aria-label={
                postQueueAction !== "none"
                  ? `When done action, set to ${postQueueAction}`
                  : "Action when downloads finish"
              }
              aria-expanded={whenDoneMenuOpen}
              aria-haspopup="menu"
              onClick={() => {
                setQueueMenuOpen(false);
                setWhenDoneMenuOpen((prev) => !prev);
              }}
            >
              <Power className="h-3.5 w-3.5" />
              {postQueueAction !== "none" && (
                <span
                  aria-hidden="true"
                  className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-amber-500 ring-1 ring-background"
                />
              )}
            </Button>

            {whenDoneMenuOpen && (
              <div
                role="menu"
                onKeyDown={handleMenuKeyDown}
                className="absolute left-0 top-full mt-1.5 z-50 w-44 rounded-md border border-border bg-popover text-popover-foreground shadow-xl p-1 text-xs"
              >
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  When Done
                </div>
                {POST_QUEUE_OPTIONS.map((opt) => {
                  const Icon = opt.icon;
                  const selected = postQueueAction === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      onClick={() => {
                        setPostQueueAction(opt.value);
                        setWhenDoneMenuOpen(false);
                        setQueueNotice({
                          kind: "ok",
                          text:
                            opt.value === "none"
                              ? "When done action cleared."
                              : `When done: ${opt.label}`,
                        });
                      }}
                      className={cn(
                        "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left transition-colors",
                        selected
                          ? "bg-primary/10 text-primary font-medium"
                          : "text-foreground hover:bg-muted"
                      )}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                        <span className="truncate">{opt.label}</span>
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right: Live speed, speed limit, Add Download */}
      <div className="flex items-center gap-1 lg:gap-1.5 shrink-0">
        <div className="flex items-center gap-1 px-1.5 lg:px-2 py-1 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 text-xs font-semibold shrink-0 whitespace-nowrap">
          <Activity className={cn("h-3.5 w-3.5 shrink-0", hasLiveSpeed && "animate-pulse")} />
          <span>{formatSpeed(globalSpeed, speedUnit)}</span>
        </div>

        <div className="relative flex items-center bg-muted/50 rounded-md border border-border px-1.5 lg:px-2 py-0.5 focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20 transition-all text-xs h-7">
          <Gauge className="w-3.5 h-3.5 text-muted-foreground mr-1 shrink-0" />
          <input
            ref={limitInputRef}
            type="number"
            min="0"
            placeholder="KB/s"
            aria-label="Download speed limit in kilobytes per second"
            className="bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground/60 w-12 lg:w-18"
            value={limitInput}
            onFocus={() => {
              limitOnFocusRef.current = limitInput;
            }}
            onChange={(e) => setLimitInput(e.target.value)}
            onBlur={(e) => {
              const kb = parseInt(e.target.value, 10);
              const normalized = isNaN(kb) || kb <= 0 ? "" : String(kb);
              setLimitInput(normalized);
              if (normalized === limitOnFocusRef.current) {
                if (
                  schedulerStatus &&
                  schedulerStatus.windowKey !== "disabled" &&
                  schedulerStatus.action !== "pause_queue"
                ) {
                  const syncedVal =
                    schedulerStatus.limitKbps > 0 ? String(schedulerStatus.limitKbps) : "";
                  setLimitInput(syncedVal);
                  limitOnFocusRef.current = syncedVal;
                }
                return;
              }
              limitOnFocusRef.current = normalized;
              if (bandwidthScheduleEnabled && isTauri()) {
                void import("@tauri-apps/api/core")
                  .then(({ invoke }) =>
                    invoke("set_scheduler_override", {
                      limitKbps: normalized ? kb : 0,
                    })
                  )
                  .catch(console.warn);
              } else {
                void setSpeedLimit(normalized ? String(kb * 1024) : "0").catch(console.warn);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
          />
          {bandwidthScheduleEnabled && schedulerStatus && (
            <button
              type="button"
              onClick={() => {
                if (!schedulerStatus.manualOverride || !isTauri()) return;
                import("@tauri-apps/api/core")
                  .then(({ invoke }) => invoke("clear_scheduler_override"))
                  .catch(console.warn);
              }}
              title={
                schedulerStatus.manualOverride
                  ? "Manual override active — click to clear and resume schedule"
                  : schedulerStatus.active
                    ? `Schedule active: ${schedulerStatus.label || schedulerStatus.action}`
                    : "Bandwidth scheduler enabled (default limit)"
              }
              aria-label={
                schedulerStatus.manualOverride
                  ? "Clear manual scheduler override"
                  : "Bandwidth scheduler status"
              }
              className={cn(
                "ml-0.5 shrink-0 flex items-center justify-center rounded",
                schedulerStatus.manualOverride
                  ? "text-amber-500 hover:text-amber-400 cursor-pointer"
                  : schedulerStatus.active
                    ? "text-violet-500 cursor-default"
                    : "text-muted-foreground/70 cursor-default"
              )}
            >
              <CalendarClock className="w-3 h-3" />
            </button>
          )}
        </div>

        <div className="w-px h-4 bg-border shrink-0 hidden sm:block" />

        <Button
          size="sm"
          className="gap-1.5 shadow-sm text-xs px-2 lg:px-3"
          title="New Download"
          aria-label="New Download"
          onClick={() => setAddDownloadOpen(true)}
        >
          <Plus className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden lg:inline">New Download</span>
        </Button>
      </div>

      {queueNotice && (
        <div
          role={queueNotice.kind === "error" ? "alert" : "status"}
          className={cn(
            "absolute right-3.5 top-full mt-1.5 z-50 rounded-md border px-2.5 py-1.5 text-xs shadow-md max-w-xs truncate",
            queueNotice.kind === "error"
              ? "bg-card border-destructive/40 text-destructive"
              : "bg-card border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
          )}
          title={queueNotice.text}
        >
          {queueNotice.text}
        </div>
      )}

      <Dialog
        open={confirmClearOpen}
        onOpenChange={(open) => {
          setClearError("");
          setConfirmClearOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Clear Completed Downloads</DialogTitle>
            <DialogDescription>
              Remove {completedCount} completed item{completedCount === 1 ? "" : "s"} from the list? Failed downloads and local files on disk will be kept.
            </DialogDescription>
          </DialogHeader>
          {clearError && (
            <p role="alert" className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5">
              {clearError}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setClearError("");
                setConfirmClearOpen(false);
              }}
              disabled={isClearing}
            >
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void handleConfirmClear()} disabled={isClearing}>
              {isClearing ? "Clearing..." : "Clear Completed"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </header>
  );
}
