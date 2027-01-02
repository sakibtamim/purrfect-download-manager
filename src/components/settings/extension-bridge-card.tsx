"use client";

import { useState, useEffect } from "react";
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
  const statusLabel = isDesktop
    ? isRegistered
      ? "Connected"
      : "Not connected"
    : "Desktop only";
  const detail = errorMessage
    ? errorMessage
    : isDesktop && isRegistered && browserCount > 0
      ? `Detected in ${browserCount} browser${browserCount === 1 ? "" : "s"}`
      : undefined;

  return (
    <Badge
      variant="outline"
      title={detail}
      aria-label={detail ? `${statusLabel}: ${detail}` : statusLabel}
      className={cn(
        "text-[10px] py-0 px-2 font-medium shrink-0",
        isDesktop && isRegistered
          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
          : "bg-muted text-muted-foreground border-border"
      )}
    >
      {statusLabel}
    </Badge>
  );
}
