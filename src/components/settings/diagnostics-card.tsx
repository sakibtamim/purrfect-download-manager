"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Film,
  Globe,
  HardDriveDownload,
  Loader2,
  Package,
  RefreshCw,
  RotateCcw,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { isTauri } from "@/lib/platform";
import {
  checkPdmLatestRelease,
  formatBinarySourceLabel,
  formatDiagnosticsBundle,
  formatInvokeError,
  getBinarySourceBadgeClasses,
  getDiagnosticsReport,
  isSafePdmReleaseUrl,
  resetYtdlpManaged,
  updateYtdlpManaged,
  type BinarySource,
  type DiagnosticsReport,
  type PdmReleaseCheck,
} from "@/lib/diagnostics";
import { cn } from "@/lib/utils";

const COPY_FEEDBACK_MS = 1800;

export function getFriendlySourceLabel(source: BinarySource): string {
  switch (source) {
    case "managed":
      return "Downloaded into app data (SHA-256 verified)";
    case "bundled":
      return "Built into Purrfect Download Manager";
    case "system":
      return "Installed on your system";
    case "missing":
      return "Not found on this device";
  }
}

function getBinaryIcon(name: string): LucideIcon {
  switch (name) {
    case "aria2c":
      return HardDriveDownload;
    case "yt-dlp":
      return Film;
    case "ffmpeg":
      return Cpu;
    case "node":
    case "deno":
      return Terminal;
    default:
      return Cpu;
  }
}

function getLogLevelBadgeClasses(level: string): string {
  switch (level.toLowerCase()) {
    case "error":
      return "bg-destructive/15 text-destructive border-destructive/30";
    case "warn":
    case "warning":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
    default:
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  }
}

