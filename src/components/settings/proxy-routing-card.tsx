"use client";

import { useState, useEffect, useRef } from "react";
import { AlertCircle, Check, ChevronDown, ChevronRight, Plus, Shield, Trash2, Waypoints } from "lucide-react";
import { useDownloadStore } from "@/store/downloadStore";
import { formatInvokeError } from "@/lib/diagnostics";
import { isTauri } from "@/lib/platform";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  previewProxyMatch,
  validateProxyConfig,
  type ProxyConfig,
  type ProxyConfigStatus,
  type ProxyDefaultMode,
  type ProxyEntry,
  type ProxyProtocol,
  type ProxyRule,
} from "@/lib/proxyConfig";

function formatCredentialBackendLabel(backend: string | null): string {
  if (backend === "file-0600") {
    return "Saved locally (restricted to your user account)";
  }
  const trimmed = backend?.trim();
  return trimmed ? `Saved (${trimmed})` : "Saved";
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function ProxyRoutingCard() {
  const storedConfig = useDownloadStore((state) => state.proxyConfig);
  const setProxyConfig = useDownloadStore((state) => state.setProxyConfig);

  const [editedDraft, setEditedDraft] = useState<ProxyConfig | null>(null);
  const editedDraftRef = useRef<ProxyConfig | null>(null);
  const savingRef = useRef(false);
  const draft = editedDraft ?? storedConfig;
  const setDraft = (updater: (prev: ProxyConfig) => ProxyConfig) => {
    setEditedDraft((prev) => {
      const next = updater(prev ?? storedConfig);
      editedDraftRef.current = next;
      return next;
    });
  };

  const [passwordDrafts, setPasswordDrafts] = useState<Record<string, string>>({});
  const [deletedProxyIds, setDeletedProxyIds] = useState<string[]>([]);
  const [credentialBackend, setCredentialBackend] = useState<string | null>(null);
  const [previewInput, setPreviewInput] = useState("https://cdn.example.com/file.zip");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<ProxyConfigStatus>("get_proxy_config_status"))
      .then((status) => {
        if (!active || !status) return;
        if (typeof status.credentialBackend === "string") {
          setCredentialBackend(status.credentialBackend);
        }
      })
      .catch((err) => {
        console.warn("Failed to read proxy credential backend status:", err);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!savedNotice) return;
    const t = window.setTimeout(() => setSavedNotice(false), 2500);
    return () => window.clearTimeout(t);
  }, [savedNotice]);

  const handleAddProxy = () => {
    const newEntry: ProxyEntry = {
      id: makeId("proxy"),
      name: `Proxy ${draft.proxies.length + 1}`,
      protocol: "http",
      host: "",
      port: 8080,
      hasPassword: false,
      enabled: true,
      priority: (draft.proxies.length + 1) * 10,
    };
    setError("");
    setDraft((prev) => ({ ...prev, proxies: [...prev.proxies, newEntry] }));
  };

  const handleUpdateProxy = (id: string, patch: Partial<ProxyEntry>) => {
    setError("");
    setDraft((prev) => ({
      ...prev,
      proxies: prev.proxies.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    }));
  };

  const handleDeleteProxy = (id: string) => {
    setError("");
    setDeletedProxyIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setPasswordDrafts((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setDraft((prev) => ({
      ...prev,
      defaultProxyId: prev.defaultProxyId === id ? undefined : prev.defaultProxyId,
      proxies: prev.proxies.filter((p) => p.id !== id),
      rules: prev.rules.filter((r) => r.target !== id),
    }));
  };

  const handleAddRule = () => {
    const newRule: ProxyRule = {
      id: makeId("prule"),
      pattern: "*.example.com",
      target: "direct",
      enabled: true,
    };
    setError("");
    setDraft((prev) => ({ ...prev, rules: [...prev.rules, newRule] }));
  };

  const handleUpdateRule = (id: string, patch: Partial<ProxyRule>) => {
    setError("");
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    }));
  };

  const handleDeleteRule = (id: string) => {
    setError("");
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.filter((r) => r.id !== id),
    }));
  };

  const refreshProxyStatus = async (
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  ): Promise<boolean> => {
    const status = await invoke<ProxyConfigStatus>("get_proxy_config_status");
    if (typeof status?.credentialBackend === "string") {
      setCredentialBackend(status.credentialBackend);
    }
    if (status?.config) {
      useDownloadStore.setState({ proxyConfig: status.config });
      return true;
    }
    return false;
  };

  const handleToggleEnabled = async (checked: boolean) => {
    if (savingRef.current) return;
    const nextStored: ProxyConfig = { ...storedConfig, enabled: checked };
    const validationErr = validateProxyConfig(nextStored);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      await setProxyConfig(nextStored);
      const hadDraft = editedDraftRef.current !== null;
      setEditedDraft((prev) => {
        const next = prev ? { ...prev, enabled: checked } : null;
        editedDraftRef.current = next;
        return next;
      });
      if (!hadDraft) setSavedNotice(true);
    } catch (err) {
      setError(formatInvokeError(err, "Failed to update proxy routing."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    const validationErr = validateProxyConfig(draft);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError("");
    let configSaved = false;
    try {
      await setProxyConfig(draft);
      configSaved = true;
      if (isTauri()) {
        const { invoke } = await import("@tauri-apps/api/core");
        const pendingDeleted = [...deletedProxyIds];
        for (const deletedId of pendingDeleted) {
          await invoke("delete_proxy_credential", { proxyId: deletedId });
          setDeletedProxyIds((prev) => prev.filter((id) => id !== deletedId));
        }
        for (const [proxyId, password] of Object.entries(passwordDrafts)) {
          if (!password) continue;
          const entry = draft.proxies.find((p) => p.id === proxyId);
          if (!entry) continue;
          await invoke("set_proxy_credential", {
            proxyId,
            username: entry.username || null,
            password,
          });
          setPasswordDrafts((prev) => {
            const next = { ...prev };
            delete next[proxyId];
            return next;
          });
        }
        await refreshProxyStatus(invoke);
      }
      setDeletedProxyIds([]);
      setPasswordDrafts({});
      editedDraftRef.current = null;
      setEditedDraft(null);
      setSavedNotice(true);
    } catch (err) {
      if (configSaved && isTauri()) {
        try {
          const { invoke } = await import("@tauri-apps/api/core");
          const synced = await refreshProxyStatus(invoke);
          if (synced) {
            editedDraftRef.current = null;
            setEditedDraft(null);
          }
        } catch (refreshErr) {
          console.warn("Failed to refresh proxy status after partial save:", refreshErr);
        }
      }
      setError(formatInvokeError(err, "Failed to save proxy routing settings."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <section className="bg-card/70 border border-border rounded-xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-indigo-500 dark:text-indigo-400">
          <Waypoints className="h-4 w-4 shrink-0" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
            Proxy Routing &amp; Rules
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="proxy-enabled" className="text-[11px] text-muted-foreground cursor-pointer">
            {draft.enabled ? "Enabled" : "Disabled"}
          </Label>
          <Switch
            id="proxy-enabled"
            checked={draft.enabled}
            disabled={saving}
            onCheckedChange={(checked) => {
              void handleToggleEnabled(checked);
            }}
            aria-label="Toggle proxy routing"
          />
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Route downloads and metadata requests through HTTP/HTTPS proxies with ordered domain rules.
        Only HTTP and HTTPS proxies are supported.
      </p>

      <div className="flex items-center justify-between gap-3 py-1.5 border-t border-border/50">
        <div className="space-y-0.5">
          <Label htmlFor="proxy-allow-local" className="text-xs font-medium text-foreground cursor-pointer">
            Allow local / LAN proxy hosts
          </Label>
          <p className="text-[11px] text-muted-foreground">
            Opt-in for loopback or private proxies (e.g. 127.0.0.1:7890 or corporate 10.x).
          </p>
        </div>
        <Switch
          id="proxy-allow-local"
          checked={draft.allowLocalProxy}
          onCheckedChange={(checked) => {
            setError("");
            setDraft((prev) => ({ ...prev, allowLocalProxy: checked }));
          }}
          aria-label="Allow local or LAN proxy hosts"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-border/50">
        <Label htmlFor="proxy-default-mode" className="text-xs font-medium text-foreground">
          Default Route
        </Label>
        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          <select
            id="proxy-default-mode"
            value={draft.defaultMode}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                defaultMode: e.target.value as ProxyDefaultMode,
              }))
            }
            className="h-8 max-w-full min-w-0 rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="direct">Direct</option>
            <option value="proxy">Specific Proxy</option>
            <option value="pool">Proxy Pool (round-robin)</option>
          </select>
          {draft.defaultMode === "proxy" && (
            <select
              aria-label="Default proxy"
              value={draft.defaultProxyId || ""}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  defaultProxyId: e.target.value || undefined,
                }))
              }
              className="h-8 max-w-full min-w-0 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="">Select proxy…</option>
              {draft.proxies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.host}:{p.port})
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {/* Proxies List (always visible when default route uses a proxy or pool, or when advanced rules are expanded) */}
      {(advancedOpen || draft.defaultMode !== "direct") && (
      <div className="pt-2 border-t border-border/50 space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium text-foreground">Proxies</h3>
          <Button type="button" variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={handleAddProxy}>
            <Plus className="h-3 w-3" /> Add Proxy
          </Button>
        </div>

        {draft.proxies.length === 0 ? (
          <p className="text-[11px] text-muted-foreground italic">No proxies configured.</p>
        ) : (
          <div className="space-y-2">
            {draft.proxies.map((proxy) => (
              <div key={proxy.id} className="rounded-lg border border-border/80 bg-background/60 p-2.5 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label="Proxy name"
                    placeholder="Name"
                    value={proxy.name}
                    onChange={(e) => handleUpdateProxy(proxy.id, { name: e.target.value })}
                    className="h-7 text-xs w-32"
                  />
                  <select
                    aria-label="Proxy protocol"
                    value={proxy.protocol}
                    onChange={(e) =>
                      handleUpdateProxy(proxy.id, { protocol: e.target.value as ProxyProtocol })
                    }
                    className="h-7 rounded-md border border-border bg-background px-2 text-xs"
                  >
                    <option value="http">HTTP</option>
                    <option value="https">HTTPS</option>
                  </select>
                  <Input
                    aria-label="Proxy host"
                    placeholder="host or IP"
                    value={proxy.host}
                    onChange={(e) => handleUpdateProxy(proxy.id, { host: e.target.value })}
                    className="h-7 text-xs font-mono flex-1 min-w-[140px]"
                  />
                  <Input
                    aria-label="Proxy port"
                    type="number"
                    min={1}
                    max={65535}
                    value={proxy.port}
                    onChange={(e) => handleUpdateProxy(proxy.id, { port: Number(e.target.value) })}
                    className="h-7 text-xs font-mono w-20"
                  />
                  <Switch
                    checked={proxy.enabled}
                    onCheckedChange={(checked) => handleUpdateProxy(proxy.id, { enabled: checked })}
                    aria-label={`Enable proxy ${proxy.name}`}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0 text-muted-foreground hover:text-red-500"
                    onClick={() => handleDeleteProxy(proxy.id)}
                    aria-label={`Delete proxy ${proxy.name}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Input
                    aria-label="Proxy username"
                    placeholder="Username (optional)"
                    value={proxy.username || ""}
                    onChange={(e) =>
                      handleUpdateProxy(proxy.id, { username: e.target.value || undefined })
                    }
                    className="h-7 text-xs w-40"
                  />
                  <Input
                    aria-label="Proxy password (optional)"
                    type="password"
                    placeholder={proxy.hasPassword ? "•••••••• (replace)" : "Password (optional)"}
                    value={passwordDrafts[proxy.id] || ""}
                    onChange={(e) =>
                      setPasswordDrafts((prev) => ({ ...prev, [proxy.id]: e.target.value }))
                    }
                    className="h-7 text-xs w-48"
                  />
                  {proxy.hasPassword && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                      <Shield className="h-3 w-3" />
                      {formatCredentialBackendLabel(credentialBackend)}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {/* Advanced routing rules disclosure */}
      <div className="pt-2 border-t border-border/50 space-y-2.5">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          aria-expanded={advancedOpen}
          aria-controls="proxy-routing-advanced"
          className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {advancedOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>Advanced routing rules</span>
          {(draft.proxies.length > 0 || draft.rules.length > 0) && (
            <span className="text-[10px] text-muted-foreground/80">
              ({draft.proxies.length} prox{draft.proxies.length === 1 ? "y" : "ies"} · {draft.rules.length} rule{draft.rules.length === 1 ? "" : "s"})
            </span>
          )}
        </button>

      {advancedOpen && (
      <div id="proxy-routing-advanced" className="space-y-3">
      {/* Domain Rules */}
      <div className="space-y-2 pt-2 border-t border-border/50">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium text-foreground">Domain Rules (first match wins)</h3>
          <Button type="button" variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={handleAddRule}>
            <Plus className="h-3 w-3" /> Add Rule
          </Button>
        </div>

        {draft.rules.length === 0 ? (
          <p className="text-[11px] text-muted-foreground italic">No domain rules configured.</p>
        ) : (
          <div className="space-y-1.5">
            {draft.rules.map((rule) => (
              <div key={rule.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-background/50 p-2">
                <Input
                  aria-label="Domain pattern"
                  placeholder="*.example.com"
                  value={rule.pattern}
                  onChange={(e) => handleUpdateRule(rule.id, { pattern: e.target.value })}
                  className="h-7 text-xs font-mono flex-1 min-w-[160px]"
                />
                <select
                  aria-label="Rule target"
                  value={rule.target}
                  onChange={(e) => handleUpdateRule(rule.id, { target: e.target.value })}
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs"
                >
                  <option value="direct">Direct</option>
                  <option value="pool">Proxy Pool</option>
                  {draft.proxies.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <Switch
                  checked={rule.enabled}
                  onCheckedChange={(checked) => handleUpdateRule(rule.id, { enabled: checked })}
                  aria-label={`Enable rule ${rule.pattern}`}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 p-0 text-muted-foreground hover:text-red-500"
                  onClick={() => handleDeleteRule(rule.id)}
                  aria-label={`Delete rule ${rule.pattern}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Live Preview */}
      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border/50">
        <Label htmlFor="proxy-preview-input" className="text-[11px] text-muted-foreground">
          Test Match:
        </Label>
        <Input
          id="proxy-preview-input"
          value={previewInput}
          onChange={(e) => setPreviewInput(e.target.value)}
          className="h-7 text-xs font-mono flex-1 min-w-[180px]"
        />
        <span className="text-[11px] text-foreground/80 font-mono">
          → {previewProxyMatch(draft, previewInput)}
        </span>
      </div>
      </div>
      )}
      </div>

      {error && (
        <p className="text-xs text-red-500 flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        {savedNotice && (
          <span className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
            <Check className="w-3.5 h-3.5" /> Saved
          </span>
        )}
        <Button type="button" size="sm" className="h-8 text-xs" onClick={() => void handleSave()} disabled={saving}>
          {saving ? "Saving…" : "Save Proxy Settings"}
        </Button>
      </div>
    </section>
  );
}
