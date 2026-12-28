"use client";

import { useState, useEffect, useRef } from "react";
import {
  KeyRound,
  CheckCircle2,
  AlertCircle,
  Copy,
  Eye,
  EyeOff,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Plug,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { copyTextToClipboard } from "@/lib/downloadUiHelpers";
import {
  getBridgeConfig,
  getNativeMessagingStatus,
  isTauri,
  regenerateBridgeToken,
  registerNativeMessagingOrigins,
  setAllowedExtensionIds,
  type BridgeConfig,
  type NativeMessagingStatus,
} from "@/lib/platform";
import { cn } from "@/lib/utils";

const NATIVE_MESSAGING_HOST_NAME = "com.purrfectsoftwareltd.pdm";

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

  const [legacyOpen, setLegacyOpen] = useState(false);
  const [bridgeConfig, setBridgeConfig] = useState<BridgeConfig | null>(null);
  const [revealToken, setRevealToken] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [isRegeneratingToken, setIsRegeneratingToken] = useState(false);
  const [extensionIdsInput, setExtensionIdsInput] = useState("");
  const [bridgeStatus, setBridgeStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [bridgeMessage, setBridgeMessage] = useState("");

  const tokenCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bridgeStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (tokenCopyTimerRef.current) clearTimeout(tokenCopyTimerRef.current);
      if (bridgeStatusTimerRef.current) clearTimeout(bridgeStatusTimerRef.current);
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

    getBridgeConfig()
      .then((cfg) => {
        if (active && cfg) {
          setBridgeConfig(cfg);
          setExtensionIdsInput(cfg.allowedExtensionIds.join("\n"));
        }
      })
      .catch((err) => {
        if (active) {
          setBridgeStatus("error");
          setBridgeMessage(err instanceof Error ? err.message : "Failed to load bridge configuration.");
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
          ? `Registered ${saved.length} extra Chrome origin(s).`
          : "Updated native messaging registration."
      );
      if (nativeTimerRef.current) clearTimeout(nativeTimerRef.current);
      nativeTimerRef.current = setTimeout(() => setNativeSaveState("idle"), 3500);
    } catch (err) {
      setNativeSaveState("error");
      setNativeMessage(err instanceof Error ? err.message : "Failed to register native messaging origins.");
    }
  };

  const handleCopyBridgeToken = async () => {
    if (!bridgeConfig?.token) return;
    const ok = await copyTextToClipboard(bridgeConfig.token);
    if (!ok) {
      setBridgeStatus("error");
      setBridgeMessage("Unable to copy pairing token to clipboard.");
      return;
    }
    setTokenCopied(true);
    if (tokenCopyTimerRef.current) clearTimeout(tokenCopyTimerRef.current);
    tokenCopyTimerRef.current = setTimeout(() => setTokenCopied(false), 2000);
  };

  const handleRegenerateBridgeToken = async () => {
    if (isRegeneratingToken) return;
    setIsRegeneratingToken(true);
    setBridgeStatus("idle");
    setBridgeMessage("");
    try {
      const nextToken = await regenerateBridgeToken();
      setBridgeConfig((prev) =>
        prev ? { ...prev, token: nextToken } : { token: nextToken, allowedExtensionIds: [], portRange: [0, 0] }
      );
      setRevealToken(true);
      setBridgeStatus("saved");
      setBridgeMessage("Pairing token regenerated. Update your browser extension with the new token.");
      if (bridgeStatusTimerRef.current) clearTimeout(bridgeStatusTimerRef.current);
      bridgeStatusTimerRef.current = setTimeout(() => setBridgeStatus("idle"), 4000);
    } catch (err) {
      setBridgeStatus("error");
      setBridgeMessage(err instanceof Error ? err.message : "Failed to regenerate pairing token.");
    } finally {
      setIsRegeneratingToken(false);
    }
  };

  const handleSaveExtensionIds = async () => {
    const parsedIds = parseListInput(extensionIdsInput);
    setBridgeStatus("saving");
    setBridgeMessage("");
    try {
      const savedIds = await setAllowedExtensionIds(parsedIds);
      setBridgeConfig((prev) =>
        prev ? { ...prev, allowedExtensionIds: savedIds } : { token: "", allowedExtensionIds: savedIds, portRange: [0, 0] }
      );
      setExtensionIdsInput(savedIds.join("\n"));
      setBridgeStatus("saved");
      setBridgeMessage(
        savedIds.length > 0
          ? `Saved ${savedIds.length} allowed extension ID(s).`
          : "Cleared allowed extension ID list."
      );
      if (bridgeStatusTimerRef.current) clearTimeout(bridgeStatusTimerRef.current);
      bridgeStatusTimerRef.current = setTimeout(() => setBridgeStatus("idle"), 3000);
    } catch (err) {
      setBridgeStatus("error");
      setBridgeMessage(err instanceof Error ? err.message : "Failed to update allowed extension IDs.");
    }
  };

  const isRegistered = Boolean(nativeStatus?.registered);

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-indigo-500 dark:text-indigo-400">
          <Plug className="h-4 w-4" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Browser Extension Bridge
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

      {/* Primary: Native Messaging Status */}
      <div className="space-y-2 text-xs">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>
            Host:{" "}
            <code className="font-mono text-foreground bg-muted px-1 py-0.5 rounded">
              {nativeStatus?.hostName || NATIVE_MESSAGING_HOST_NAME}
            </code>
          </span>
          {nativeStatus?.manifestPaths && nativeStatus.manifestPaths.length > 0 && (
            <span className="truncate" title={nativeStatus.manifestPaths.join("\n")}>
              {nativeStatus.manifestPaths.length} manifest(s) installed
            </span>
          )}
        </div>

        <div className="space-y-1.5 pt-1">
          <Label htmlFor="native-extra-origins" className="text-xs font-medium text-foreground">
            Extra Chrome / Chromium Dev Extension Origins
          </Label>
          <p className="text-[11px] text-muted-foreground">
            One origin per line (e.g. <code className="font-mono text-foreground">chrome-extension://abcdefghijklmnop...</code>) for unpacked dev builds.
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

      {/* Collapsible Legacy HTTP Bridge Fallback */}
      <div className="pt-2 border-t border-border/50">
        <button
          type="button"
          onClick={() => setLegacyOpen((v) => !v)}
          aria-expanded={legacyOpen}
          className="flex items-center justify-between w-full text-left py-1 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
        >
          <span className="flex items-center gap-1.5">
            {legacyOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            <KeyRound className="w-3.5 h-3.5" />
            Legacy HTTP Bridge Fallback
          </span>
          {bridgeConfig?.portRange && bridgeConfig.portRange[0] > 0 && (
            <span className="text-[10px] font-mono text-muted-foreground">
              Ports {bridgeConfig.portRange[0]}–{bridgeConfig.portRange[1]}
            </span>
          )}
        </button>

        {legacyOpen && (
          <div className="space-y-2.5 pt-2.5">
            <div className="space-y-1">
              <Label htmlFor="bridge-pairing-token" className="text-xs font-medium text-foreground">
                Pairing Token
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Paste this token into your browser extension options to authenticate legacy HTTP bridge requests.
              </p>
              <div className="flex gap-2">
                <Input
                  id="bridge-pairing-token"
                  type={revealToken ? "text" : "password"}
                  readOnly
                  value={bridgeConfig?.token || ""}
                  placeholder={isTauri() ? "Loading token..." : "Available in desktop app"}
                  className="bg-background border-border text-foreground text-xs h-8 font-mono"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setRevealToken((v) => !v)}
                  disabled={!bridgeConfig?.token}
                  aria-label={revealToken ? "Hide pairing token" : "Reveal pairing token"}
                  className="h-8 shrink-0 text-xs gap-1"
                >
                  {revealToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {revealToken ? "Hide" : "Reveal"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopyBridgeToken()}
                  disabled={!bridgeConfig?.token}
                  className="h-8 shrink-0 text-xs gap-1"
                >
                  <Copy className="w-3.5 h-3.5" />
                  {tokenCopied ? "Copied" : "Copy"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleRegenerateBridgeToken()}
                  disabled={!isTauri() || isRegeneratingToken}
                  className="h-8 shrink-0 text-xs gap-1"
                >
                  <RefreshCw className={cn("w-3.5 h-3.5", isRegeneratingToken && "animate-spin")} />
                  Regenerate
                </Button>
              </div>
            </div>

            <div className="pt-2 border-t border-border/50 space-y-1.5">
              <Label htmlFor="bridge-extension-ids" className="text-xs font-medium text-foreground">
                Allowed Extension IDs
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Comma- or newline-separated browser extension IDs permitted to connect to the local HTTP bridge.
              </p>
              <textarea
                id="bridge-extension-ids"
                rows={2}
                value={extensionIdsInput}
                onChange={(e) => {
                  setExtensionIdsInput(e.target.value);
                  if (bridgeStatus === "saved" || bridgeStatus === "error") {
                    setBridgeStatus("idle");
                  }
                }}
                disabled={!isTauri()}
                placeholder="e.g. abcdefghijklmnopqrstuvwxyz123456"
                className="w-full rounded-md bg-background border border-border px-3 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:opacity-50"
              />
              <div className="flex items-center justify-between gap-2">
                <div className="min-h-4">
                  {bridgeStatus === "error" && bridgeMessage && (
                    <p className="text-xs text-red-500 flex items-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      {bridgeMessage}
                    </p>
                  )}
                  {bridgeStatus === "saved" && bridgeMessage && (
                    <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      {bridgeMessage}
                    </p>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleSaveExtensionIds()}
                  disabled={!isTauri() || bridgeStatus === "saving"}
                  className="h-8 text-xs shrink-0"
                >
                  {bridgeStatus === "saving" ? "Saving..." : "Save IDs"}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
