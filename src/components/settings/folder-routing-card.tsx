"use client";

import { useEffect, useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderOpen,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useDownloadStore } from "@/store/downloadStore";
import { formatInvokeError } from "@/lib/diagnostics";
import { isTauri } from "@/lib/platform";
import { createId } from "@/lib/utils";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  CATEGORY_LABELS,
  ROUTABLE_CATEGORIES,
  validateFolderRulePattern,
  type FolderRule,
  type FolderRuleMatchType,
  type RoutableCategory,
} from "@/lib/folderRouting";
import {
  FILENAME_TEMPLATE_TOKENS,
  applyFilenameTemplate,
  validateFilenameTemplate,
} from "@/lib/filenameTemplate";

const SAMPLE_TEMPLATE_CTX = {
  filename: "ubuntu-24.04-desktop-amd64.iso",
  url: "https://releases.ubuntu.com/ubuntu-24.04-desktop-amd64.iso",
  resolution: "1080p",
  date: "2026-12-30",
};

function makeRuleId(): string {
  return createId("frule");
}

async function validateFolderIfTauri(rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed || !isTauri()) return trimmed;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("validate_download_folder", { path: trimmed });
}

export function FolderRoutingCard() {
  const defaultDownloadDir = useDownloadStore((state) => state.defaultDownloadDir);
  const autoRouteByCategory = useDownloadStore((state) => state.autoRouteByCategory);
  const categoryFolders = useDownloadStore((state) => state.categoryFolders);
  const folderRules = useDownloadStore((state) => state.folderRules);
  const setAutoRouteByCategory = useDownloadStore((state) => state.setAutoRouteByCategory);
  const setCategoryFolder = useDownloadStore((state) => state.setCategoryFolder);
  const setFolderRules = useDownloadStore((state) => state.setFolderRules);
  const filenameTemplate = useDownloadStore((state) => state.filenameTemplate);
  const setFilenameTemplate = useDownloadStore((state) => state.setFilenameTemplate);

  const [error, setError] = useState("");
  const [invalidPaths, setInvalidPaths] = useState<Record<string, string>>({});
  const [templateDraft, setTemplateDraft] = useState<string | null>(null);
  const [templateSavedMsg, setTemplateSavedMsg] = useState("");

  const activeTemplateDraft = templateDraft ?? filenameTemplate;

  const templateValidation = useMemo(
    () => validateFilenameTemplate(activeTemplateDraft),
    [activeTemplateDraft]
  );
  const templatePreview = useMemo(
    () => applyFilenameTemplate(activeTemplateDraft, SAMPLE_TEMPLATE_CTX),
    [activeTemplateDraft]
  );
  const isTemplateDirty = templateDraft !== null && templateDraft !== filenameTemplate;

  const [newMatchType, setNewMatchType] = useState<FolderRuleMatchType>("domain");
  const [newPattern, setNewPattern] = useState("");
  const [newTargetDir, setNewTargetDir] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const configuredPaths = useMemo(() => {
    const set = new Set<string>();
    for (const cat of ROUTABLE_CATEGORIES) {
      const p = categoryFolders[cat]?.trim();
      if (p) set.add(p);
    }
    for (const rule of folderRules) {
      const p = rule.targetDir?.trim();
      if (p) set.add(p);
    }
    return Array.from(set);
  }, [categoryFolders, folderRules]);

  const configuredPathsKey = configuredPaths.join("\n");
  const visibleInvalidPaths = isTauri() && configuredPaths.length > 0 ? invalidPaths : {};

  const clearInvalidPath = (p: string) => {
    setInvalidPaths((prev) => {
      if (!(p in prev)) return prev;
      const next = { ...prev };
      delete next[p];
      return next;
    });
  };

  useEffect(() => {
    if (!isTauri() || !configuredPathsKey) {
      return;
    }
    const paths = configuredPathsKey.split("\n").filter(Boolean);
    let active = true;
    import("@tauri-apps/api/core")
      .then(async ({ invoke }) => {
        const nextInvalid: Record<string, string> = {};
        for (const p of paths) {
          try {
            await invoke<string>("validate_download_folder", { path: p });
          } catch (err) {
            nextInvalid[p] = formatInvokeError(err, "Folder unavailable");
          }
        }
        if (active) {
          setInvalidPaths(nextInvalid);
        }
      })
      .catch(() => {
        // Ignore dynamic import errors outside Tauri runtime
      });
    return () => {
      active = false;
    };
  }, [configuredPathsKey]);

  const pickDirectory = async (title: string, fallback?: string): Promise<string | null> => {
    const selected = await open({
      directory: true,
      multiple: false,
      title,
      defaultPath: fallback || defaultDownloadDir || "/mnt",
    });
    return typeof selected === "string" ? selected : null;
  };

  const handleBrowseCategory = async (category: RoutableCategory) => {
    setError("");
    try {
      const selected = await pickDirectory(
        `Select ${CATEGORY_LABELS[category]} Download Folder`,
        categoryFolders[category]
      );
      if (!selected) return;
      const canonical = await validateFolderIfTauri(selected);
      clearInvalidPath(canonical);
      await setCategoryFolder(category, canonical);
    } catch (err) {
      setError(formatInvokeError(err, "Failed to set category folder."));
    }
  };

  const handleClearCategory = async (category: RoutableCategory) => {
    setError("");
    try {
      await setCategoryFolder(category, "");
    } catch (err) {
      setError(formatInvokeError(err, "Failed to clear category folder."));
    }
  };

  const handleBrowseNewRuleDir = async () => {
    setError("");
    try {
      const selected = await pickDirectory("Select Rule Target Folder", newTargetDir);
      if (!selected) return;
      const canonical = await validateFolderIfTauri(selected);
      clearInvalidPath(canonical);
      setNewTargetDir(canonical);
    } catch (err) {
      setError(formatInvokeError(err, "Invalid target folder."));
    }
  };

  const handleAddRule = async () => {
    setError("");
    const patternErr = validateFolderRulePattern(newMatchType, newPattern);
    if (patternErr) {
      setError(patternErr);
      return;
    }
    const rawDir = newTargetDir.trim();
    if (!rawDir) {
      setError("Target folder is required for a routing rule.");
      return;
    }
    try {
      const canonical = await validateFolderIfTauri(rawDir);
      clearInvalidPath(canonical);
      const nextRule: FolderRule = {
        id: makeRuleId(),
        matchType: newMatchType,
        pattern: newPattern.trim(),
        targetDir: canonical,
        enabled: true,
      };
      await setFolderRules([...folderRules, nextRule]);
      setNewPattern("");
      setNewTargetDir("");
    } catch (err) {
      setError(formatInvokeError(err, "Failed to add routing rule."));
    }
  };

  const handleToggleRule = async (id: string, enabled: boolean) => {
    setError("");
    try {
      await setFolderRules(folderRules.map((r) => (r.id === id ? { ...r, enabled } : r)));
    } catch (err) {
      setError(formatInvokeError(err, "Failed to update routing rule."));
    }
  };

  const handleBrowseRuleDir = async (rule: FolderRule) => {
    setError("");
    try {
      const selected = await pickDirectory("Select Rule Target Folder", rule.targetDir);
      if (!selected) return;
      const canonical = await validateFolderIfTauri(selected);
      clearInvalidPath(canonical);
      await setFolderRules(
        folderRules.map((r) => (r.id === rule.id ? { ...r, targetDir: canonical } : r))
      );
    } catch (err) {
      setError(formatInvokeError(err, "Invalid target folder."));
    }
  };

  const handleDeleteRule = async (id: string) => {
    setError("");
    try {
      await setFolderRules(folderRules.filter((r) => r.id !== id));
    } catch (err) {
      setError(formatInvokeError(err, "Failed to remove routing rule."));
    }
  };

  const handleSaveTemplate = async () => {
    setError("");
    setTemplateSavedMsg("");
    try {
      await setFilenameTemplate(activeTemplateDraft.trim());
      setTemplateDraft(null);
      setTemplateSavedMsg("Saved");
    } catch (err) {
      setError(formatInvokeError(err, "Failed to save filename template."));
    }
  };

  const handleClearTemplate = async () => {
    setError("");
    setTemplateSavedMsg("");
    try {
      setTemplateDraft(null);
      await setFilenameTemplate("");
      setTemplateSavedMsg("Cleared");
    } catch (err) {
      setError(formatInvokeError(err, "Failed to clear filename template."));
    }
  };

  const handleInsertToken = (token: string) => {
    setTemplateSavedMsg("");
    setTemplateDraft((prev) => `${prev ?? filenameTemplate}{${token}}`);
  };

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-amber-500 dark:text-amber-400">
          <FolderGit2 className="h-4 w-4 shrink-0" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Folder Auto-Routing &amp; Rules
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="auto-route-category" className="text-[11px] text-muted-foreground cursor-pointer">
            Auto-route by category
          </Label>
          <Switch
            id="auto-route-category"
            checked={autoRouteByCategory}
            onCheckedChange={(checked) => {
              setError("");
              void setAutoRouteByCategory(checked).catch((err) => {
                setError(formatInvokeError(err, "Failed to toggle auto-routing."));
              });
            }}
            aria-label="Toggle auto-route downloads by category"
          />
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Precedence: manual choice &gt; domain rule &gt; extension rule &gt; category folder &gt; default directory.
      </p>

      {/* Category Folders */}
      <div className="space-y-1.5 pt-1 border-t border-border/50">
        <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
          Category Folders
        </Label>
        <div className="grid gap-1.5">
          {ROUTABLE_CATEGORIES.map((category) => {
            const currentDir = categoryFolders[category] || "";
            const offlineReason = currentDir ? visibleInvalidPaths[currentDir] : undefined;
            return (
              <div key={category} className="flex items-center gap-2">
                <span className="w-28 shrink-0 text-xs font-medium text-foreground">
                  {CATEGORY_LABELS[category]}
                </span>
                <Input
                  aria-label={`${CATEGORY_LABELS[category]} folder`}
                  value={currentDir}
                  placeholder="Uses default download directory"
                  readOnly
                  className="bg-background border-border text-foreground text-xs h-7 flex-1 min-w-0"
                />
                {offlineReason && (
                  <Badge
                    variant="outline"
                    title={offlineReason}
                    className="shrink-0 text-[10px] py-0 px-1.5 text-amber-600 dark:text-amber-400 border-amber-500/40 bg-amber-500/10 gap-1"
                  >
                    <AlertTriangle className="w-3 h-3" />
                    Offline
                  </Badge>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleBrowseCategory(category)}
                  className="h-7 px-2 text-xs shrink-0 gap-1"
                >
                  <FolderOpen className="w-3 h-3" />
                  Browse
                </Button>
                {currentDir && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleClearCategory(category)}
                    aria-label={`Clear ${CATEGORY_LABELS[category]} folder`}
                    className="h-7 w-7 p-0 shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    <X className="w-3.5 h-3.5" />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Advanced routing & naming disclosure */}
      <div className="pt-2 border-t border-border/50 space-y-2.5">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          aria-expanded={advancedOpen}
          aria-controls="folder-routing-advanced"
          className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {advancedOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>Advanced routing &amp; naming</span>
          {(folderRules.length > 0 || Boolean(filenameTemplate)) && (
            <span className="text-[10px] text-muted-foreground/80">
              ({folderRules.length} rule{folderRules.length === 1 ? "" : "s"}
              {filenameTemplate ? " · template set" : ""})
            </span>
          )}
        </button>

      {advancedOpen && (
      <div id="folder-routing-advanced" className="space-y-3">
      {/* Custom Domain & Extension Rules */}
      <div className="space-y-2">
        <Label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">
          Custom Routing Rules
        </Label>

        {folderRules.length > 0 && (
          <div className="space-y-1.5">
            {folderRules.map((rule) => {
              const offlineReason = visibleInvalidPaths[rule.targetDir];
              return (
                <div
                  key={rule.id}
                  className="flex flex-wrap sm:flex-nowrap items-center gap-2 bg-muted/30 border border-border/60 rounded-lg px-2 py-1.5"
                >
                  <Switch
                    checked={rule.enabled}
                    onCheckedChange={(checked) => void handleToggleRule(rule.id, checked)}
                    aria-label={`Toggle rule ${rule.pattern}`}
                  />
                  <Badge variant="secondary" className="text-[10px] py-0 px-1.5 uppercase shrink-0">
                    {rule.matchType}
                  </Badge>
                  <span className="font-mono text-xs text-foreground truncate max-w-[140px]" title={rule.pattern}>
                    {rule.pattern}
                  </span>
                  <span className="text-muted-foreground text-xs shrink-0">→</span>
                  <span className="text-xs text-muted-foreground truncate flex-1 min-w-0" title={rule.targetDir}>
                    {rule.targetDir}
                  </span>
                  {offlineReason && (
                    <Badge
                      variant="outline"
                      title={offlineReason}
                      className="shrink-0 text-[10px] py-0 px-1.5 text-amber-600 dark:text-amber-400 border-amber-500/40 bg-amber-500/10 gap-1"
                    >
                      <AlertTriangle className="w-3 h-3" />
                      Offline
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleBrowseRuleDir(rule)}
                    aria-label={`Change folder for ${rule.pattern}`}
                    className="h-7 w-7 p-0 shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleDeleteRule(rule.id)}
                    aria-label={`Delete rule ${rule.pattern}`}
                    className="h-7 w-7 p-0 shrink-0 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
          <select
            aria-label="Rule match type"
            value={newMatchType}
            onChange={(e) => setNewMatchType(e.target.value as FolderRuleMatchType)}
            className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground shrink-0"
          >
            <option value="domain">Domain</option>
            <option value="extension">Extension</option>
          </select>
          <Input
            aria-label="Rule pattern"
            value={newPattern}
            onChange={(e) => setNewPattern(e.target.value)}
            placeholder={newMatchType === "domain" ? "*.github.com" : "iso"}
            className="h-8 text-xs bg-background border-border w-36 shrink-0"
          />
          <Input
            aria-label="Rule target directory"
            value={newTargetDir}
            onChange={(e) => setNewTargetDir(e.target.value)}
            placeholder="/path/to/target/folder"
            className="h-8 text-xs bg-background border-border flex-1 min-w-[140px]"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleBrowseNewRuleDir()}
            aria-label="Browse rule target folder"
            className="h-8 px-2 text-xs shrink-0"
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => void handleAddRule()}
            className="h-8 px-2.5 text-xs shrink-0 gap-1"
          >
            <Plus className="w-3.5 h-3.5" />
            Add
          </Button>
        </div>
      </div>

      {/* Smart Filename Template */}
      <div className="space-y-2 pt-2 border-t border-border/50">
        <div className="flex items-center justify-between gap-2">
          <Label
            htmlFor="filename-template"
            className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide"
          >
            Filename Template
          </Label>
          {templateSavedMsg && (
            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-medium">
              {templateSavedMsg}
            </span>
          )}
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
          <Input
            id="filename-template"
            aria-label="Filename template"
            value={activeTemplateDraft}
            onChange={(e) => {
              setTemplateSavedMsg("");
              setTemplateDraft(e.target.value);
            }}
            placeholder="{name}.{ext} (leave empty to keep original)"
            className="h-8 text-xs font-mono bg-background border-border flex-1 min-w-0"
          />
          <Button
            type="button"
            size="sm"
            onClick={() => void handleSaveTemplate()}
            disabled={!isTemplateDirty}
            className="h-8 px-2.5 text-xs shrink-0"
          >
            Save
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleClearTemplate()}
            disabled={!activeTemplateDraft && !filenameTemplate}
            className="h-8 px-2.5 text-xs shrink-0"
          >
            Clear
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] text-muted-foreground mr-0.5">Tokens:</span>
          {FILENAME_TEMPLATE_TOKENS.map((token) => (
            <button
              key={token}
              type="button"
              onClick={() => handleInsertToken(token)}
              className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-muted/60 hover:bg-muted border border-border/70 text-foreground transition-colors"
            >
              {`{${token}}`}
            </button>
          ))}
        </div>

        <p className="text-[11px] text-muted-foreground truncate" title={templatePreview}>
          Preview: <span className="font-mono text-foreground">{templatePreview}</span>
        </p>

        {!templateValidation.valid && (
          <div role="alert" className="space-y-0.5">
            {templateValidation.warnings.map((warning) => (
              <p
                key={warning}
                className="text-[11px] text-amber-600 dark:text-amber-400 flex items-start gap-1.5"
              >
                <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                <span>{warning}</span>
              </p>
            ))}
          </div>
        )}
      </div>
      </div>
      )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </section>
  );
}
