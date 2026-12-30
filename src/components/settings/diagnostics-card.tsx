"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Activity,
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { isTauri } from "@/lib/platform";
import {
  checkPdmLatestRelease,
  formatBinarySourceLabel,
  formatDiagnosticsBundle,
  getBinarySourceBadgeClasses,
  getDiagnosticsReport,
  getYtdlpDiagnostic,
  isSafePdmReleaseUrl,
  resetYtdlpManaged,
  updateYtdlpManaged,
  type DiagnosticsReport,
  type PdmReleaseCheck,
} from "@/lib/diagnostics";
import { cn } from "@/lib/utils";

export function DiagnosticsCard({
  initialReport = null,
}: {
  initialReport?: DiagnosticsReport | null;
}) {
  const isDesktop = isTauri();
  const [report, setReport] = useState<DiagnosticsReport | null>(initialReport);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);

  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [releaseCheck, setReleaseCheck] = useState<PdmReleaseCheck | null>(null);

  const [updatingYtdlp, setUpdatingYtdlp] = useState(false);
  const [resettingYtdlp, setResettingYtdlp] = useState(false);

  const refreshReport = useCallback(async () => {
    if (!isDesktop) return;
    setLoading(true);
    setErrorMessage("");
    try {
      const next = await getDiagnosticsReport();
      if (next) setReport(next);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to load diagnostics report."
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
          setErrorMessage(
            err instanceof Error
              ? err.message
              : "Failed to load diagnostics report."
          );
        }
      });

    return () => {
      active = false;
    };
  }, [isDesktop, initialReport]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [copied]);

  const handleCopyBundle = async () => {
    if (!report) return;
    setErrorMessage("");
    try {
      await navigator.clipboard.writeText(formatDiagnosticsBundle(report));
      setCopied(true);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to copy diagnostics report."
      );
    }
  };

  const handleCheckPdmRelease = async () => {
    if (!isDesktop) return;
    setCheckingUpdate(true);
    setErrorMessage("");
    setActionMessage("");
    try {
      const res = await checkPdmLatestRelease();
      setReleaseCheck(res);
      setActionMessage(
        res.updateAvailable
          ? `Newer release available: ${res.latestVersion}`
          : `You are up to date (${res.currentVersion}).`
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to check for updates."
      );
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleUpdateYtdlp = async () => {
    if (!isDesktop) return;
    setUpdatingYtdlp(true);
    setErrorMessage("");
    setActionMessage("");
    try {
      const res = await updateYtdlpManaged();
      setActionMessage(
        `Installed managed yt-dlp ${res.version} (SHA-256 verified).`
      );
      await refreshReport();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to update yt-dlp."
      );
    } finally {
      setUpdatingYtdlp(false);
    }
  };

  const handleResetYtdlp = async () => {
    if (!isDesktop) return;
    setResettingYtdlp(true);
    setErrorMessage("");
    setActionMessage("");
    try {
      const removed = await resetYtdlpManaged();
      setActionMessage(
        removed
          ? "Removed managed yt-dlp override. Reverted to system/bundled binary."
          : "No managed yt-dlp override was present."
      );
      await refreshReport();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to reset yt-dlp override."
      );
    } finally {
      setResettingYtdlp(false);
    }
  };

  const ytdlp = getYtdlpDiagnostic(report);
  const ytdlpSource = ytdlp?.source;
  const logCount = report?.logs.length ?? 0;

  return (
    <section className="bg-card/70 border border-border rounded-xl px-3.5 py-2.5 space-y-3">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-indigo-500 dark:text-indigo-400">
          <Activity className="h-4 w-4 shrink-0" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Diagnostics &amp; Health
          </h2>
        </div>

        <div className="flex items-center gap-1.5">
          {!isDesktop && !report && (
            <Badge
              variant="outline"
              className="text-[10px] py-0 px-2 font-medium bg-muted text-muted-foreground border-border"
            >
              Desktop only
            </Badge>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs gap-1"
            onClick={() => void refreshReport()}
            disabled={!isDesktop || loading}
          >
            {loading ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <RefreshCw className="w-3 h-3" />
            )}
            Refresh
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs gap-1"
            onClick={() => void handleCopyBundle()}
            disabled={!report}
          >
            {copied ? (
              <Check className="w-3 h-3 text-emerald-500" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            {copied ? "Copied" : "Copy Redacted Report"}
          </Button>
        </div>
      </div>

      {/* App & Bridge Summary */}
      {report && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <div className="bg-muted/30 border border-border rounded-lg px-2.5 py-2 space-y-1">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground font-medium">
              App Version
            </p>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono font-medium text-foreground">
                v{report.appVersion}
              </span>
              <span className="text-[10px] text-muted-foreground font-mono">
                {report.platform}/{report.arch}
              </span>
            </div>
            <div className="flex items-center gap-2 pt-0.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[10px] gap-1"
                onClick={() => void handleCheckPdmRelease()}
                disabled={!isDesktop || checkingUpdate}
              >
                {checkingUpdate && <Loader2 className="w-2.5 h-2.5 animate-spin" />}
                Check for Updates
              </Button>
              {releaseCheck &&
                releaseCheck.updateAvailable &&
                isSafePdmReleaseUrl(releaseCheck.releaseUrl) && (
                  <a
                    href={releaseCheck.releaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-0.5 text-[10px] font-medium text-primary hover:underline"
                  >
                    {releaseCheck.latestVersion}
                    <ExternalLink className="w-2.5 h-2.5" />
                  </a>
                )}
            </div>
          </div>

          <div className="bg-muted/30 border border-border rounded-lg px-2.5 py-2 space-y-1">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground font-medium">
              aria2 RPC Engine
            </p>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-foreground">
                {report.aria2Port > 0
                  ? `127.0.0.1:${report.aria2Port}`
                  : "Not running"}
              </span>
              <Badge
                variant="outline"
                className={cn(
                  "text-[10px] py-0 px-1.5 font-medium",
                  report.aria2Port > 0 && !report.aria2Error
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
                    : "bg-destructive/15 text-destructive border-destructive/30"
                )}
              >
                {report.aria2Port > 0 && !report.aria2Error ? "Healthy" : "Issue"}
              </Badge>
            </div>
            {report.aria2Error && (
              <p className="text-[10px] text-destructive break-words line-clamp-2">
                {report.aria2Error}
              </p>
            )}
          </div>

          <div className="bg-muted/30 border border-border rounded-lg px-2.5 py-2 space-y-1">
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground font-medium">
              Native Messaging
            </p>
            <div className="flex items-center justify-between gap-2">
              <span className="text-foreground">
                {report.nativeMessaging.manifestCount} manifest
                {report.nativeMessaging.manifestCount === 1 ? "" : "s"}
              </span>
              <Badge
                variant="outline"
                className={cn(
                  "text-[10px] py-0 px-1.5 font-medium",
                  report.nativeMessaging.registered
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
                    : "bg-muted text-muted-foreground border-border"
                )}
              >
                {report.nativeMessaging.registered ? "Connected" : "Not connected"}
              </Badge>
            </div>
            <p className="text-[10px] text-muted-foreground truncate font-mono">
              {report.nativeMessaging.hostName || "—"}
            </p>
          </div>
        </div>
      )}

      {/* Engine & Sidecar Table */}
      {report && (
        <div className="border border-border rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-muted/40 text-[10px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="text-left font-medium px-2.5 py-1.5">Binary</th>
                  <th className="text-left font-medium px-2.5 py-1.5">Source</th>
                  <th className="text-left font-medium px-2.5 py-1.5">Version</th>
                  <th className="text-left font-medium px-2.5 py-1.5">Path</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {report.binaries.map((bin) => (
                  <tr key={bin.name} className="bg-card/40">
                    <td className="px-2.5 py-1.5 font-mono font-medium text-foreground whitespace-nowrap">
                      {bin.name}
                    </td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      <Badge
                        variant="outline"
                        className={cn(
                          "text-[10px] py-0 px-1.5 font-medium",
                          getBinarySourceBadgeClasses(bin.source)
                        )}
                      >
                        {formatBinarySourceLabel(bin.source)}
                      </Badge>
                    </td>
                    <td className="px-2.5 py-1.5 font-mono text-foreground/90 whitespace-nowrap">
                      {bin.version || "—"}
                    </td>
                    <td
                      className="px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground max-w-[260px] truncate"
                      title={bin.path || undefined}
                    >
                      {bin.path || "Not found"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* yt-dlp Management */}
      {report && (
        <div className="bg-muted/30 border border-border rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5 min-w-0">
            <p className="text-xs font-medium text-foreground">
              yt-dlp Management
            </p>
            <p className="text-[11px] text-muted-foreground">
              {ytdlpSource === "system" &&
                "Managed by system package manager. Install a user-local managed override without modifying system files."}
              {ytdlpSource === "managed" &&
                `Using user-managed override${
                  report.ytdlpManagedOverride.version
                    ? ` (${report.ytdlpManagedOverride.version})`
                    : ""
                }. System binaries are untouched.`}
              {(ytdlpSource === "bundled" || ytdlpSource === "missing") &&
                "Download a SHA-256 verified yt-dlp build into app data."}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {ytdlpSource === "system" ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs gap-1"
                onClick={() => void handleUpdateYtdlp()}
                disabled={!isDesktop || updatingYtdlp || resettingYtdlp}
              >
                {updatingYtdlp ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Download className="w-3 h-3" />
                )}
                Install Managed Override
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs gap-1"
                onClick={() => void handleUpdateYtdlp()}
                disabled={!isDesktop || updatingYtdlp || resettingYtdlp}
              >
                {updatingYtdlp ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Download className="w-3 h-3" />
                )}
                Update yt-dlp
              </Button>
            )}
            {ytdlpSource === "managed" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs gap-1"
                onClick={() => void handleResetYtdlp()}
                disabled={!isDesktop || resettingYtdlp || updatingYtdlp}
              >
                {resettingYtdlp ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <RotateCcw className="w-3 h-3" />
                )}
                Reset to System/Bundled
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Status / Error feedback */}
      {actionMessage && (
        <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
          <Check className="w-3.5 h-3.5 shrink-0" />
          <span>{actionMessage}</span>
        </p>
      )}
      {errorMessage && (
        <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </p>
      )}

      {/* Collapsible Redacted Logs */}
      {report && (
        <div className="border border-border rounded-lg overflow-hidden">
          <button
            type="button"
            onClick={() => setLogsOpen((prev) => !prev)}
            className="w-full flex items-center justify-between px-2.5 py-1.5 text-xs font-medium text-foreground bg-muted/40 hover:bg-muted/60 transition-colors"
            aria-expanded={logsOpen}
          >
            <span className="flex items-center gap-1.5">
              {logsOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
              )}
              Redacted Logs ({logCount})
            </span>
            <span className="text-[10px] text-muted-foreground font-normal">
              Bounded 200-entry ring buffer
            </span>
          </button>
          {logsOpen && (
            <div className="max-h-48 overflow-y-auto bg-background/60 p-2 font-mono text-[10px] space-y-1">
              {logCount === 0 ? (
                <p className="text-muted-foreground italic">No log entries yet.</p>
              ) : (
                report.logs.map((entry, idx) => (
                  <div
                    key={`${entry.timestamp}-${idx}`}
                    className="flex gap-1.5 leading-snug break-all"
                  >
                    <span className="text-muted-foreground shrink-0">
                      {entry.timestamp}
                    </span>
                    <span
                      className={cn(
                        "uppercase shrink-0 font-semibold",
                        entry.level === "error"
                          ? "text-destructive"
                          : entry.level === "warn"
                            ? "text-amber-500"
                            : "text-emerald-600 dark:text-emerald-400"
                      )}
                    >
                      [{entry.level}]
                    </span>
                    <span className="text-indigo-500 dark:text-indigo-400 shrink-0">
                      {entry.target}:
                    </span>
                    <span className="text-foreground/90">{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
