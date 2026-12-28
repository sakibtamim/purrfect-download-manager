"use client";

import { useState, useEffect, useRef } from "react";
import { CheckCircle2, AlertCircle, Plug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  getNativeMessagingStatus,
  isTauri,
  registerNativeMessagingOrigins,
  type NativeMessagingStatus,
} from "@/lib/platform";
import { cn } from "@/lib/utils";

const NATIVE_MESSAGING_HOST_NAME = "com.purrfectsoftwareltd.pdm";
const PACKAGED_EXTENSION_ID = "jhkmpggcjoeiamjmefgeimckfjbiahdk";

function parseListInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const item = part.trim();
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function ExtensionBridgeCard() {
  const [nativeStatus, setNativeStatus] = useState<NativeMessagingStatus | null>(null);
  const [extraOriginsInput, setExtraOriginsInput] = useState("");
  const [nativeSaveState, setNativeSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [nativeMessage, setNativeMessage] = useState("");

  const nativeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (nativeTimerRef.current) clearTimeout(nativeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    getNativeMessagingStatus()
      .then((status) => {
        if (!active || !status) return;
        setNativeStatus(status);
        setExtraOriginsInput(status.extraOrigins.join("\n"));
      })
      .catch((err) => {
        if (active) {
          setNativeSaveState("error");
          setNativeMessage(err instanceof Error ? err.message : "Failed to load native messaging status.");
        }
      });

    return () => {
      active = false;
    };
  }, []);

  const handleSaveNativeOrigins = async () => {
    const origins = parseListInput(extraOriginsInput);
    setNativeSaveState("saving");
    setNativeMessage("");
    try {
      const saved = await registerNativeMessagingOrigins(origins);
      setNativeStatus((prev) =>
        prev
          ? { ...prev, registered: true, extraOrigins: saved }
          : { registered: true, hostName: NATIVE_MESSAGING_HOST_NAME, manifestPaths: [], extraOrigins: saved }
      );
      setExtraOriginsInput(saved.join("\n"));
      setNativeSaveState("saved");
      setNativeMessage(
        saved.length > 0
          ? `Registered ${saved.length} extra dev origin(s).`
          : "Updated native messaging registration."
      );
      if (nativeTimerRef.current) clearTimeout(nativeTimerRef.current);
      nativeTimerRef.current = setTimeout(() => setNativeSaveState("idle"), 3500);
    } catch (err) {
      setNativeSaveState("error");
      setNativeMessage(err instanceof Error ? err.message : "Failed to register native messaging origins.");
    }
  };

  const isRegistered = Boolean(nativeStatus?.registered);
  const manifestPaths = nativeStatus?.manifestPaths ?? [];

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-indigo-500 dark:text-indigo-400">
          <Plug className="h-4 w-4" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Browser Extension (Native Messaging)
          </h2>
        </div>
        <Badge
          variant="outline"
          className={cn(
            "text-[10px] py-0 px-2 font-medium",
            isRegistered
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
              : "bg-muted text-muted-foreground border-border"
          )}
        >
          {isTauri() ? (isRegistered ? "Registered" : "Not registered") : "Desktop only"}
        </Badge>
      </div>

      <div className="space-y-2.5 text-xs">
        <div className="space-y-1 text-[11px] text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              Host:{" "}
              <code className="font-mono text-foreground bg-muted px-1 py-0.5 rounded">
                {nativeStatus?.hostName || NATIVE_MESSAGING_HOST_NAME}
              </code>
            </span>
            {manifestPaths.length > 0 && (
              <span>
                {manifestPaths.length} browser manifest{manifestPaths.length === 1 ? "" : "s"} detected
              </span>
            )}
          </div>
          {manifestPaths.length > 0 && (
            <ul className="space-y-0.5 pl-3 list-disc font-mono text-[10px] text-muted-foreground/90">
              {manifestPaths.map((manifestPath) => (
                <li key={manifestPath} className="break-all">
                  {manifestPath}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-1.5 pt-1 border-t border-border/50">
          <Label htmlFor="native-extra-origins" className="text-xs font-medium text-foreground">
            Extra Chrome / Brave Dev Origins
          </Label>
          <p className="text-[11px] text-muted-foreground">
            The packaged extension ID (
            <code className="font-mono text-foreground">{PACKAGED_EXTENSION_ID}</code>) is built in automatically. Add
            one origin per line (e.g.{" "}
            <code className="font-mono text-foreground">chrome-extension://abcdefghijklmnop...</code>) only for extra
            unpacked dev builds.
          </p>
          <textarea
            id="native-extra-origins"
            rows={2}
            value={extraOriginsInput}
            onChange={(e) => {
              setExtraOriginsInput(e.target.value);
              if (nativeSaveState === "saved" || nativeSaveState === "error") {
                setNativeSaveState("idle");
              }
            }}
            disabled={!isTauri()}
            placeholder="chrome-extension://..."
            className="w-full rounded-md bg-background border border-border px-3 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:opacity-50"
          />
          <div className="flex items-center justify-between gap-2">
            <div className="min-h-4">
              {nativeSaveState === "error" && nativeMessage && (
                <p className="text-xs text-red-500 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  {nativeMessage}
                </p>
              )}
              {nativeSaveState === "saved" && nativeMessage && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  {nativeMessage}
                </p>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleSaveNativeOrigins()}
              disabled={!isTauri() || nativeSaveState === "saving"}
              className="h-8 text-xs shrink-0"
            >
              {nativeSaveState === "saving" ? "Registering..." : "Save Origins"}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
