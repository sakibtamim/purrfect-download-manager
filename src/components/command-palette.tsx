"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  Archive,
  Box,
  Cat,
  CheckCircle2,
  Download,
  FileText,
  Film,
  Info,
  List,
  Moon,
  Pause,
  Play,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
} from "lucide-react";
import type { Aria2Download } from "@/lib/aria2Client";
import { getDownloadFileName } from "@/lib/downloadUiHelpers";
import type { SchedulerStatus } from "@/lib/bandwidthSchedule";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  formatShortcutLabel,
  isMacPlatform,
  type KeyboardShortcutBindings,
} from "@/lib/keyboardShortcuts";
import { isTauri } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/store";
import { useThemeStore } from "@/store/themeStore";
import { focusSearchInput } from "@/components/keyboard-shortcuts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export type CommandPaletteGroup =
  | "Selected Download"
  | "Downloads"
  | "Navigation"
  | "Appearance";

export interface CommandPaletteAction {
  id: string;
  group: CommandPaletteGroup;
  label: string;
  description?: string;
  shortcut?: string;
  keywords?: string[];
  run: () => void | Promise<void>;
}

export interface CommandPaletteActionContext {
  selectedDownload: Aria2Download | null;
  completedCount: number;
  resolvedTheme: "dark" | "light";
  isPlayfulMode: boolean;
  shortcutBindings?: KeyboardShortcutBindings;
  isMac?: boolean;
  onAddDownload: () => void;
  onPauseAll: () => void | Promise<void>;
  onResumeAll: () => void | Promise<void>;
  onClearCompleted: () => void;
  onFocusSearch: () => void;
  onNavigate: (href: string) => void;
  onPauseDownload: (gid: string) => void | Promise<void>;
  onResumeDownload: (gid: string) => void | Promise<void>;
  onOpenDetails: (gid: string) => void;
  onDeleteDownload: (gid: string) => void;
  onToggleTheme: () => void | Promise<void>;
  onTogglePlayfulMode: () => void;
}

const LISTBOX_ID = "command-palette-listbox";

const GROUP_ORDER: CommandPaletteGroup[] = [
  "Selected Download",
  "Downloads",
  "Navigation",
  "Appearance",
];

function getOptionId(actionId: string): string {
  return `command-palette-option-${actionId}`;
}

export function fuzzyMatchCommand(query: string, text: string): boolean {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return true;
  const normalizedText = text.toLowerCase();

  if (normalizedText.includes(normalizedQuery)) {
    return true;
  }

  let qi = 0;
  for (let ti = 0; ti < normalizedText.length && qi < normalizedQuery.length; ti++) {
    if (normalizedText[ti] === normalizedQuery[qi]) {
      qi++;
    }
  }
  return qi === normalizedQuery.length;
}

