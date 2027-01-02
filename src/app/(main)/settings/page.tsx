"use client";

import { useState, useEffect, useRef, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { useDownloadStore } from "@/store/downloadStore";
import { useThemeStore } from "@/store/themeStore";
import { open } from "@tauri-apps/plugin-dialog";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { DriveQuickPicker } from "@/components/drive-quick-picker";
import { BandwidthScheduleCard } from "@/components/settings/bandwidth-schedule-card";
import { FolderRoutingCard } from "@/components/settings/folder-routing-card";
import { ProxyRoutingCard } from "@/components/settings/proxy-routing-card";
import { ExtensionBridgeStatusBadge } from "@/components/settings/extension-bridge-card";
import { DiagnosticsCard } from "@/components/settings/diagnostics-card";
import { KeyboardShortcutsCard } from "@/components/settings/keyboard-shortcuts-card";
import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TABS,
  getNextSettingsTabId,
  parseSettingsTabHash,
  type SettingsTabId,
} from "@/components/settings/settings-tabs";
import {
  FolderOpen,
  HardDrive,
  Cat,
  Globe,
  Moon,
  Sun,
  Monitor,
  Palette,
  AppWindow,
  AlertCircle,
  SlidersHorizontal,
  Network,
  Puzzle,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { loadSystemDrives } from "@/lib/drivePicker";
import { formatInvokeError } from "@/lib/diagnostics";
import { cn, type SystemDrive } from "@/lib/utils";

type ThemeMode = "dark" | "light" | "system";

const TAB_ICONS: Record<SettingsTabId, LucideIcon> = {
  general: SlidersHorizontal,
  downloads: HardDrive,
  network: Network,
  extension: Puzzle,
  advanced: Wrench,
};

export default function SettingsPage() {
  const {
    defaultDownloadDir,
    setDefaultDownloadDir,
    maxConcurrentDownloads,
    setMaxConcurrentDownloads,
    splitConnections,
    setSplitConnections,
    speedUnit,
    setSpeedUnit,
    autoStart,
    setAutoStart,
    isPlayfulMode,
    togglePlayfulMode,
    closeToTray,
    setCloseToTray,
    minimizeToTray,
    setMinimizeToTray,
    freeMemoryInTray,
    setFreeMemoryInTray,
    startMinimized,
    setStartMinimized,
    showTaskbarProgress,
    setShowTaskbarProgress,
    autoOpenProgressWindow,
    setAutoOpenProgressWindow,
    showCompletionDialog,
    setShowCompletionDialog,
  } = useDownloadStore(
    useShallow((state) => ({
      defaultDownloadDir: state.defaultDownloadDir,
      setDefaultDownloadDir: state.setDefaultDownloadDir,
      maxConcurrentDownloads: state.maxConcurrentDownloads,
      setMaxConcurrentDownloads: state.setMaxConcurrentDownloads,
      splitConnections: state.splitConnections,
      setSplitConnections: state.setSplitConnections,
      speedUnit: state.speedUnit,
      setSpeedUnit: state.setSpeedUnit,
      autoStart: state.autoStart,
      setAutoStart: state.setAutoStart,
      isPlayfulMode: state.isPlayfulMode,
      togglePlayfulMode: state.togglePlayfulMode,
      closeToTray: state.closeToTray,
      setCloseToTray: state.setCloseToTray,
      minimizeToTray: state.minimizeToTray,
      setMinimizeToTray: state.setMinimizeToTray,
      freeMemoryInTray: state.freeMemoryInTray,
      setFreeMemoryInTray: state.setFreeMemoryInTray,
      startMinimized: state.startMinimized,
      setStartMinimized: state.setStartMinimized,
      showTaskbarProgress: state.showTaskbarProgress,
      setShowTaskbarProgress: state.setShowTaskbarProgress,
      autoOpenProgressWindow: state.autoOpenProgressWindow,
      setAutoOpenProgressWindow: state.setAutoOpenProgressWindow,
      showCompletionDialog: state.showCompletionDialog,
      setShowCompletionDialog: state.setShowCompletionDialog,
    }))
  );

  const { theme, setTheme } = useThemeStore();

  const [settingsError, setSettingsError] = useState("");
  const [activeTab, setActiveTab] = useState<SettingsTabId>(DEFAULT_SETTINGS_TAB);
  const [browserTab, setBrowserTab] = useState<"firefox" | "chromium">("firefox");
  const [drives, setDrives] = useState<SystemDrive[]>([]);
  const tabRefs = useRef<Partial<Record<SettingsTabId, HTMLButtonElement | null>>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const syncFromHash = () => {
      setActiveTab(parseSettingsTabHash(window.location.hash));
    };
    const rafId = window.location.hash
      ? window.requestAnimationFrame(syncFromHash)
      : null;
    window.addEventListener("hashchange", syncFromHash);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener("hashchange", syncFromHash);
    };
  }, []);

  const selectTab = (id: SettingsTabId, focusTab = false) => {
    setActiveTab(id);
    if (typeof window !== "undefined") {
      const nextHash = id === DEFAULT_SETTINGS_TAB ? "" : `#${id}`;
      const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (currentUrl !== nextUrl) {
        window.history.replaceState(null, "", nextUrl);
      }
    }
    if (focusTab) {
      tabRefs.current[id]?.focus();
    }
    const scrollContainer = scrollRef.current;
    if (scrollContainer && scrollContainer.scrollTop > 0) {
      if (typeof scrollContainer.scrollTo === "function") {
        scrollContainer.scrollTo({ top: 0 });
      } else {
        scrollContainer.scrollTop = 0;
      }
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = getNextSettingsTabId(activeTab, event.key);
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  };

  const activeTabMeta = SETTINGS_TABS.find((tab) => tab.id === activeTab) ?? SETTINGS_TABS[0];

  useEffect(() => {
    let active = true;
    loadSystemDrives()
      .then((result) => {
        if (active && result.length > 0) {
          setDrives(result);
        }
      })
      .catch((err) => {
        console.warn("Failed to load drives:", err);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleUpdateDir = async (dir: string) => {
    setSettingsError("");
    try {
      await setDefaultDownloadDir(dir);
    } catch (err) {
      setSettingsError(formatInvokeError(err, "Failed to update default download directory."));
    }
  };

  const handleUpdateMaxConcurrent = async (value: number) => {
    setSettingsError("");
    try {
      await setMaxConcurrentDownloads(value);
    } catch (err) {
      setSettingsError(formatInvokeError(err, "Failed to update max concurrent downloads."));
    }
  };

  const handleUpdateSplitConnections = async (value: number) => {
    setSettingsError("");
    try {
      await setSplitConnections(value);
    } catch (err) {
      setSettingsError(formatInvokeError(err, "Failed to update split connections."));
    }
  };

  const handleBrowseDefaultDir = async () => {
    try {
      const defaultPath = defaultDownloadDir || drives[0]?.mount_point || "/mnt";
      const selectedPath = await open({
        directory: true,
        multiple: false,
        title: "Select Default Save Location",
        defaultPath,
      });
      if (selectedPath && typeof selectedPath === "string") {
        await handleUpdateDir(selectedPath);
      }
    } catch (e) {
      console.error("Failed to open dialog", e);
      setSettingsError(formatInvokeError(e, "Failed to open folder picker."));
    }
  };

  const themeOptions: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
    { value: "light", label: "Light", icon: Sun },
    { value: "dark", label: "Dark", icon: Moon },
    { value: "system", label: "System", icon: Monitor },
  ];

  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden bg-background">
      {/* Page Header */}
      <div className="shrink-0 bg-background border-b border-border/60 px-4 md:px-5 pt-3 pb-2.5">
        <div className="max-w-4xl space-y-2">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">Settings</h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              Configure your Purrfect Download Manager preferences and desktop integration.
            </p>
          </div>

          {/* Sub-Settings Navigation */}
          <div className="space-y-1">
            <div
              role="tablist"
              aria-label="Settings categories"
              className="flex flex-wrap items-center gap-0.5 bg-muted/60 p-0.5 rounded-lg border border-border w-fit max-w-full"
            >
              {SETTINGS_TABS.map((tab) => {
                const Icon = TAB_ICONS[tab.id];
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      tabRefs.current[tab.id] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`settings-tab-${tab.id}`}
                    aria-selected={isActive}
                    aria-controls={`settings-panel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => selectTab(tab.id)}
                    onKeyDown={handleTabKeyDown}
                    className={cn(
                      "flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      isActive
                        ? "bg-background text-foreground shadow-xs font-semibold"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    {tab.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-muted-foreground">{activeTabMeta.description}</p>
          </div>
        </div>
      </div>

      {/* Scrollable Tab Body */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-4 md:px-5 py-4">
        <div
          role="tabpanel"
          id={`settings-panel-${activeTab}`}
          aria-labelledby={`settings-tab-${activeTab}`}
          className="max-w-4xl pb-8 grid gap-3.5"
        >
        {activeTab === "general" && (
          <>
            {/* Appearance & Theme */}
            <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
              <div className="flex items-center gap-2 text-primary">
                <Palette className="h-4 w-4" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                  Appearance &amp; Theme
                </h2>
              </div>

              <div className="space-y-2.5">
                {/* Theme Segmented Control */}
                <div className="flex items-center justify-between py-1">
                  <div>
                    <Label className="text-xs font-medium text-foreground">Color Scheme</Label>
                    <p className="text-[11px] text-muted-foreground">Select your interface appearance.</p>
                  </div>
                  <div className="flex items-center bg-muted/60 p-0.5 rounded-lg border border-border h-8 shrink-0">
                    {themeOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setTheme(opt.value)}
                        className={cn(
                          "flex items-center gap-1.5 px-3 h-7 rounded-md text-xs font-medium transition-colors",
                          theme === opt.value
                            ? "bg-background text-foreground shadow-xs font-semibold"
                            : "text-muted-foreground hover:text-foreground"
                        )}
                        aria-label={`Select ${opt.label} theme`}
                        aria-pressed={theme === opt.value}
                      >
                        <opt.icon className="w-3.5 h-3.5" />
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Playful Mode */}
                <div className="flex items-center justify-between py-1 pt-2.5 border-t border-border/50">
                  <div className="space-y-0.5">
                    <Label htmlFor="playful-mode" className="text-xs font-medium text-foreground flex items-center gap-1.5 cursor-pointer">
                      Playful Kitty Mode <Cat className="w-3.5 h-3.5 text-primary" />
                    </Label>
                    <p className="text-[11px] text-muted-foreground">
                      Enable fun cat-themed status text and playful animations.
                    </p>
                  </div>
                  <Switch
                    id="playful-mode"
                    checked={isPlayfulMode}
                    onCheckedChange={togglePlayfulMode}
                    aria-label="Toggle Playful Kitty Mode"
                  />
                </div>
              </div>
            </section>

            {/* System Tray & Taskbar */}
            <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
              <div className="flex items-center gap-2 text-cyan-500 dark:text-cyan-400">
                <AppWindow className="h-4 w-4" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                  System Tray &amp; Taskbar
                </h2>
              </div>

              <div className="divide-y divide-border/50 text-xs">
                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="auto-open-progress" className="text-xs font-medium text-foreground cursor-pointer">
                      Auto-open Progress Window
                    </Label>
                    <p className="text-[11px] text-muted-foreground">
                      Show compact progress window on download start (keep main window in background).
                    </p>
                  </div>
                  <Switch
                    id="auto-open-progress"
                    checked={autoOpenProgressWindow}
                    onCheckedChange={(checked) => void setAutoOpenProgressWindow(checked)}
                    aria-label="Toggle auto-open progress window"
                  />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="show-completion-dialog" className="text-xs font-medium text-foreground cursor-pointer">
                      Show dialog when download completes
                    </Label>
                    <p className="text-[11px] text-muted-foreground">
                      Open a summary window with file actions after a download finishes.
                    </p>
                  </div>
                  <Switch
                    id="show-completion-dialog"
                    checked={showCompletionDialog}
                    onCheckedChange={(checked) => void setShowCompletionDialog(checked)}
                    aria-label="Toggle completion dialog"
                  />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="close-to-tray" className="text-xs font-medium text-foreground cursor-pointer">Close to System Tray</Label>
                    <p className="text-[11px] text-muted-foreground">Keep app running in system tray when close button (✕) is clicked.</p>
                  </div>
                  <Switch id="close-to-tray" checked={closeToTray} onCheckedChange={setCloseToTray} aria-label="Toggle close to system tray" />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="minimize-to-tray" className="text-xs font-medium text-foreground cursor-pointer">Minimize to System Tray</Label>
                    <p className="text-[11px] text-muted-foreground">Hide application from the OS taskbar when minimized.</p>
                  </div>
                  <Switch id="minimize-to-tray" checked={minimizeToTray} onCheckedChange={setMinimizeToTray} aria-label="Toggle minimize to system tray" />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label
                      htmlFor="free-memory-in-tray"
                      className={`text-xs font-medium ${closeToTray ? "text-foreground cursor-pointer" : "text-muted-foreground cursor-not-allowed"}`}
                    >
                      Free memory when minimized to tray
                    </Label>
                    <p className="text-[11px] text-muted-foreground">
                      Unloads the UI window when idle to save ~150–200 MB of RAM. Active aria2 downloads keep running; reopening takes ~1s. Notifications and post-queue actions pause while unloaded.
                    </p>
                  </div>
                  <Switch
                    id="free-memory-in-tray"
                    checked={freeMemoryInTray}
                    disabled={!closeToTray}
                    onCheckedChange={(checked) => void setFreeMemoryInTray(checked)}
                    aria-label="Toggle free memory when minimized to tray"
                  />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="auto-start" className="text-xs font-medium text-foreground cursor-pointer">Launch at Startup</Label>
                    <p className="text-[11px] text-muted-foreground">Automatically launch Purrfect Download Manager on system boot.</p>
                  </div>
                  <Switch id="auto-start" checked={autoStart} onCheckedChange={setAutoStart} aria-label="Toggle launch on startup" />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="start-minimized" className="text-xs font-medium text-foreground cursor-pointer">Start Minimized</Label>
                    <p className="text-[11px] text-muted-foreground">Start quietly in the background without opening the main window.</p>
                  </div>
                  <Switch id="start-minimized" checked={startMinimized} onCheckedChange={setStartMinimized} aria-label="Toggle start minimized" />
                </div>

                <div className="flex items-center justify-between py-2">
                  <div className="space-y-0.5">
                    <Label htmlFor="taskbar-progress" className="text-xs font-medium text-foreground cursor-pointer">Taskbar Download Progress</Label>
                    <p className="text-[11px] text-muted-foreground">Display overall live progress on the OS taskbar icon.</p>
                  </div>
                  <Switch id="taskbar-progress" checked={showTaskbarProgress} onCheckedChange={setShowTaskbarProgress} aria-label="Toggle taskbar progress" />
                </div>
              </div>
            </section>

            {/* Keyboard Shortcuts */}
            <KeyboardShortcutsCard />
          </>
        )}

        {activeTab === "downloads" && (
          <>
            {/* Downloads & Performance */}
            <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
              <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
                <HardDrive className="h-4 w-4" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                  Downloads &amp; Performance
                </h2>
              </div>

              <div className="space-y-2.5">
                {/* Default Directory */}
                <div className="space-y-1">
                  <Label htmlFor="default-download-dir" className="text-xs font-medium text-foreground">
                    Download Folder
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="default-download-dir"
                      aria-label="Download Folder"
                      value={defaultDownloadDir || "OS Default Downloads"}
                      readOnly
                      className="bg-background border-border text-foreground text-xs h-8 font-medium"
                    />
                    <Button
                      onClick={handleBrowseDefaultDir}
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0 text-xs gap-1.5"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      Browse
                    </Button>
                  </div>
                  {/* Quick-Select Drive Pills */}
                  <DriveQuickPicker
                    drives={drives}
                    selectedPath={defaultDownloadDir}
                    fallbackDefaultDir={defaultDownloadDir}
                    onSelect={(targetPath) => void handleUpdateDir(targetPath)}
                  />
                </div>

                {settingsError && (
                  <p className="text-xs text-red-500 flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    {settingsError}
                  </p>
                )}

                {/* Max Concurrent */}
                <div className="pt-2 border-t border-border/50 space-y-1.5">
                  <div className="flex justify-between items-center text-xs">
                    <div>
                      <Label className="text-xs font-medium text-foreground">Max Concurrent Downloads</Label>
                      <p className="text-[11px] text-muted-foreground">Simultaneous active download tasks.</p>
                    </div>
                    <span className="font-mono font-bold text-xs bg-muted px-2.5 py-0.5 rounded-md border border-border">
                      {maxConcurrentDownloads}
                    </span>
                  </div>
                  <Slider
                    value={[maxConcurrentDownloads]}
                    onValueChange={(vals) => void handleUpdateMaxConcurrent(typeof vals === "number" ? vals : vals[0])}
                    max={16}
                    min={1}
                    step={1}
                    aria-label="Max concurrent downloads"
                    className="py-1"
                  />
                </div>

                {/* Split Connections */}
                <div className="pt-2 border-t border-border/50 space-y-1.5">
                  <div className="flex justify-between items-center text-xs">
                    <div>
                      <Label className="text-xs font-medium text-foreground">Parallel Connections (Split)</Label>
                      <p className="text-[11px] text-muted-foreground">Number of parallel connection streams per file (1 to 32).</p>
                    </div>
                    <span className="font-mono font-bold text-xs bg-muted px-2.5 py-0.5 rounded-md border border-border">
                      {splitConnections}
                    </span>
                  </div>
                  <Slider
                    value={[splitConnections]}
                    onValueChange={(vals) => void handleUpdateSplitConnections(typeof vals === "number" ? vals : vals[0])}
                    max={32}
                    min={1}
                    step={1}
                    aria-label="Parallel connections per download"
                    className="py-1"
                  />
                </div>

                {/* Speed Unit */}
                <div className="pt-2 border-t border-border/50 flex items-center justify-between">
                  <div>
                    <Label className="text-xs font-medium text-foreground">Speed Unit</Label>
                    <p className="text-[11px] text-muted-foreground">Display speeds in MegaBytes (MB/s) or Megabits (Mbps).</p>
                  </div>
                  <div className="flex items-center bg-muted/60 p-0.5 rounded-lg border border-border h-7">
                    <button
                      type="button"
                      onClick={() => setSpeedUnit("MBps")}
                      className={cn(
                        "px-2.5 h-6 text-xs font-medium rounded-md transition-colors",
                        speedUnit === "MBps"
                          ? "bg-background text-foreground shadow-xs font-semibold"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                      aria-pressed={speedUnit === "MBps"}
                    >
                      MB/s
                    </button>
                    <button
                      type="button"
                      onClick={() => setSpeedUnit("Mbps")}
                      className={cn(
                        "px-2.5 h-6 text-xs font-medium rounded-md transition-colors",
                        speedUnit === "Mbps"
                          ? "bg-background text-foreground shadow-xs font-semibold"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                      aria-pressed={speedUnit === "Mbps"}
                    >
                      Mbps
                    </button>
                  </div>
                </div>
              </div>
            </section>

            {/* Folder Auto-Routing & Rules */}
            <FolderRoutingCard />
          </>
        )}

        {activeTab === "network" && (
          <>
            {/* Time-of-Day Bandwidth Scheduler */}
            <BandwidthScheduleCard />

            {/* Proxy Routing & Rules */}
            <ProxyRoutingCard />
          </>
        )}

        {activeTab === "extension" && (
          <>
            {/* Browser Integration */}
            <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sky-500 dark:text-sky-400">
                  <Globe className="h-4 w-4" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                    Browser Companion Extension
                  </h2>
                  <ExtensionBridgeStatusBadge />
                </div>

                <div role="tablist" aria-label="Browser Companion Instructions" className="flex items-center bg-muted/60 p-0.5 rounded-lg border border-border h-7">
                  <button
                    type="button"
                    role="tab"
                    id="tab-firefox"
                    aria-selected={browserTab === "firefox"}
                    aria-controls="panel-browser-instructions"
                    onClick={() => setBrowserTab("firefox")}
                    className={cn(
                      "px-2.5 h-6 text-xs font-medium rounded-md transition-colors",
                      browserTab === "firefox"
                        ? "bg-background text-foreground shadow-xs font-semibold"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    Firefox
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="tab-chromium"
                    aria-selected={browserTab === "chromium"}
                    aria-controls="panel-browser-instructions"
                    onClick={() => setBrowserTab("chromium")}
                    className={cn(
                      "px-2.5 h-6 text-xs font-medium rounded-md transition-colors",
                      browserTab === "chromium"
                        ? "bg-background text-foreground shadow-xs font-semibold"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    Chrome / Brave / Edge
                  </button>
                </div>
              </div>

              <p className="text-[11px] text-muted-foreground">
                Automatically intercepts browser downloads and enables right-click &quot;Download with Purrfect Download Manager&quot;.
              </p>

              <div
                role="tabpanel"
                id="panel-browser-instructions"
                aria-labelledby={browserTab === "firefox" ? "tab-firefox" : "tab-chromium"}
                className="bg-muted/30 border border-border rounded-lg p-3 text-xs text-foreground/80 space-y-1.5 font-mono"
              >
                {browserTab === "firefox" ? (
                  <>
                    <p>1. Open Firefox: <code className="text-primary bg-primary/10 px-1 py-0.5 rounded">about:debugging#/runtime/this-firefox</code></p>
                    <p>2. Click <strong className="text-foreground font-sans">Load Temporary Add-on...</strong></p>
                    <p>3. Select <code className="text-primary bg-primary/10 px-1 py-0.5 rounded">manifest.json</code> from the <code className="text-primary bg-primary/10 px-1 py-0.5 rounded">extension/</code> folder in PDM.</p>
                  </>
                ) : (
                  <>
                    <p>1. Open Chrome/Brave/Edge: <code className="text-primary bg-primary/10 px-1 py-0.5 rounded">chrome://extensions</code></p>
                    <p>2. Toggle <strong className="text-foreground font-sans">Developer mode</strong> (top right)</p>
                    <p>3. Click <strong className="text-foreground font-sans">Load unpacked</strong> and select the <code className="text-primary bg-primary/10 px-1 py-0.5 rounded">extension/</code> folder.</p>
                  </>
                )}
              </div>
            </section>
          </>
        )}

        {activeTab === "advanced" && (
          <DiagnosticsCard />
        )}
        </div>
      </div>
    </div>
  );
}
