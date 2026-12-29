"use client";

import { useAppStore } from "@/store";
import { useThemeStore } from "@/store/themeStore";
import { aria2Client } from "@/lib/aria2Client";
import {
  Activity,
  DownloadCloud,
  Gauge,
  Pause,
  Play,
  Plus,
  Trash2,
  Sun,
  Moon,
  Cat,
  AlertCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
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

export function DashboardHeader() {
  const activeCount = useAppStore((state) => state.active.length);
  const completedCount = useAppStore((state) => state.completed.length);
  const globalSpeed = useAppStore((state) => state.globalSpeed);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const setSpeedLimit = useAppStore((state) => state.setSpeedLimit);
  const pauseAllDownloads = useAppStore((state) => state.pauseAllDownloads);
  const resumeAllDownloads = useAppStore((state) => state.resumeAllDownloads);
  const clearCompletedDownloads = useAppStore((state) => state.clearCompletedDownloads);
  const isPlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const togglePlayfulMode = useAppStore((state) => state.togglePlayfulMode);
  const engineStatus = useAppStore((state) => state.engineStatus);
  const engineError = useAppStore((state) => state.engineError);
  const setAddDownloadOpen = useAppStore((state) => state.setAddDownloadOpen);

  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const setTheme = useThemeStore((state) => state.setTheme);

  const [limitInput, setLimitInput] = useState("");
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [clearError, setClearError] = useState("");

  useEffect(() => {
    let isMounted = true;
    aria2Client
      .getGlobalOption()
      .then((opts) => {
        if (!isMounted || !opts) return;
        const raw = opts["max-overall-download-limit"];
        if (typeof raw === "string") {
          const bytes = parseInt(raw, 10);
          if (Number.isFinite(bytes) && bytes > 0) {
            setLimitInput(String(Math.round(bytes / 1024)));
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

  const hasLiveSpeed = (Number(globalSpeed) || 0) > 0;

  const handleConfirmClear = async () => {
    setIsClearing(true);
    setClearError("");
    try {
      await clearCompletedDownloads();
      setConfirmClearOpen(false);
    } catch (err) {
      setClearError(err instanceof Error ? err.message : "Failed to clear completed downloads.");
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <header className="h-12 shrink-0 flex items-center justify-between gap-3 px-3.5 bg-background/90 glass border-b border-border select-none">
      {/* Left: Active badge + Queue actions */}
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-primary/10 text-primary border border-primary/20 text-xs font-medium shrink-0">
          <DownloadCloud className="h-3.5 w-3.5 shrink-0" />
          <span>Active: <strong className="font-semibold">{activeCount}</strong></span>
        </div>

        {engineStatus === "error" && (
          <div
            className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-destructive/15 text-destructive border border-destructive/30 text-xs font-semibold shrink-0"
            title={engineError || "Engine connection failure"}
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>Engine Offline</span>
          </div>
        )}

        <div className="flex items-center gap-0.5">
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
            onClick={() => void resumeAllDownloads().catch(console.warn)}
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
        </div>
      </div>

      {/* Right: Live speed, speed limit, theme toggles, Add Download */}
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 text-xs font-semibold shrink-0">
          <Activity className={cn("h-3.5 w-3.5 shrink-0", hasLiveSpeed && "animate-pulse")} />
          <span>{formatSpeed(globalSpeed, speedUnit)}</span>
        </div>

        <div className="flex items-center bg-muted/50 rounded-md border border-border px-2 py-0.5 focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20 transition-all text-xs h-7">
          <Gauge className="w-3.5 h-3.5 text-muted-foreground mr-1 shrink-0" />
          <input
            type="number"
            min="0"
            placeholder="Limit (KB/s)"
            aria-label="Download speed limit in kilobytes per second"
            className="bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground/60 w-18"
            value={limitInput}
            onChange={(e) => setLimitInput(e.target.value)}
            onBlur={(e) => {
              const kb = parseInt(e.target.value, 10);
              const normalized = isNaN(kb) || kb <= 0 ? "" : String(kb);
              setLimitInput(normalized);
              void setSpeedLimit(normalized ? String(kb * 1024) : "0").catch(console.warn);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
          />
        </div>

        <div className="w-px h-4 bg-border shrink-0" />

        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
            title={resolvedTheme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"}
            aria-label={resolvedTheme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"}
            onClick={() => void setTheme(resolvedTheme === "dark" ? "light" : "dark")}
          >
            {resolvedTheme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(
              "transition-colors",
              isPlayfulMode ? "text-primary bg-primary/10 hover:bg-primary/20" : "text-muted-foreground hover:text-foreground"
            )}
            title={isPlayfulMode ? "Disable Playful Mode" : "Enable Playful Mode 🐾"}
            aria-label={isPlayfulMode ? "Disable Playful Mode" : "Enable Playful Mode"}
            onClick={togglePlayfulMode}
          >
            <Cat className="h-3.5 w-3.5" />
          </Button>
        </div>

        <Button size="sm" className="gap-1.5 shadow-sm text-xs" onClick={() => setAddDownloadOpen(true)}>
          <Plus className="h-3.5 w-3.5" />
          New Download
        </Button>
      </div>

      <Dialog open={confirmClearOpen} onOpenChange={setConfirmClearOpen}>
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
            <Button variant="outline" onClick={() => setConfirmClearOpen(false)} disabled={isClearing}>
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
