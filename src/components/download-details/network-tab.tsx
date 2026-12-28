"use client";

import { Badge } from "@/components/ui/badge";
import type { Aria2Download } from "@/lib/aria2Client";
import { formatSpeed, type SpeedUnit } from "@/lib/utils";

export const RANGE_PROXY_URI_RE = /^http:\/\/127\.0\.0\.1:\d+\/stream\//;

export function resolveConnectionEndpoint(
  uri: string,
  metadata?: { sourceUrl?: string; downloadUrl?: string }
): { host: string; protocol: string; port: string; viaProxy: boolean } {
  if (RANGE_PROXY_URI_RE.test(uri)) {
    const candidates = [metadata?.downloadUrl, metadata?.sourceUrl];
    for (const candidate of candidates) {
      if (!candidate || RANGE_PROXY_URI_RE.test(candidate)) continue;
      try {
        const parsed = new URL(candidate);
        if (parsed.hostname) {
          return {
            host: parsed.hostname,
            protocol: parsed.protocol.replace(":", "").toUpperCase(),
            port: parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
            viaProxy: true,
          };
        }
      } catch (err) {
        console.debug("[network-tab] Skipping invalid proxy metadata URL:", err);
      }
    }
    return {
      host: "Local Range Proxy",
      protocol: "HTTPS",
      port: "443",
      viaProxy: true,
    };
  }

  let host = "Unknown";
  let port = "Unknown";
  let protocol = "HTTP";
  try {
    const parsedUrl = new URL(uri);
    host = parsedUrl.hostname;
    protocol = parsedUrl.protocol.replace(":", "").toUpperCase();
    port = parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80");
  } catch (err) {
    console.debug("[network-tab] Failed to parse connection URI:", err);
  }
  return { host, protocol, port, viaProxy: false };
}

export interface NetworkTabProps {
  download: Aria2Download;
  speed: number;
  speedUnit: SpeedUnit;
  metadata?: { sourceUrl?: string; downloadUrl?: string };
}

export function NetworkTab({ download, speed, speedUnit, metadata }: NetworkTabProps) {
  const uris = download.files?.[0]?.uris || [];
  const connCount = download.connections || "0";
  const numConn = parseInt(connCount, 10) || 0;

  const hostMap = new Map<
    string,
    { host: string; port: string; protocol: string; viaProxy: boolean; count: number }
  >();
  if (numConn > 0 && uris.length > 0) {
    uris.forEach((u) => {
      const ep = resolveConnectionEndpoint(u.uri, metadata);
      const key = `${ep.host}:${ep.port}`;
      const existing = hostMap.get(key);
      if (existing) {
        existing.count++;
        if (ep.viaProxy) {
          existing.viaProxy = true;
        }
      } else {
        hostMap.set(key, {
          host: ep.host,
          port: ep.port,
          protocol: ep.protocol,
          viaProxy: ep.viaProxy,
          count: 1,
        });
      }
    });
  }
  const uniqueHosts = Array.from(hostMap.values());

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="bg-background border border-border rounded-lg px-3 py-1.5 flex items-center gap-2">
          <span className="text-xs text-muted-foreground uppercase font-semibold">Connections:</span>
          <Badge variant="secondary" className="font-mono text-xs">
            {numConn > 1
              ? `${connCount} Parallel Streams (Split)`
              : numConn === 1
              ? "1 Active Stream"
              : "0 Active Streams"}
          </Badge>
        </div>
        <div className="bg-background border border-border rounded-lg px-3 py-1.5 flex items-center gap-2">
          <span className="text-xs text-muted-foreground uppercase font-semibold">Throughput:</span>
          <Badge variant="outline" className="font-mono text-xs text-primary border-primary/30">
            {speed > 0 ? formatSpeed(speed, speedUnit) : "--"}
          </Badge>
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full text-sm text-left">
          <thead className="bg-background border-b border-border text-muted-foreground text-xs uppercase tracking-wider">
            <tr>
              <th className="px-4 py-2 font-semibold">Host</th>
              <th className="px-4 py-2 font-semibold">Protocol / Port</th>
              <th className="px-4 py-2 font-semibold">Allocated Sockets</th>
              <th className="px-4 py-2 font-semibold">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {uniqueHosts.length > 0 ? (
              uniqueHosts.map((h) => {
                const statusLabel =
                  download.status === "active"
                    ? speed > 0
                      ? "Active"
                      : "Connected"
                    : download.status === "paused"
                    ? "Paused"
                    : download.status === "waiting"
                    ? "Waiting"
                    : "Idle";
                const statusBadgeClass =
                  download.status === "active"
                    ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
                    : download.status === "paused"
                    ? "bg-amber-500/10 text-amber-500 border-amber-500/20"
                    : "bg-muted text-muted-foreground border-border";
                return (
                  <tr key={`${h.host}:${h.port}:${h.protocol}`} className="hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-2 text-foreground font-mono text-xs max-w-[280px]" title={h.host}>
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="truncate">{h.host}</span>
                        {h.viaProxy && (
                          <Badge
                            variant="outline"
                            className="shrink-0 bg-blue-500/10 text-blue-500 border-blue-500/20 text-[10px] py-0 font-sans font-normal"
                          >
                            Range Turbo
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-foreground text-xs font-mono">
                      {h.protocol} / {h.port}
                    </td>
                    <td className="px-4 py-2 text-foreground font-mono text-xs">
                      {uniqueHosts.length === 1 ? (
                        <>
                          <span className="font-semibold">{numConn}</span> socket{numConn !== 1 ? "s" : ""}
                        </>
                      ) : (
                        <span className="text-muted-foreground font-sans">Shared pool ({numConn} total)</span>
                      )}
                    </td>
                    <td className="px-4 py-2">
                      <Badge
                        variant="outline"
                        className={`text-[10px] py-0 font-normal ${statusBadgeClass}`}
                      >
                        {statusLabel}
                      </Badge>
                    </td>
                  </tr>
                );
              })
            ) : (
              <tr>
                <td colSpan={4} className="px-4 py-4 text-center text-muted-foreground text-xs">
                  {numConn > 0 ? `${connCount} peer connections established` : "No active connections"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
