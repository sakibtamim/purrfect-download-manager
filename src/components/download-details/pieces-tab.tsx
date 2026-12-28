"use client";

import { useMemo } from "react";
import type { Aria2Download } from "@/lib/aria2Client";
import { formatBytes } from "@/lib/downloadUiHelpers";

export interface PiecesTabProps {
  download: Aria2Download;
}

const MAX_RENDERED_PIECES = 1000;

export function PiecesTab({ download }: PiecesTabProps) {
  const bitfieldStr = download.bitfield || "";
  const numPieces = parseInt(download.numPieces || "0", 10) || 0;
  const pieceLength = parseInt(download.pieceLength || "0", 10) || 0;

  const { completedPieces, displayPieces } = useMemo(() => {
    const pieces: boolean[] = [];
    if (bitfieldStr) {
      for (let i = 0; i < bitfieldStr.length; i++) {
        const val = parseInt(bitfieldStr[i], 16);
        pieces.push((val & 8) !== 0);
        pieces.push((val & 4) !== 0);
        pieces.push((val & 2) !== 0);
        pieces.push((val & 1) !== 0);
      }
    }
    const actualPieces = pieces.slice(0, numPieces);
    const completed = actualPieces.filter(Boolean).length;

    let rendered = actualPieces;
    if (numPieces > MAX_RENDERED_PIECES) {
      const chunkSize = Math.ceil(numPieces / MAX_RENDERED_PIECES);
      rendered = [];
      for (let i = 0; i < numPieces; i += chunkSize) {
        const chunk = actualPieces.slice(i, i + chunkSize);
        const downloadedCount = chunk.filter(Boolean).length;
        rendered.push(downloadedCount > chunk.length / 2);
      }
    }
    return { completedPieces: completed, displayPieces: rendered };
  }, [bitfieldStr, numPieces]);

  return (
    <div className="space-y-3">
      <div className="p-3 rounded-xl bg-background border border-border space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-foreground">Chunk Piece Bitfield</span>
          <span className="text-[11px] font-mono text-muted-foreground">
            {numPieces > 0
              ? `${completedPieces} / ${numPieces} Blocks Downloaded (${formatBytes(pieceLength)}/piece)`
              : "Continuous Stream"}
          </span>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Visual representation of downloaded file chunks across multi-thread segments:
        </p>
        {numPieces > 0 ? (
          <div className="flex flex-wrap gap-[3px] p-2.5 rounded-lg bg-card border border-border max-h-[160px] overflow-y-auto">
            {displayPieces.map((isDownloaded, i) => (
              <div
                key={i}
                className={`h-3 w-3 rounded-[2px] transition-colors ${
                  isDownloaded ? "bg-emerald-500 shadow-xs" : "bg-muted border border-border/50"
                }`}
                title={`Block #${i + 1} (${isDownloaded ? "Downloaded" : "Pending"})`}
              />
            ))}
          </div>
        ) : (
          <div className="p-4 border border-dashed border-border rounded-lg bg-card/30 text-center">
            <p className="text-xs text-muted-foreground">
              Direct streaming active. File downloaded as a continuous sequential byte-stream.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
