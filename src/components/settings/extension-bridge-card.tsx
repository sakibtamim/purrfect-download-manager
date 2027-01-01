"use client";

import { useState, useEffect } from "react";
import { AlertCircle, Plug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatInvokeError } from "@/lib/diagnostics";
import {
  getNativeMessagingStatus,
  isTauri,
  type NativeMessagingStatus,
} from "@/lib/platform";
import { cn } from "@/lib/utils";

function useNativeMessagingBridgeStatus() {
  const [nativeStatus, setNativeStatus] = useState<NativeMessagingStatus | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const isDesktop = isTauri();

  useEffect(() => {
    if (!isDesktop) return;
    let active = true;

    getNativeMessagingStatus()
      .then((status) => {
        if (!active || !status) return;
        setNativeStatus(status);
      })
      .catch((err) => {
        if (active) {
          setErrorMessage(
            formatInvokeError(err, "Unable to check browser extension status.")
          );
        }
      });

    return () => {
      active = false;
    };
  }, [isDesktop]);

  return {
    isDesktop,
    isRegistered: Boolean(nativeStatus?.registered),
    browserCount: nativeStatus?.manifestPaths.length ?? 0,
    errorMessage,
  };
}

export function ExtensionBridgeStatusBadge() {
  const { isDesktop, isRegistered, browserCount, errorMessage } =
    useNativeMessagingBridgeStatus();

  return (
    <Badge
      variant="outline"
      title={
        errorMessage
          ? errorMessage
          : isDesktop && isRegistered && browserCount > 0
            ? `Detected in ${browserCount} browser${browserCount === 1 ? "" : "s"}`
            : undefined
      }
      className={cn(
        "text-[10px] py-0 px-2 font-medium shrink-0",
        isDesktop && isRegistered
          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
          : "bg-muted text-muted-foreground border-border"
      )}
    >
      {isDesktop ? (isRegistered ? "Connected" : "Not connected") : "Desktop only"}
    </Badge>
  );
}

export function ExtensionBridgeCard() {
  const { errorMessage } = useNativeMessagingBridgeStatus();

  return (
    <section className="bg-card/70 border border-border rounded-xl px-3.5 py-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-indigo-500 dark:text-indigo-400">
          <Plug className="h-4 w-4 shrink-0" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Browser Extension
          </h2>
        </div>
        <ExtensionBridgeStatusBadge />
      </div>

      {errorMessage && (
        <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </p>
      )}
    </section>
  );
}
