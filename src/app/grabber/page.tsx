"use client";
/* eslint-disable @next/next/no-img-element */

import { useState } from "react";
import { useDownloadStore } from "@/store/downloadStore";
import { fetchPublicUrl } from "@/lib/platform";
import { ytdlpClient, YtDlpVideoInfo } from "@/lib/ytdlpClient";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Download,
  Globe,
  Film,
  Image as ImageIcon,
  Link as LinkIcon,
  FileVideo,
  Activity,
  Search,
} from "lucide-react";
import { cn, isPublicHttpUrl, isSafeHttpUrl } from "@/lib/utils";
import { extractGrabbedLinks, type GrabbedLink } from "@/lib/grabberUtils";

const SCAN_TIMEOUT_MS = 15_000;
const MAX_SCAN_HTML_BYTES = 2 * 1024 * 1024;

export default function GrabberPage() {
  const [activeTab, setActiveTab] = useState<"media" | "site">("media");
  const { addDownload, stageDownload } = useDownloadStore();

  // Media Downloader State
  const [mediaUrl, setMediaUrl] = useState("");
  const [isExtracting, setIsExtracting] = useState(false);
  const [mediaInfo, setMediaInfo] = useState<YtDlpVideoInfo | null>(null);
  const [mediaError, setMediaError] = useState("");

  // Site Grabber State
  const [siteUrl, setSiteUrl] = useState("");
  const [isScanning, setIsScanning] = useState(false);
  const [isQueueing, setIsQueueing] = useState(false);
  const [grabbedLinks, setGrabbedLinks] = useState<GrabbedLink[]>([]);
  const [siteError, setSiteError] = useState("");

  // --- MEDIA DOWNLOADER HANDLERS ---
  const handleExtractMedia = async () => {
    const trimmed = mediaUrl.trim();
    if (!trimmed) return;
    if (!isSafeHttpUrl(trimmed)) {
      setMediaError("Please enter a valid HTTP or HTTPS URL.");
      return;
    }
    setIsExtracting(true);
    setMediaError("");
    setMediaInfo(null);

    try {
      const info = await ytdlpClient.extractVideoInfo(trimmed);
      setMediaInfo(info);
    } catch (e: unknown) {
      setMediaError(
        e instanceof Error
          ? e.message
          : "Failed to extract media. Make sure yt-dlp sidecar is installed."
      );
    } finally {
      setIsExtracting(false);
    }
  };

  const handleDownloadMedia = () => {
    if (!mediaInfo) return;
    const sanitizedTitle = mediaInfo.title.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
    const targetFormat = mediaInfo.formats && mediaInfo.formats.length > 0 ? mediaInfo.formats[0] : null;
    const targetUrl = targetFormat?.url || mediaInfo.url;
    if (!isSafeHttpUrl(targetUrl)) {
      setMediaError("Extracted media URL is not a valid HTTP or HTTPS URL.");
      return;
    }
    const targetExt = targetFormat?.ext || mediaInfo.ext || "mp4";
    const filename = `${sanitizedTitle}.${targetExt}`;

    stageDownload({
      url: targetUrl,
      sourceUrl: isSafeHttpUrl(mediaUrl.trim()) ? mediaUrl.trim() : undefined,
      headers: [],
      filename: filename,
      fileSize: targetFormat?.fileSize || mediaInfo.fileSize,
      mediaFormats: mediaInfo.formats,
    });

    setMediaInfo(null);
    setMediaUrl("");
  };

  // --- SITE GRABBER HANDLERS ---
  const handleScanSite = async () => {
    const targetUrl = siteUrl.trim();
    if (!targetUrl) return;
    if (!isSafeHttpUrl(targetUrl) || !isPublicHttpUrl(targetUrl)) {
      setSiteError("Please enter a valid public HTTP or HTTPS URL.");
      return;
    }
    setIsScanning(true);
    setSiteError("");
    setGrabbedLinks([]);

    const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
    const timeoutId = setTimeout(() => controller?.abort(), SCAN_TIMEOUT_MS);

    try {
      const res = await fetchPublicUrl({
        url: targetUrl,
        method: "GET",
        maxBytes: MAX_SCAN_HTML_BYTES,
        signal: controller?.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const baseUrl = res.finalUrl && isSafeHttpUrl(res.finalUrl) ? res.finalUrl : targetUrl;
      const parser = new DOMParser();
      const doc = parser.parseFromString(res.body, "text/html");
      const { links, skippedUnsafe } = extractGrabbedLinks(doc, baseUrl);

      setGrabbedLinks(links);
      if (links.length === 0 && skippedUnsafe > 0) {
        setSiteError(`Skipped ${skippedUnsafe} unsafe non-HTTP(S) link(s).`);
      }
    } catch (e: unknown) {
      setSiteError(e instanceof Error ? e.message : "Failed to scan site. Check the URL.");
    } finally {
      clearTimeout(timeoutId);
      setIsScanning(false);
    }
  };

  const toggleLinkSelection = (targetUrl: string) => {
    setGrabbedLinks((links) =>
      links.map((link) =>
        link.url === targetUrl ? { ...link, selected: !link.selected } : link
      )
    );
  };

  const selectAll = (type: "all" | "image" | "video") => {
    setGrabbedLinks((links) =>
      links.map((l) => ({
        ...l,
        selected: type === "all" ? true : l.type === type,
      }))
    );
  };

  const deselectAll = () => {
    setGrabbedLinks((links) => links.map((l) => ({ ...l, selected: false })));
  };

  const handleDownloadSelected = async () => {
    const selected = grabbedLinks.filter((l) => l.selected);
    if (selected.length === 0 || isQueueing) return;

    setIsQueueing(true);
    setSiteError("");
    try {
      const results = await Promise.allSettled(
        selected.map((link) => {
          if (!isSafeHttpUrl(link.url)) {
            return Promise.reject(new Error(`Unsafe URL skipped: ${link.url}`));
          }
          return addDownload(link.url, [], undefined);
        })
      );

      const succeededUrls = new Set<string>();
      const failedMessages: string[] = [];

      results.forEach((result, idx) => {
        if (result.status === "fulfilled") {
          succeededUrls.add(selected[idx].url);
        } else {
          const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
          failedMessages.push(reason);
        }
      });

      if (succeededUrls.size > 0) {
        setGrabbedLinks((links) => links.filter((l) => !succeededUrls.has(l.url)));
      }
      if (failedMessages.length > 0) {
        setSiteError(
          `Failed to queue ${failedMessages.length} of ${selected.length} download(s): ${failedMessages[0]}`
        );
      }
    } finally {
      setIsQueueing(false);
    }
  };

  const selectedCount = grabbedLinks.filter((l) => l.selected).length;

  return (
    <div className="space-y-4 max-w-full">
      {/* Page Header + Segmented Pill Control */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-border/60">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground flex items-center gap-2">
            <Globe className="w-5 h-5 text-primary shrink-0" />
            Web Tools
          </h1>
          <p className="text-xs text-muted-foreground mt-0.5">
            Extract streaming video, audio, and scrape website media.
          </p>
        </div>

        {/* Compact Segmented Pill Control */}
        <div role="tablist" aria-label="Web Tools Navigation" className="flex items-center bg-muted/60 p-0.5 rounded-lg border border-border h-8 shrink-0">
          <button
            type="button"
            role="tab"
            id="tab-media"
            aria-selected={activeTab === "media"}
            aria-controls="panel-media"
            onClick={() => setActiveTab("media")}
            className={cn(
              "flex items-center gap-1.5 px-3 h-7 rounded-md text-xs font-medium transition-colors",
              activeTab === "media"
                ? "bg-background text-foreground shadow-xs font-semibold"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Film className="w-3.5 h-3.5" /> Media Downloader
          </button>
          <button
            type="button"
            role="tab"
            id="tab-site"
            aria-selected={activeTab === "site"}
            aria-controls="panel-site"
            onClick={() => setActiveTab("site")}
            className={cn(
              "flex items-center gap-1.5 px-3 h-7 rounded-md text-xs font-medium transition-colors",
              activeTab === "site"
                ? "bg-background text-foreground shadow-xs font-semibold"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Globe className="w-3.5 h-3.5" /> Site Grabber
          </button>
        </div>
      </div>

      {/* MEDIA DOWNLOADER TAB */}
      {activeTab === "media" && (
        <div role="tabpanel" id="panel-media" aria-labelledby="tab-media" className="space-y-4 max-w-4xl">
          {/* Unified Inline Input Group */}
          <div className="bg-card/70 border border-border rounded-xl p-4 space-y-3">
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="flex-1 flex items-center bg-background rounded-lg border border-border px-3 h-9 focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20 transition-all text-xs">
                <LinkIcon className="w-3.5 h-3.5 text-muted-foreground mr-2 shrink-0" />
                <input
                  type="url"
                  placeholder="Paste YouTube, Twitter, TikTok, or streaming URL..."
                  aria-label="Target streaming video URL"
                  value={mediaUrl}
                  onChange={(e) => setMediaUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleExtractMedia();
                  }}
                  className="bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground/60 w-full"
                />
              </div>
              <Button
                onClick={handleExtractMedia}
                disabled={isExtracting || !mediaUrl.trim()}
                size="sm"
                className="h-9 px-4 gap-1.5 text-xs shrink-0 shadow-xs"
              >
                {isExtracting ? (
                  <Activity className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Search className="w-3.5 h-3.5" />
                )}
                Extract Media
              </Button>
            </div>

            {mediaError && (
              <p className="text-xs text-red-500 bg-red-500/10 p-2.5 rounded-lg border border-red-500/20">
                {mediaError}
              </p>
            )}
          </div>

          {/* Compact Video Preview Card */}
          {mediaInfo && (
            <div className="bg-card border border-border rounded-xl p-4 space-y-3.5 animate-in fade-in duration-200">
              <div className="flex flex-col sm:flex-row gap-4">
                {mediaInfo.thumbnail && isSafeHttpUrl(mediaInfo.thumbnail) ? (
                  <img
                    src={mediaInfo.thumbnail}
                    alt={mediaInfo.title}
                    className="w-full sm:w-44 h-28 object-cover rounded-lg border border-border shadow-xs shrink-0"
                  />
                ) : (
                  <div className="w-full sm:w-44 h-28 bg-muted rounded-lg flex items-center justify-center shrink-0">
                    <FileVideo className="w-8 h-8 text-muted-foreground" />
                  </div>
                )}

                <div className="flex-1 min-w-0 flex flex-col justify-between space-y-2">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground line-clamp-2 leading-snug" title={mediaInfo.title}>
                      {mediaInfo.title}
                    </h3>
                    <div className="flex items-center gap-2 mt-1.5 text-xs text-muted-foreground">
                      {mediaInfo.duration > 0 && (
                        <span>
                          {Math.floor(mediaInfo.duration / 60)}:
                          {String(mediaInfo.duration % 60).padStart(2, "0")}
                        </span>
                      )}
                      {mediaInfo.fileSize > 0 && (
                        <>
                          <span>•</span>
                          <span>{(mediaInfo.fileSize / (1024 * 1024)).toFixed(1)} MB</span>
                        </>
                      )}
                      <span>•</span>
                      <span className="uppercase text-[11px] font-mono">{mediaInfo.ext}</span>
                    </div>
                  </div>

                  <div className="pt-1">
                    <Button onClick={handleDownloadMedia} size="sm" className="h-8 gap-1.5 text-xs shadow-xs">
                      <Download className="w-3.5 h-3.5" />
                      Add to Download Queue
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SITE GRABBER TAB */}
      {activeTab === "site" && (
        <div role="tabpanel" id="panel-site" aria-labelledby="tab-site" className="space-y-4">
          {/* Unified Inline Input Group */}
          <div className="bg-card/70 border border-border rounded-xl p-4 space-y-3">
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="flex-1 flex items-center bg-background rounded-lg border border-border px-3 h-9 focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20 transition-all text-xs">
                <Globe className="w-3.5 h-3.5 text-muted-foreground mr-2 shrink-0" />
                <input
                  type="url"
                  placeholder="https://example.com/gallery or any webpage URL..."
                  aria-label="Target website URL to scrape"
                  value={siteUrl}
                  onChange={(e) => setSiteUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleScanSite();
                  }}
                  className="bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground/60 w-full"
                />
              </div>
              <Button
                onClick={handleScanSite}
                disabled={isScanning || !siteUrl.trim()}
                size="sm"
                className="h-9 px-4 gap-1.5 text-xs shrink-0 shadow-xs"
              >
                {isScanning ? (
                  <Activity className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Search className="w-3.5 h-3.5" />
                )}
                Scan Page
              </Button>
            </div>

            {siteError && (
              <p className="text-xs text-red-500 bg-red-500/10 p-2.5 rounded-lg border border-red-500/20">
                {siteError}
              </p>
            )}
          </div>

          {/* High-Density Scraped Links Table */}
          {grabbedLinks.length > 0 && (
            <div className="bg-card border border-border rounded-xl overflow-hidden shadow-xs">
              {/* Batch Controls Toolbar */}
              <div className="p-3 border-b border-border flex flex-wrap items-center justify-between gap-2 bg-muted/30">
                <div className="flex items-center gap-2">
                  <Badge variant="secondary" className="text-xs font-medium">
                    {grabbedLinks.length} Files Found
                  </Badge>
                  <Badge variant="outline" className="text-xs border-primary/30 text-primary">
                    {selectedCount} Selected
                  </Badge>
                </div>

                <div className="flex items-center gap-1.5">
                  <Button variant="ghost" size="xs" onClick={() => selectAll("image")} className="h-7 text-xs">
                    All Images
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => selectAll("video")} className="h-7 text-xs">
                    All Videos
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => selectAll("all")} className="h-7 text-xs">
                    Select All
                  </Button>
                  <Button variant="ghost" size="xs" onClick={deselectAll} className="h-7 text-xs text-muted-foreground">
                    Clear
                  </Button>
                  <div className="w-px h-4 bg-border mx-1" />
                  <Button
                    size="sm"
                    onClick={() => void handleDownloadSelected()}
                    disabled={selectedCount === 0 || isQueueing}
                    className="h-7 gap-1.5 text-xs shadow-xs"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {isQueueing ? "Queueing..." : `Download Selected (${selectedCount})`}
                  </Button>
                </div>
              </div>

              {/* Table */}
              <div className="max-h-96 overflow-y-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-[11px] font-medium text-muted-foreground uppercase bg-muted/60 sticky top-0 border-b border-border select-none">
                    <tr>
                      <th className="px-3 py-2 w-10">
                        <input
                          type="checkbox"
                          aria-label="Select all links"
                          className="rounded border-border bg-background text-primary focus:ring-primary"
                          checked={grabbedLinks.length > 0 && grabbedLinks.every((l) => l.selected)}
                          onChange={() => {
                            const allSelected = grabbedLinks.every((l) => l.selected);
                            setGrabbedLinks((links) =>
                              links.map((l) => ({ ...l, selected: !allSelected }))
                            );
                          }}
                        />
                      </th>
                      <th className="px-3 py-2 w-20">Type</th>
                      <th className="px-3 py-2">File / Text</th>
                      <th className="px-3 py-2">URL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {grabbedLinks.map((link) => (
                      <tr
                        key={link.url}
                        className={cn(
                          "h-9 transition-colors cursor-pointer",
                          link.selected ? "bg-primary/10 hover:bg-primary/15" : "hover:bg-muted/40"
                        )}
                        onClick={() => toggleLinkSelection(link.url)}
                      >
                        <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select link ${link.text || link.url}`}
                            className="rounded border-border bg-background text-primary focus:ring-primary"
                            checked={link.selected}
                            onChange={() => toggleLinkSelection(link.url)}
                          />
                        </td>
                        <td className="px-3 py-1.5 whitespace-nowrap">
                          {link.type === "image" && (
                            <Badge variant="outline" className="text-[10px] py-0 border-amber-500/30 text-amber-600 dark:text-amber-400">
                              <ImageIcon className="w-3 h-3 mr-1" /> IMG
                            </Badge>
                          )}
                          {link.type === "video" && (
                            <Badge variant="outline" className="text-[10px] py-0 border-blue-500/30 text-blue-600 dark:text-blue-400">
                              <FileVideo className="w-3 h-3 mr-1" /> VID
                            </Badge>
                          )}
                          {link.type === "link" && (
                            <Badge variant="outline" className="text-[10px] py-0 border-slate-500/30 text-slate-600 dark:text-slate-400">
                              <LinkIcon className="w-3 h-3 mr-1" /> LNK
                            </Badge>
                          )}
                        </td>
                        <td className="px-3 py-1.5 text-foreground truncate max-w-[200px]" title={link.text}>
                          {link.text || "N/A"}
                        </td>
                        <td className="px-3 py-1.5 text-muted-foreground font-mono text-[11px] truncate max-w-[320px]" title={link.url}>
                          {link.url}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
