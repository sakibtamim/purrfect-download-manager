"use client";

import { Folder, HardDrive } from "lucide-react";
import { cn, formatDriveSpace, resolveSafeDriveDownloadPath, type SystemDrive } from "@/lib/utils";

export interface DriveQuickPickerProps {
  drives: SystemDrive[];
  selectedPath: string;
  fallbackDefaultDir?: string;
  onSelect: (targetPath: string) => void;
}

/**
 * Shared quick-select drive pill list used in Settings and ConfirmDownloadModal.
 */
export function DriveQuickPicker({
  drives,
  selectedPath,
  fallbackDefaultDir,
  onSelect,
}: DriveQuickPickerProps) {
  if (drives.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {drives.map((drive) => {
        const targetPath = resolveSafeDriveDownloadPath(drive.mount_point, fallbackDefaultDir);
        const isSelected = Boolean(
          targetPath && (selectedPath === targetPath || (!selectedPath && fallbackDefaultDir === targetPath))
        );
        const isHome = drive.mount_point === "/home" || drive.label.toLowerCase().includes("home");
        return (
          <button
            key={drive.id || drive.mount_point}
            type="button"
            onClick={() => {
              if (targetPath) {
                onSelect(targetPath);
              }
            }}
            className={cn(
              "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer",
              isSelected
                ? "bg-primary/15 border-primary/40 text-primary font-semibold"
                : "bg-muted/50 hover:bg-muted border-border/60 text-muted-foreground hover:text-foreground"
            )}
            title={`${drive.label} (${targetPath || drive.mount_point})`}
          >
            {isHome ? (
              <Folder className="w-3 h-3 shrink-0" />
            ) : (
              <HardDrive className="w-3 h-3 shrink-0" />
            )}
            <span>{drive.label}</span>
            {drive.free_space > 0 && (
              <span className="text-[10px] opacity-75 font-normal">
                • {formatDriveSpace(drive.free_space)}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
