import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./platform";

export type BinarySource = "managed" | "bundled" | "system" | "missing";

export interface BinaryDiagnostic {
  name: string;
  source: BinarySource;
  path?: string;
  version?: string;
}

export interface NativeMessagingSummary {
  registered: boolean;
  hostName: string;
  manifestCount: number;
  extraOriginCount: number;
}

export interface YtdlpManagedOverrideStatus {
  active: boolean;
  path?: string;
  version?: string;
}

export interface DiagnosticLogEntry {
  timestamp: string;
  level: string;
  target: string;
  message: string;
}

export interface DiagnosticsReport {
  appVersion: string;
  platform: string;
  arch: string;
  aria2Port: number;
  aria2Error?: string;
  binaries: BinaryDiagnostic[];
  nativeMessaging: NativeMessagingSummary;
  ytdlpManagedOverride: YtdlpManagedOverrideStatus;
  logs: DiagnosticLogEntry[];
}

export interface YtdlpUpdateResult {
  version: string;
  path: string;
  sha256: string;
  source: BinarySource;
}

export interface PdmReleaseCheck {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
}

const PDM_RELEASE_URL_PREFIX =
  "https://github.com/sakibtamim/purrfect-download-manager/";

export function formatBinarySourceLabel(source: BinarySource): string {
  switch (source) {
    case "managed":
      return "Managed";
    case "bundled":
      return "Bundled";
    case "system":
      return "System";
    case "missing":
      return "Missing";
  }
}

export function getBinarySourceBadgeClasses(source: BinarySource): string {
  switch (source) {
    case "managed":
      return "bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30";
    case "bundled":
      return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30";
    case "system":
      return "bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30";
    case "missing":
      return "bg-destructive/15 text-destructive border-destructive/30";
  }
}

export function isSafePdmReleaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.toString().startsWith(PDM_RELEASE_URL_PREFIX)
    );
  } catch {
    return false;
  }
}

export function getMissingBinaryHint(
  name: string,
  platform?: string
): string | null {
  if (platform?.trim().toLowerCase() !== "linux") {
    return null;
  }
  switch (name.trim().toLowerCase()) {
    case "aria2c":
    case "aria2":
      return "Install aria2 via apt, dnf, or pacman.";
    case "yt-dlp":
      return "Install yt-dlp via apt, dnf, or pacman.";
    case "ffmpeg":
      return "Install ffmpeg via apt, dnf, or pacman.";
    case "node":
      return "Install nodejs via apt, dnf, or pacman.";
    default:
      return null;
  }
}

export function getYtdlpDiagnostic(
  report: DiagnosticsReport | null
): BinaryDiagnostic | undefined {
  return report?.binaries.find((bin) => bin.name === "yt-dlp");
}

export function formatInvokeError(err: unknown, fallback: string): string {
  if (typeof err === "string") {
    const trimmed = err.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  }
  if (err instanceof Error) {
    const trimmed = err.message.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  }
  return fallback;
}

export function formatDiagnosticsBundle(report: DiagnosticsReport): string {
  const safeReport = {
    appVersion: report.appVersion,
    platform: report.platform,
    arch: report.arch,
    aria2Port: report.aria2Port,
    ...(report.aria2Error ? { aria2Error: report.aria2Error } : {}),
    binaries: report.binaries,
    nativeMessaging: report.nativeMessaging,
    ytdlpManagedOverride: report.ytdlpManagedOverride,
    logs: report.logs,
  };
  return JSON.stringify(safeReport, null, 2);
}

export async function getDiagnosticsReport(): Promise<DiagnosticsReport | null> {
  if (!isTauri()) return null;
  return invoke<DiagnosticsReport>("get_diagnostics_report");
}

export async function updateYtdlpManaged(): Promise<YtdlpUpdateResult> {
  if (!isTauri()) {
    throw new Error("Requires the desktop app.");
  }
  return invoke<YtdlpUpdateResult>("update_ytdlp_managed");
}

export async function resetYtdlpManaged(): Promise<boolean> {
  if (!isTauri()) {
    throw new Error("Requires the desktop app.");
  }
  return invoke<boolean>("reset_ytdlp_managed");
}

export async function checkPdmLatestRelease(): Promise<PdmReleaseCheck> {
  if (!isTauri()) {
    throw new Error("Requires the desktop app.");
  }
  return invoke<PdmReleaseCheck>("check_pdm_latest_release");
}