function isWordStartMatch(text: string, query: string): boolean {
  let fromIndex = 0;
  while (fromIndex <= text.length - query.length) {
    const idx = text.indexOf(query, fromIndex);
    if (idx === -1) return false;
    if (idx === 0 || /[\s:/_-]/.test(text[idx - 1])) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

export function filterCommandActions<
  T extends Pick<CommandPaletteAction, "label" | "description" | "group" | "keywords">
>(actions: T[], query: string): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return actions;
  }

  const scored: Array<{ action: T; score: number; index: number }> = [];

  actions.forEach((action, index) => {
    const label = action.label.toLowerCase();
    const haystack = [
      action.label,
      action.description ?? "",
      action.group,
      ...(action.keywords ?? []),
    ]
      .join(" ")
      .toLowerCase();

    if (label.startsWith(normalizedQuery)) {
      scored.push({ action, score: 4, index });
    } else if (isWordStartMatch(label, normalizedQuery)) {
      scored.push({ action, score: 3, index });
    } else if (label.includes(normalizedQuery)) {
      scored.push({ action, score: 2, index });
    } else if (haystack.includes(normalizedQuery)) {
      scored.push({ action, score: 1, index });
    } else if (fuzzyMatchCommand(normalizedQuery, haystack)) {
      scored.push({ action, score: 0, index });
    }
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((item) => item.action);
}

export function getNextCommandIndex(
  currentIndex: number,
  delta: 1 | -1,
  total: number
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return delta === 1 ? 0 : total - 1;
  }
  return (currentIndex + delta + total) % total;
}

export function buildCommandPaletteActions(
  ctx: CommandPaletteActionContext
): CommandPaletteAction[] {
  const bindings = ctx.shortcutBindings ?? DEFAULT_SHORTCUT_BINDINGS;
  const actions: CommandPaletteAction[] = [];

  if (ctx.selectedDownload) {
    const selected = ctx.selectedDownload;
    const fileName = getDownloadFileName(selected);

    if (selected.status === "active" || selected.status === "waiting") {
      actions.push({
        id: "selected-pause",
        group: "Selected Download",
        label: "Pause Selected Download",
        description: fileName,
        shortcut: formatShortcutLabel(bindings.togglePauseResume, ctx.isMac),
        keywords: ["stop", "hold", "selected"],
        run: () => ctx.onPauseDownload(selected.gid),
      });
    } else if (selected.status === "paused") {
      actions.push({
        id: "selected-resume",
        group: "Selected Download",
        label: "Resume Selected Download",
        description: fileName,
        shortcut: formatShortcutLabel(bindings.togglePauseResume, ctx.isMac),
        keywords: ["start", "continue", "selected"],
        run: () => ctx.onResumeDownload(selected.gid),
      });
    }

    actions.push(
      {
        id: "selected-details",
        group: "Selected Download",
        label: "Open Details",
        description: fileName,
        keywords: ["inspect", "info", "panel", "selected"],
        run: () => ctx.onOpenDetails(selected.gid),
      },
      {
        id: "selected-delete",
        group: "Selected Download",
        label: "Delete Selected Download",
        description: fileName,
        shortcut: formatShortcutLabel(bindings.deleteSelected, ctx.isMac),
        keywords: ["remove", "trash", "selected"],
        run: () => ctx.onDeleteDownload(selected.gid),
      }
    );
  }

  actions.push(
    {
      id: "download-add",
      group: "Downloads",
      label: "Add Download",
      description: "Open the new download modal",
      shortcut: formatShortcutLabel(bindings.newDownload, ctx.isMac),
      keywords: ["new", "url", "create"],
      run: ctx.onAddDownload,
    },
    {
      id: "download-pause-all",
      group: "Downloads",
      label: "Pause All Downloads",
      keywords: ["stop", "queue", "hold"],
      run: ctx.onPauseAll,
    },
    {
      id: "download-resume-all",
      group: "Downloads",
      label: "Resume All Downloads",
      keywords: ["start", "continue", "queue"],
      run: ctx.onResumeAll,
    }
  );

  if (ctx.completedCount > 0) {
    actions.push({
      id: "download-clear-completed",
      group: "Downloads",
      label: "Clear Completed Downloads",
      description: `Review and clear ${ctx.completedCount} completed item${ctx.completedCount === 1 ? "" : "s"}`,
      keywords: ["remove", "clean", "history", "done"],
      run: ctx.onClearCompleted,
    });
  }

  actions.push(
    {
      id: "download-focus-search",
      group: "Downloads",
      label: "Focus Search",
      description: "Jump to the downloads filter input",
      shortcut: formatShortcutLabel(bindings.focusSearch, ctx.isMac),
      keywords: ["filter", "find"],
      run: ctx.onFocusSearch,
    },
    {
      id: "nav-all",
      group: "Navigation",
      label: "All Downloads",
      description: "/",
      keywords: ["home", "list", "go"],
      run: () => ctx.onNavigate("/"),
    },
    {
      id: "nav-active",
      group: "Navigation",
      label: "Active Downloads",
      description: "/active",
      keywords: ["queue", "downloading", "go"],
      run: () => ctx.onNavigate("/active"),
    },
    {
      id: "nav-completed",
      group: "Navigation",
      label: "Completed Downloads",
      description: "/completed",
      keywords: ["done", "finished", "go"],
      run: () => ctx.onNavigate("/completed"),
    },
    {
      id: "nav-failed",
      group: "Navigation",
      label: "Failed Downloads",
      description: "/failed",
      keywords: ["error", "broken", "go"],
      run: () => ctx.onNavigate("/failed"),
    },
    {
      id: "nav-settings",
      group: "Navigation",
      label: "Settings",
      description: "/settings",
      keywords: ["preferences", "config", "options", "go"],
      run: () => ctx.onNavigate("/settings"),
    },
    {
      id: "nav-cat-software",
      group: "Navigation",
      label: "Category: Software",
      description: "/category/software",
      keywords: ["apps", "installers", "programs"],
      run: () => ctx.onNavigate("/category/software"),
    },
    {
      id: "nav-cat-media",
      group: "Navigation",
      label: "Category: Media",
      description: "/category/media",
      keywords: ["video", "audio", "music", "images"],
      run: () => ctx.onNavigate("/category/media"),
    },
    {
      id: "nav-cat-documents",
      group: "Navigation",
      label: "Category: Documents",
      description: "/category/documents",
      keywords: ["pdf", "docs", "files"],
      run: () => ctx.onNavigate("/category/documents"),
    },
    {
      id: "nav-cat-archives",
      group: "Navigation",
      label: "Category: Archives",
      description: "/category/archives",
      keywords: ["zip", "tar", "rar", "compressed"],
      run: () => ctx.onNavigate("/category/archives"),
    },
    {
      id: "appearance-theme",
      group: "Appearance",
      label:
        ctx.resolvedTheme === "dark"
          ? "Switch to Light Theme"
          : "Switch to Dark Theme",
      keywords: ["theme", "dark", "light", "mode", "toggle"],
      run: ctx.onToggleTheme,
    },
    {
      id: "appearance-playful",
      group: "Appearance",
      label: ctx.isPlayfulMode ? "Disable Playful Mode" : "Enable Playful Mode",
      keywords: ["cat", "mascot", "fun", "toggle"],
      run: ctx.onTogglePlayfulMode,
    }
  );

  return actions;
}

function renderActionIcon(actionId: string, resolvedTheme: "dark" | "light") {
  const cls = "h-3.5 w-3.5 shrink-0";
  switch (actionId) {
    case "selected-pause":
    case "download-pause-all":
      return <Pause className={cls} />;
    case "selected-resume":
    case "download-resume-all":
      return <Play className={cls} />;
    case "selected-details":
      return <Info className={cls} />;
    case "selected-delete":
    case "download-clear-completed":
      return <Trash2 className={cls} />;
    case "download-add":
      return <Plus className={cls} />;
    case "download-focus-search":
      return <Search className={cls} />;
    case "nav-all":
      return <List className={cls} />;
    case "nav-active":
      return <Download className={cls} />;
    case "nav-completed":
      return <CheckCircle2 className={cls} />;
    case "nav-failed":
      return <AlertCircle className={cls} />;
    case "nav-settings":
      return <Settings className={cls} />;
    case "nav-cat-software":
      return <Box className={cls} />;
    case "nav-cat-media":
      return <Film className={cls} />;
    case "nav-cat-documents":
      return <FileText className={cls} />;
    case "nav-cat-archives":
      return <Archive className={cls} />;
    case "appearance-theme":
      return resolvedTheme === "dark" ? <Sun className={cls} /> : <Moon className={cls} />;
    case "appearance-playful":
      return <Cat className={cls} />;
    default:
      return <List className={cls} />;
  }
}

interface CommandPaletteBodyProps {
  onClose: () => void;
}

function CommandPaletteBody({ onClose }: CommandPaletteBodyProps) {
  const router = useRouter();
  const active = useAppStore((state) => state.active);
  const completed = useAppStore((state) => state.completed);
  const failed = useAppStore((state) => state.failed);
  const selectedDownloadId = useAppStore((state) => state.selectedDownloadId);
  const isPlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const bandwidthScheduleEnabled = useAppStore((state) => state.bandwidthSchedule.enabled);
  const keyboardShortcuts = useAppStore((state) => state.keyboardShortcuts);
  const setAddDownloadOpen = useAppStore((state) => state.setAddDownloadOpen);
  const pauseAllDownloads = useAppStore((state) => state.pauseAllDownloads);
  const resumeAllDownloads = useAppStore((state) => state.resumeAllDownloads);
  const setClearCompletedOpen = useAppStore((state) => state.setClearCompletedOpen);
  const pauseDownload = useAppStore((state) => state.pauseDownload);
  const resumeDownload = useAppStore((state) => state.resumeDownload);
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const requestDeleteDownload = useAppStore((state) => state.requestDeleteDownload);
  const togglePlayfulMode = useAppStore((state) => state.togglePlayfulMode);

  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const isMac = useMemo(() => isMacPlatform(), []);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const selectedDownload = useMemo(() => {
    if (!selectedDownloadId) return null;
    return [...active, ...completed, ...failed].find((d) => d.gid === selectedDownloadId) ?? null;
  }, [active, completed, failed, selectedDownloadId]);

  const actions = useMemo(
    () =>
      buildCommandPaletteActions({
        selectedDownload,
        completedCount: completed.length,
        resolvedTheme,
        isPlayfulMode,
        shortcutBindings: keyboardShortcuts,
        isMac,
        onAddDownload: () => setAddDownloadOpen(true),
        onPauseAll: () => void pauseAllDownloads().catch(console.warn),
        onResumeAll: () => {
          void (async () => {
            if (bandwidthScheduleEnabled && isTauri()) {
              const { invoke } = await import("@tauri-apps/api/core");
              const status = await invoke<SchedulerStatus>("get_scheduler_status");
              if (status?.action === "pause_queue") {
                await invoke("set_scheduler_override", { limitKbps: 0 });
              }
            }
            await resumeAllDownloads();
          })().catch(console.warn);
        },
        onClearCompleted: () => setClearCompletedOpen(true),
        onFocusSearch: () => {
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              focusSearchInput(document);
            });
          });
        },
        onNavigate: (href) => router.push(href),
        onPauseDownload: (gid) => void pauseDownload(gid).catch(console.warn),
        onResumeDownload: (gid) => void resumeDownload(gid).catch(console.warn),
        onOpenDetails: (gid) => {
          setSelectedDownload(gid);
          window.setTimeout(() => {
            const panel = document.querySelector('[aria-label="Download Details Inspector"]');
            if (panel instanceof HTMLElement) {
              panel.scrollIntoView({ block: "nearest" });
            }
          }, 0);
        },
        onDeleteDownload: (gid) => requestDeleteDownload(gid),
        onToggleTheme: () => void setTheme(resolvedTheme === "dark" ? "light" : "dark"),
        onTogglePlayfulMode: () => togglePlayfulMode(),
      }),
    [
      selectedDownload,
      completed.length,
      resolvedTheme,
      isPlayfulMode,
      keyboardShortcuts,
      isMac,
      bandwidthScheduleEnabled,
      setAddDownloadOpen,
      pauseAllDownloads,
      resumeAllDownloads,
      setClearCompletedOpen,
      router,
      pauseDownload,
      resumeDownload,
      setSelectedDownload,
      requestDeleteDownload,
      setTheme,
      togglePlayfulMode,
    ]
  );

  const filteredActions = useMemo(
    () => filterCommandActions(actions, query),
    [actions, query]
  );

  const clampedActiveIndex =
    filteredActions.length === 0
      ? -1
      : Math.min(Math.max(activeIndex, 0), filteredActions.length - 1);
  const activeAction = clampedActiveIndex >= 0 ? filteredActions[clampedActiveIndex] : null;

  useEffect(() => {
    if (!activeAction) return;
    const node = optionRefs.current.get(activeAction.id);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [activeAction]);

  const executeAction = (action: CommandPaletteAction) => {
    onClose();
    void action.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filteredActions.length > 0) {
        setActiveIndex(getNextCommandIndex(clampedActiveIndex, 1, filteredActions.length));
      }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filteredActions.length > 0) {
        setActiveIndex(getNextCommandIndex(clampedActiveIndex, -1, filteredActions.length));
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      if (activeAction) {
        executeAction(activeAction);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<CommandPaletteGroup, Array<{ action: CommandPaletteAction; index: number }>>();
    filteredActions.forEach((action, index) => {
      const existing = map.get(action.group);
      if (existing) {
        existing.push({ action, index });
      } else {
        map.set(action.group, [{ action, index }]);
      }
    });
    return GROUP_ORDER.filter((group) => map.has(group)).map((group) => ({
      group,
      items: map.get(group)!,
    }));
  }, [filteredActions]);

  return (
    <DialogContent
      data-pdm-command-palette=""
      showCloseButton={false}
      onKeyDown={handleKeyDown}
      className="top-[10%] translate-y-0 flex flex-col gap-0 p-0 overflow-hidden max-h-[calc(100vh-4rem)] w-full max-w-[calc(100%-2rem)] sm:max-w-lg"
    >
      <DialogHeader className="sr-only">
        <DialogTitle>Command Palette</DialogTitle>
        <DialogDescription>Search and run download manager actions.</DialogDescription>
      </DialogHeader>

      <div className="flex items-center gap-2 border-b border-border px-3 py-2 shrink-0">
        <Search className="h-4 w-4 text-muted-foreground shrink-0" />
        <Input
          autoFocus
          role="combobox"
          aria-expanded={true}
          aria-controls={LISTBOX_ID}
          aria-autocomplete="list"
          aria-label="Search commands"
          aria-activedescendant={activeAction ? getOptionId(activeAction.id) : undefined}
          placeholder="Type a command or search..."
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
          className="h-7 border-0 bg-transparent px-0 py-0 text-sm shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
        />
        <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground shrink-0">
          Esc
        </kbd>
      </div>

      <div
        id={LISTBOX_ID}
        role="listbox"
        aria-label="Available commands"
        className="flex-1 min-h-0 overflow-y-auto p-1.5"
      >
        {grouped.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">
            No commands matching &quot;{query}&quot;.
          </div>
        ) : (
          grouped.map(({ group, items }) => (
            <div key={group} role="group" aria-label={group} className="mb-1.5 last:mb-0">
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
                {group}
              </div>
              {items.map(({ action, index }) => {
                const isActive = index === clampedActiveIndex;
                return (
                  <button
                    key={action.id}
                    id={getOptionId(action.id)}
                    ref={(node) => {
                      if (node) {
                        optionRefs.current.set(action.id, node);
                      } else {
                        optionRefs.current.delete(action.id);
                      }
                    }}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => executeAction(action)}
                    className={cn(
                      "w-full flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer",
                      isActive
                        ? "bg-primary/12 text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    )}
                  >
                    <span className={cn(isActive ? "text-primary" : "text-muted-foreground")}>
                      {renderActionIcon(action.id, resolvedTheme)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground truncate">{action.label}</div>
                      {action.description && (
                        <div className="text-[11px] text-muted-foreground truncate">
                          {action.description}
                        </div>
                      )}
                    </div>
                    {action.shortcut && (
                      <kbd className="rounded border border-border bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground shrink-0">
                        {action.shortcut}
                      </kbd>
                    )}
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border bg-muted/40 px-3 py-1.5 text-[10px] text-muted-foreground shrink-0">
        <span>↑↓ Navigate · Enter Run · Esc Close</span>
        <span>{formatShortcutLabel(keyboardShortcuts.commandPalette, isMac)}</span>
      </div>
    </DialogContent>
  );
}

export function CommandPalette() {
  const isOpen = useAppStore((state) => state.isCommandPaletteOpen);
  const setOpen = useAppStore((state) => state.setCommandPaletteOpen);

  return (
    <Dialog open={isOpen} onOpenChange={setOpen}>
      {isOpen && <CommandPaletteBody onClose={() => setOpen(false)} />}
    </Dialog>
  );
}
