"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, LogOut, MoonStar, Power } from "lucide-react";
import { useAppStore, type PostQueueCountdownAction } from "@/store";
import { isTauri } from "@/lib/platform";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

export const POST_QUEUE_COUNTDOWN_SECONDS = 20;

const ACTION_META: Record<
  PostQueueCountdownAction,
  { title: string; verb: string; icon: typeof Power }
> = {
  quit: {
    title: "Quit Application",
    verb: "quit Purrfect Download Manager",
    icon: LogOut,
  },
  sleep: {
    title: "Sleep Computer",
    verb: "put this computer to sleep",
    icon: MoonStar,
  },
  shutdown: {
    title: "Shut Down Computer",
    verb: "shut down this computer",
    icon: Power,
  },
};

function PostQueueCountdownDialog({
  pendingAction,
  onCancel,
}: {
  pendingAction: PostQueueCountdownAction;
  onCancel: () => void;
}) {
  const [deadline] = useState(() => Date.now() + POST_QUEUE_COUNTDOWN_SECONDS * 1000);
  const [secondsRemaining, setSecondsRemaining] = useState(POST_QUEUE_COUNTDOWN_SECONDS);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState("");
  const hasFiredRef = useRef(false);
  const isRunningRef = useRef(false);

  useEffect(() => {
    if (isTauri()) {
      void invoke("raise_window").catch(console.debug);
    }
  }, []);

  const executeAction = useCallback(
    async (action: PostQueueCountdownAction, forceRetry = false) => {
      if (isRunningRef.current) return;
      if (!forceRetry && hasFiredRef.current) return;
      isRunningRef.current = true;
      hasFiredRef.current = true;

      if (!isTauri()) {
        isRunningRef.current = false;
        setError("Post-queue system actions require the desktop app.");
        return;
      }

      setIsRunning(true);
      setError("");
      try {
        await invoke("execute_post_queue_action", { action });
        onCancel();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message || `Failed to execute ${action}.`);
      } finally {
        isRunningRef.current = false;
        setIsRunning(false);
      }
    },
    [onCancel]
  );

  useEffect(() => {
    if (isRunning || error || hasFiredRef.current) return;
    const tick = () => {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        window.clearInterval(interval);
        setSecondsRemaining(0);
        void executeAction(pendingAction);
        return true;
      }
      setSecondsRemaining(Math.ceil(remainingMs / 1000));
      return false;
    };
    const interval = window.setInterval(() => {
      tick();
    }, 250);
    if (tick()) {
      window.clearInterval(interval);
    }
    return () => window.clearInterval(interval);
  }, [deadline, pendingAction, isRunning, error, executeAction]);

  const meta = ACTION_META[pendingAction];
  const Icon = meta.icon;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isRunning) {
          onCancel();
        }
      }}
    >
      <DialogContent
        className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md"
        showCloseButton={!isRunning}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon className="h-4 w-4 text-primary shrink-0" />
            <span>{meta.title}</span>
          </DialogTitle>
          <DialogDescription>
            All queued downloads have finished. Purrfect Download Manager will {meta.verb} in{" "}
            <strong className="text-foreground tabular-nums">{secondsRemaining}s</strong>.
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-center">
          <div className="text-2xl font-bold tabular-nums text-foreground">
            {secondsRemaining}
          </div>
          <div className="text-xs text-muted-foreground">
            {error
              ? "Automatic action paused due to an error."
              : "Click Cancel to abort or start a new download to stop the timer."}
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-xs text-destructive"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span className="break-words">{error}</span>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onCancel} disabled={isRunning}>
            Cancel
          </Button>
          <Button
            variant={pendingAction === "shutdown" ? "destructive" : "default"}
            onClick={() => void executeAction(pendingAction, true)}
            disabled={isRunning}
          >
            {isRunning ? "Running..." : error ? "Retry Now" : "Run Now"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PostQueueCountdown() {
  const pendingAction = useAppStore((state) => state.pendingPostQueueAction);
  const cancelPostQueueCountdown = useAppStore((state) => state.cancelPostQueueCountdown);

  if (!pendingAction) return null;

  return (
    <PostQueueCountdownDialog
      key={pendingAction}
      pendingAction={pendingAction}
      onCancel={cancelPostQueueCountdown}
    />
  );
}