export function DiagnosticsCard({
  initialReport = null,
  defaultShowTechnicalDetails = false,
  defaultShowPaths = false,
}: {
  initialReport?: DiagnosticsReport | null;
  defaultShowTechnicalDetails?: boolean;
  defaultShowPaths?: boolean;
}) {
  const isDesktop = isTauri();
  const techDetailsPanelId = useId();
  const pathsPanelId = useId();
  const logsPanelId = useId();
  const [report, setReport] = useState<DiagnosticsReport | null>(initialReport);
  const [loading, setLoading] = useState(false);
  const [diagError, setDiagError] = useState("");
  const [pathCopyError, setPathCopyError] = useState("");
  const [copiedBundle, setCopiedBundle] = useState(false);
  const [copiedPathName, setCopiedPathName] = useState<string | null>(null);
  const [techDetailsOpen, setTechDetailsOpen] = useState(
    defaultShowTechnicalDetails
  );
  const [pathsOpen, setPathsOpen] = useState(defaultShowPaths);
  const [logsOpen, setLogsOpen] = useState(false);

  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [releaseCheck, setReleaseCheck] = useState<PdmReleaseCheck | null>(null);
  const [updateError, setUpdateError] = useState("");

  const [updatingYtdlp, setUpdatingYtdlp] = useState(false);
  const [resettingYtdlp, setResettingYtdlp] = useState(false);
  const [ytdlpMessage, setYtdlpMessage] = useState("");
  const [ytdlpError, setYtdlpError] = useState("");

  const copiedBundleTimerRef = useRef<number | null>(null);
  const copiedPathTimerRef = useRef<number | null>(null);

  const refreshReport = useCallback(async () => {
    if (!isDesktop) return;
    setLoading(true);
    setDiagError("");
    setPathCopyError("");
    try {
      const next = await getDiagnosticsReport();
      if (next) setReport(next);
    } catch (err) {
      setDiagError(
        formatInvokeError(err, "Failed to load diagnostics report.")
      );
    } finally {
      setLoading(false);
    }
  }, [isDesktop]);

  useEffect(() => {
    if (!isDesktop || initialReport) return;
    let active = true;

    getDiagnosticsReport()
      .then((next) => {
        if (!active || !next) return;
        setReport(next);
      })
      .catch((err) => {
        if (active) {
          setDiagError(
            formatInvokeError(err, "Failed to load diagnostics report.")
          );
        }
      });

    return () => {
      active = false;
    };
  }, [isDesktop, initialReport]);

  useEffect(() => {
    return () => {
      if (copiedBundleTimerRef.current !== null) {
        window.clearTimeout(copiedBundleTimerRef.current);
      }
      if (copiedPathTimerRef.current !== null) {
        window.clearTimeout(copiedPathTimerRef.current);
      }
    };
  }, []);

  const handleCopyBundle = async () => {
    if (!report) return;
    setDiagError("");
    try {
      await navigator.clipboard.writeText(formatDiagnosticsBundle(report));
      if (copiedBundleTimerRef.current !== null) {
        window.clearTimeout(copiedBundleTimerRef.current);
      }
      setCopiedBundle(true);
      copiedBundleTimerRef.current = window.setTimeout(() => {
        setCopiedBundle(false);
        copiedBundleTimerRef.current = null;
      }, COPY_FEEDBACK_MS);
    } catch (err) {
      setDiagError(
        formatInvokeError(err, "Failed to copy diagnostics report.")
      );
    }
  };

  const handleCopyPath = async (binaryName: string, path: string) => {
    setPathCopyError("");
    try {
      await navigator.clipboard.writeText(path);
      setDiagError("");
      if (copiedPathTimerRef.current !== null) {
        window.clearTimeout(copiedPathTimerRef.current);
      }
      setCopiedPathName(binaryName);
      copiedPathTimerRef.current = window.setTimeout(() => {
        setCopiedPathName(null);
        copiedPathTimerRef.current = null;
      }, COPY_FEEDBACK_MS);
    } catch (err) {
      setPathCopyError(formatInvokeError(err, "Failed to copy binary path."));
    }
  };

  const handleCheckPdmRelease = async () => {
    if (!isDesktop) return;
    setCheckingUpdate(true);
    setUpdateError("");
    try {
      const res = await checkPdmLatestRelease();
      setReleaseCheck(res);
    } catch (err) {
      setUpdateError(formatInvokeError(err, "Failed to check for updates."));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleUpdateYtdlp = async () => {
    if (!isDesktop) return;
    setUpdatingYtdlp(true);
    setYtdlpError("");
    setYtdlpMessage("");
    try {
      const res = await updateYtdlpManaged();
      setYtdlpMessage(
        `Installed managed yt-dlp ${res.version} (SHA-256 verified).`
      );
      await refreshReport();
    } catch (err) {
      setYtdlpError(formatInvokeError(err, "Failed to update yt-dlp."));
    } finally {
      setUpdatingYtdlp(false);
    }
  };

  const handleResetYtdlp = async () => {
    if (!isDesktop) return;
    setResettingYtdlp(true);
    setYtdlpError("");
    setYtdlpMessage("");
    try {
      const removed = await resetYtdlpManaged();
      setYtdlpMessage(
        removed
          ? "Removed managed yt-dlp override. Reverted to system/bundled binary."
          : "No managed yt-dlp override was present."
      );
      await refreshReport();
    } catch (err) {
      setYtdlpError(formatInvokeError(err, "Failed to reset yt-dlp override."));
    } finally {
      setResettingYtdlp(false);
    }
  };

  const isAria2Healthy = Boolean(
    report && report.aria2Port > 0 && !report.aria2Error
  );
  const logCount = report?.logs.length ?? 0;

  return (
    <div className="grid gap-3.5 min-w-0">
      {/* Card 1: System Status & Updates */}
      <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3 min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-2.5 min-w-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary mt-0.5"
              aria-hidden="true"
            >
              <Package className="h-4 w-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <h2 className="text-sm font-semibold tracking-tight text-foreground tabular-nums">
                  {report ? `PDM v${report.appVersion}` : "System Status & Updates"}
                </h2>
                {report && (
                  <span className="inline-flex items-center rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                    {report.platform} · {report.arch}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {report
                  ? "Desktop runtime health and release status."
                  : isDesktop
                    ? "Loading desktop diagnostics…"
                    : "Runtime diagnostics and updates require the desktop app."}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!isDesktop && !report && (
              <Badge
                variant="outline"
                className="text-[10px] py-0.5 px-2 font-medium bg-muted text-muted-foreground border-border"
              >
                Desktop only
              </Badge>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs gap-1.5 shrink-0"
              onClick={() => void handleCheckPdmRelease()}
              disabled={!isDesktop || checkingUpdate}
            >
              {checkingUpdate ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
              )}
              Check for Updates
            </Button>
          </div>
        </div>

        {/* Inline Release Status */}
        {releaseCheck && (
          <div
            role="status"
            aria-live="polite"
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
              releaseCheck.updateAvailable
                ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
            )}
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              {releaseCheck.updateAvailable ? (
                <>
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0"
                    aria-hidden="true"
                  />
                  Update available: v{releaseCheck.latestVersion.replace(/^v/, "")}
                </>
              ) : (
                <>
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Up to date ({releaseCheck.currentVersion})
                </>
              )}
            </span>
            {releaseCheck.updateAvailable &&
              isSafePdmReleaseUrl(releaseCheck.releaseUrl) && (
                <a
                  href={releaseCheck.releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium underline-offset-2 hover:underline shrink-0"
                >
                  View release
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
          </div>
        )}

        {updateError && (
          <div
            role="alert"
            className="flex items-center gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{updateError}</span>
          </div>
        )}

        {/* Live Engine & Bridge Strip */}
        {report && (
          <div className="space-y-2 pt-0.5">
            <div className="grid grid-cols-1 min-[440px]:grid-cols-2 gap-2">
              <div className="rounded-lg border border-border/60 bg-background/50 px-2.5 py-2 space-y-1 min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-foreground truncate">
                    <HardDriveDownload
                      className="h-3.5 w-3.5 text-muted-foreground shrink-0"
                      aria-hidden="true"
                    />
                    Download Engine
                  </span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 text-[10px] font-medium shrink-0",
                      isAria2Healthy
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-destructive"
                    )}
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full shrink-0",
                        isAria2Healthy ? "bg-emerald-500" : "bg-destructive"
                      )}
                      aria-hidden="true"
                    />
                    {isAria2Healthy ? "Healthy" : "Offline"}
                  </span>
                </div>
                {isAria2Healthy ? (
                  <p className="text-[11px] text-muted-foreground">
                    Ready to download
                  </p>
                ) : report.aria2Error ? (
                  <p className="text-[11px] text-destructive break-words leading-snug">
                    {report.aria2Error}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    Engine is not running
                  </p>
                )}
              </div>

              <div className="rounded-lg border border-border/60 bg-background/50 px-2.5 py-2 space-y-1 min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-foreground truncate">
                    <Globe
                      className="h-3.5 w-3.5 text-muted-foreground shrink-0"
                      aria-hidden="true"
                    />
                    Browser Bridge
                  </span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 text-[10px] font-medium shrink-0",
                      report.nativeMessaging.registered
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-muted-foreground"
                    )}
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full shrink-0",
                        report.nativeMessaging.registered
                          ? "bg-emerald-500"
                          : "bg-muted-foreground/50"
                      )}
                      aria-hidden="true"
                    />
                    {report.nativeMessaging.registered
                      ? "Connected"
                      : "Not set up"}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {report.nativeMessaging.registered
                    ? "Browser integration ready"
                    : "Enable in Extension tab"}
                </p>
              </div>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setTechDetailsOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-expanded={techDetailsOpen}
                aria-controls={techDetailsPanelId}
              >
                {techDetailsOpen ? (
                  <ChevronDown
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                )}
                <span>
                  {techDetailsOpen
                    ? "Hide technical details"
                    : "Show technical details"}
                </span>
              </button>

              {techDetailsOpen && (
                <dl
                  id={techDetailsPanelId}
                  className="mt-2 grid grid-cols-1 space-y-1.5 rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-[11px]"
                >
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <dt className="text-muted-foreground shrink-0">
                      Local RPC:
                    </dt>
                    <dd className="min-w-0 break-all text-right font-mono text-foreground/90 tabular-nums">
                      {report.aria2Port > 0
                        ? `127.0.0.1:${report.aria2Port}`
                        : "Not running"}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <dt className="text-muted-foreground shrink-0">
                      Native Host:
                    </dt>
                    <dd
                      className="min-w-0 break-all text-right font-mono text-foreground/90"
                      title={report.nativeMessaging.hostName || undefined}
                    >
                      {report.nativeMessaging.hostName || "—"}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <dt className="text-muted-foreground shrink-0">
                      Manifests:
                    </dt>
                    <dd className="min-w-0 break-all text-right font-mono text-foreground/90 tabular-nums">
                      {report.nativeMessaging.manifestCount}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <dt className="text-muted-foreground shrink-0">
                      Custom origins:
                    </dt>
                    <dd className="min-w-0 break-all text-right font-mono text-foreground/90 tabular-nums">
                      {report.nativeMessaging.extraOriginCount}
                    </dd>
                  </div>
                </dl>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Card 2: Companion Binaries */}
      {report && (
        <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-2.5 min-w-0">
          <div className="flex items-start justify-between gap-2 min-w-0">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2 text-sky-500 dark:text-sky-400 min-w-0">
                <Cpu className="h-4 w-4 shrink-0" aria-hidden="true" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground truncate">
                  Companion Binaries
                </h2>
                <span className="inline-flex items-center rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums shrink-0">
                  {report.binaries.length}
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Helper tools that power downloads and media.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPathsOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/50 px-2 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={pathsOpen}
              aria-controls={pathsPanelId}
            >
              {pathsOpen ? (
                <ChevronDown
                  className="h-3 w-3 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <ChevronRight
                  className="h-3 w-3 shrink-0"
                  aria-hidden="true"
                />
              )}
              <span>{pathsOpen ? "Hide paths" : "Show paths"}</span>
            </button>
          </div>

          {pathCopyError && (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
            >
              <AlertCircle
                className="h-3.5 w-3.5 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <span className="min-w-0 break-words">{pathCopyError}</span>
            </div>
          )}

          <div id={pathsPanelId} className="divide-y divide-border/50">
            {report.binaries.map((bin) => {
              const Icon = getBinaryIcon(bin.name);
              const isYtdlp = bin.name === "yt-dlp";
              const isCopiedPath = copiedPathName === bin.name;

              return (
                <div
                  key={bin.name}
                  className="py-2.5 first:pt-1 last:pb-0.5 space-y-2 min-w-0"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/50 bg-muted/40 text-muted-foreground mt-0.5"
                      aria-hidden="true"
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </span>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-mono text-xs font-semibold text-foreground">
                            {bin.name}
                          </span>
                          {bin.version && (
                            <span className="inline-flex items-center rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] leading-none text-foreground/85 tabular-nums">
                              {bin.version}
                            </span>
                          )}
                        </div>
                        <Badge
                          variant="outline"
                          className={cn(
                            "text-[10px] py-0 px-1.5 font-medium shrink-0",
                            getBinarySourceBadgeClasses(bin.source)
                          )}
                        >
                          {formatBinarySourceLabel(bin.source)}
                        </Badge>
                      </div>

                      <p className="text-[11px] text-muted-foreground">
                        {getFriendlySourceLabel(bin.source)}
                      </p>

                      {pathsOpen && (
                        <div className="flex items-center gap-1 min-w-0">
                          <p
                            className={cn(
                              "font-mono text-[11px] truncate flex-1 min-w-0",
                              bin.path
                                ? "text-muted-foreground"
                                : "text-muted-foreground/70 italic"
                            )}
                            title={bin.path || undefined}
                          >
                            {bin.path || "Not found"}
                          </p>
                          {bin.path && (
                            <button
                              type="button"
                              onClick={() => void handleCopyPath(bin.name, bin.path!)}
                              aria-label={`Copy ${bin.name} path`}
                              title={isCopiedPath ? "Copied path" : "Copy path"}
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted/80 hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {isCopiedPath ? (
                                <Check
                                  className="h-3 w-3 text-emerald-500"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Copy className="h-3 w-3" aria-hidden="true" />
                              )}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Integrated yt-dlp management footer */}
                  {isYtdlp && (
                    <div className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2 space-y-2">
                      <p className="text-[11px] text-muted-foreground leading-relaxed">
                        {bin.source === "system" &&
                          "Managed by system package manager. Install a SHA-256 verified override in app data — system binaries stay untouched."}
                        {bin.source === "managed" &&
                          `SHA-256 verified override in app data${
                            report.ytdlpManagedOverride.version
                              ? ` (${report.ytdlpManagedOverride.version})`
                              : ""
                          } — system binaries stay untouched.`}
                        {(bin.source === "bundled" || bin.source === "missing") &&
                          "Download a SHA-256 verified yt-dlp override into app data — system binaries stay untouched."}
                      </p>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2.5 text-xs gap-1.5 bg-background/60"
                          onClick={() => void handleUpdateYtdlp()}
                          disabled={!isDesktop || updatingYtdlp || resettingYtdlp}
                        >
                          {updatingYtdlp ? (
                            <Loader2
                              className="h-3 w-3 animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <Download className="h-3 w-3" aria-hidden="true" />
                          )}
                          {bin.source === "system"
                            ? "Install Managed Override"
                            : "Update yt-dlp"}
                        </Button>

                        {bin.source === "managed" && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2.5 text-xs gap-1.5"
                            onClick={() => void handleResetYtdlp()}
                            disabled={
                              !isDesktop || resettingYtdlp || updatingYtdlp
                            }
                          >
                            {resettingYtdlp ? (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <RotateCcw className="h-3 w-3" aria-hidden="true" />
                            )}
                            Reset to System/Bundled
                          </Button>
                        )}
                      </div>

                      {ytdlpMessage && (
                        <p
                          role="status"
                          aria-live="polite"
                          className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-start gap-1.5"
                        >
                          <Check
                            className="h-3.5 w-3.5 shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 break-words">{ytdlpMessage}</span>
                        </p>
                      )}
                      {ytdlpError && (
                        <div
                          role="alert"
                          className="flex items-start gap-1.5 rounded-md border border-destructive/35 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
                        >
                          <AlertCircle
                            className="h-3.5 w-3.5 shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 break-words">{ytdlpError}</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Card 3: Diagnostics & Health (Report & Redacted Logs) */}
      <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 text-indigo-500 dark:text-indigo-400 min-w-0">
            <Activity className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground truncate">
              Diagnostics &amp; Health
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs gap-1.5"
              onClick={() => void refreshReport()}
              disabled={!isDesktop || loading}
            >
              {loading ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
              )}
              Refresh
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs gap-1.5"
              onClick={() => void handleCopyBundle()}
              disabled={!report}
            >
              {copiedBundle ? (
                <Check
                  className="h-3 w-3 text-emerald-500"
                  aria-hidden="true"
                />
              ) : (
                <Copy className="h-3 w-3" aria-hidden="true" />
              )}
              {copiedBundle ? "Copied" : "Copy Redacted Report"}
            </Button>
          </div>
        </div>

        {diagError && (
          <div
            role="alert"
            className="flex items-start gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
          >
            <AlertCircle
              className="h-3.5 w-3.5 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span className="min-w-0 break-words">{diagError}</span>
          </div>
        )}

        {report && (
          <div className="border border-border/70 rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setLogsOpen((prev) => !prev)}
              className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground bg-muted/35 hover:bg-muted/60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={logsOpen}
              aria-controls={logsPanelId}
            >
              <span className="flex items-start gap-1.5 min-w-0">
                {logsOpen ? (
                  <ChevronDown
                    className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronRight
                    className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                )}
                <span className="min-w-0">
                  <span className="inline-flex items-center gap-1.5">
                    <span>Redacted Logs</span>
                    <span className="inline-flex items-center rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums">
                      {logCount}
                    </span>
                  </span>
                  <span className="block text-[10.5px] font-normal text-muted-foreground">
                    Recent app events (personal info hidden).
                  </span>
                </span>
              </span>
              <span className="text-[10px] text-muted-foreground font-normal shrink-0">
                {logsOpen ? "Hide" : "Show"}
              </span>
            </button>

            {logsOpen && (
              <div id={logsPanelId} className="border-t border-border/60">
                {logCount === 0 ? (
                  <div className="bg-background/60 px-3 py-5 text-center space-y-0.5">
                    <p className="text-xs font-medium text-foreground/80">
                      No log entries yet
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      Recent engine and sidecar events will appear here.
                    </p>
                  </div>
                ) : (
                  <div className="max-h-52 overflow-y-auto divide-y divide-border/40 bg-background/60 font-mono text-[10.5px]">
                    {report.logs.map((entry, idx) => (
                      <div
                        key={`${entry.timestamp}-${entry.target}-${idx}`}
                        className="px-2.5 py-1.5 space-y-0.5 hover:bg-muted/25 transition-colors"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span
                            className={cn(
                              "inline-flex items-center rounded border px-1 py-px text-[9px] font-semibold uppercase leading-none shrink-0",
                              getLogLevelBadgeClasses(entry.level)
                            )}
                          >
                            {entry.level}
                          </span>
                          <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                            {entry.timestamp}
                          </span>
                          <span className="text-[10px] text-indigo-600 dark:text-indigo-400 truncate min-w-0">
                            {entry.target}
                          </span>
                        </div>
                        <p className="text-foreground/90 break-words leading-relaxed">
                          {entry.message}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
                <div className="border-t border-border/50 bg-muted/20 px-3 py-1.5 text-[10px] text-muted-foreground">
                  Bounded 200-entry buffer · secrets, tokens &amp; $HOME redacted
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
