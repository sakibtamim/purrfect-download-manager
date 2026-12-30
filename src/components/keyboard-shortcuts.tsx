"use client";

import { useEffect, useMemo, useRef } from "react";
import type { Aria2Download } from "@/lib/aria2Client";
import { DeleteDownloadDialog } from "@/components/delete-download-dialog";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  bindingHasModifier,
  matchesShortcutBinding,
  type KeyboardShortcutBindings,
} from "@/lib/keyboardShortcuts";
import { useAppStore } from "@/store";
import type { DownloadState } from "@/store/types";

export const COMMAND_PALETTE_SELECTOR = "[data-pdm-command-palette]";
export const SEARCH_INPUT_SELECTOR = "[data-pdm-search-input]";
export const SHORTCUT_RECORDER_SELECTOR = "[data-pdm-shortcut-recorder]";
const DIALOG_SELECTOR = '[role="dialog"], [aria-modal="true"]';
const OTHER_DIALOG_SELECTOR =
  '[role="dialog"]:not([data-pdm-command-palette]), [aria-modal="true"]:not([data-pdm-command-palette])';
const FLOATING_MENU_SELECTOR = '[role="menu"], [role="listbox"]';

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const INTERACTIVE_SELECTOR = `${EDITABLE_SELECTOR}, a, button, summary, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="checkbox"], [role="switch"], [role="tab"]`;

export interface TargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export interface ModalStateFlags {
  isCommandPaletteOpen: boolean;
  isAddDownloadOpen: boolean;
  hasStagedDownload: boolean;
  hasStagedBatch: boolean;
  hasStagedPlaylist: boolean;
  hasPendingPostQueueAction: boolean;
  deleteRequestGid: string | null;
  isClearCompletedOpen: boolean;
}

export interface ShortcutKeyEvent {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | TargetLike | null;
}

export interface ShortcutContext extends ModalStateFlags {
  selectedDownloadId: string | null;
  hasSearchInput: boolean;
  hasOtherDialogOpen: boolean;
  hasFloatingMenuOpen?: boolean;
  isRecordingShortcut?: boolean;
}

export type ShortcutAction =
  | "toggle-command-palette"
  | "open-add-download"
  | "focus-search"
  | "toggle-pause-selected"
  | "request-delete-selected"
  | "close-command-palette"
  | "close-details-panel"
  | null;

function asTargetLike(target: EventTarget | TargetLike | null | undefined): TargetLike | null {
  if (!target || typeof target !== "object") return null;
  return target as TargetLike;
}

export function isEditableTarget(target: EventTarget | TargetLike | null | undefined): boolean {
  const el = asTargetLike(target);
  if (!el) return false;

  const tag = el.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return true;
  }

  if (Boolean(el.isContentEditable)) {
    return true;
  }

  const contentEditableAttr = el.getAttribute?.("contenteditable");
  if (
    contentEditableAttr !== null &&
    contentEditableAttr !== undefined &&
    contentEditableAttr.toLowerCase() !== "false"
  ) {
    return true;
  }

  if (typeof el.closest === "function" && el.closest(EDITABLE_SELECTOR)) {
    return true;
  }

  return false;
}

export function isInteractiveTarget(target: EventTarget | TargetLike | null | undefined): boolean {
  if (isEditableTarget(target)) return true;

  const el = asTargetLike(target);
  if (!el) return false;

  const tag = el.tagName?.toLowerCase();
  if (tag === "a" || tag === "button" || tag === "summary") {
    return true;
  }

  const role = el.getAttribute?.("role")?.toLowerCase();
  if (
    role === "button" ||
    role === "link" ||
    role === "menuitem" ||
    role === "option" ||
    role === "checkbox" ||
    role === "switch" ||
    role === "tab"
  ) {
    return true;
  }

  if (typeof el.closest === "function" && el.closest(INTERACTIVE_SELECTOR)) {
    return true;
  }

  return false;
}

function hasNonPaletteStoreModal(flags?: Partial<ModalStateFlags>): boolean {
  if (!flags) return false;
  return Boolean(
    flags.isAddDownloadOpen ||
      flags.hasStagedDownload ||
      flags.hasStagedBatch ||
      flags.hasStagedPlaylist ||
      flags.hasPendingPostQueueAction ||
      flags.deleteRequestGid ||
      flags.isClearCompletedOpen
  );
}

export function hasOpenDialog(
  doc?: Pick<Document, "querySelector"> | null,
  modalFlags?: Partial<ModalStateFlags>
): boolean {
  if (modalFlags?.isCommandPaletteOpen || hasNonPaletteStoreModal(modalFlags)) {
    return true;
  }
  if (doc?.querySelector(DIALOG_SELECTOR)) {
    return true;
  }
  return false;
}

export function hasOtherOpenDialog(
  doc?: Pick<Document, "querySelector"> | null,
  modalFlags?: Partial<ModalStateFlags>
): boolean {
  if (hasNonPaletteStoreModal(modalFlags)) {
    return true;
  }
  if (doc?.querySelector(OTHER_DIALOG_SELECTOR)) {
    return true;
  }
  return false;
}

function isShortcutRecorderTarget(
  doc?: Pick<Document, "activeElement"> | null,
  eventTarget?: EventTarget | TargetLike | null
): boolean {
  const activeEl = asTargetLike(doc?.activeElement ?? null);
  if (typeof activeEl?.closest === "function" && activeEl.closest(SHORTCUT_RECORDER_SELECTOR)) {
    return true;
  }
  const targetEl = asTargetLike(eventTarget ?? null);
  if (typeof targetEl?.closest === "function" && targetEl.closest(SHORTCUT_RECORDER_SELECTOR)) {
    return true;
  }
  return false;
}

export function classifyShortcut(
  event: ShortcutKeyEvent,
  ctx: ShortcutContext,
  bindings: KeyboardShortcutBindings = DEFAULT_SHORTCUT_BINDINGS
): ShortcutAction {
  if (event.defaultPrevented || ctx.isRecordingShortcut) {
    return null;
  }

  const mod = Boolean(event.ctrlKey || event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  const key = event.key.toLowerCase();

  const otherDialogOpen = ctx.hasOtherDialogOpen || hasNonPaletteStoreModal(ctx);
  const anyDialogOpen = ctx.isCommandPaletteOpen || otherDialogOpen;

  if (key === "escape" && !mod && !alt && !shift) {
    if (ctx.isCommandPaletteOpen && !otherDialogOpen) {
      return "close-command-palette";
    }
    if (otherDialogOpen || ctx.hasFloatingMenuOpen) {
      return null;
    }
    if (isEditableTarget(event.target)) {
      return null;
    }
    if (ctx.selectedDownloadId) {
      return "close-details-panel";
    }
    return null;
  }

  if (matchesShortcutBinding(event, bindings.commandPalette)) {
    if (event.repeat || otherDialogOpen) {
      return null;
    }
    if (!bindingHasModifier(bindings.commandPalette) && isInteractiveTarget(event.target)) {
      return null;
    }
    return "toggle-command-palette";
  }

  if (matchesShortcutBinding(event, bindings.newDownload)) {
    if (event.repeat || anyDialogOpen) {
      return null;
    }
    if (!bindingHasModifier(bindings.newDownload) && isInteractiveTarget(event.target)) {
      return null;
    }
    return "open-add-download";
  }

  if (matchesShortcutBinding(event, bindings.focusSearch)) {
    if (event.repeat || anyDialogOpen || !ctx.hasSearchInput) {
      return null;
    }
    if (!bindingHasModifier(bindings.focusSearch) && isInteractiveTarget(event.target)) {
      return null;
    }
    return "focus-search";
  }

  if (matchesShortcutBinding(event, bindings.togglePauseResume)) {
    if (event.repeat || anyDialogOpen || !ctx.selectedDownloadId) {
      return null;
    }
    if (isInteractiveTarget(event.target)) {
      return null;
    }
    return "toggle-pause-selected";
  }

  if (matchesShortcutBinding(event, bindings.deleteSelected)) {
    if (event.repeat || anyDialogOpen || !ctx.selectedDownloadId) {
      return null;
    }
    if (isInteractiveTarget(event.target)) {
      return null;
    }
    return "request-delete-selected";
  }

  return null;
}

export function focusSearchInput(
  doc: Pick<Document, "querySelector"> | null = typeof document !== "undefined" ? document : null
): boolean {
  const input = doc?.querySelector(SEARCH_INPUT_SELECTOR);
  if (!(input instanceof HTMLInputElement)) {
    return false;
  }
  input.focus();
  input.select();
  return true;
}

function getModalFlagsFromState(state: DownloadState): ModalStateFlags {
  return {
    isCommandPaletteOpen: state.isCommandPaletteOpen,
    isAddDownloadOpen: state.isAddDownloadOpen,
    hasStagedDownload: Boolean(state.stagedDownload),
    hasStagedBatch: Boolean(state.stagedBatch),
    hasStagedPlaylist: Boolean(state.stagedPlaylist),
    hasPendingPostQueueAction: Boolean(state.pendingPostQueueAction),
    deleteRequestGid: state.deleteRequestGid,
    isClearCompletedOpen: state.isClearCompletedOpen,
  };
}

export function resolveDeleteRequestDownload(
  deleteRequestGid: string | null,
  downloads: ReadonlyArray<Aria2Download>
): Aria2Download | null {
  if (!deleteRequestGid) return null;
  return downloads.find((d) => d.gid === deleteRequestGid) ?? null;
}

export function shouldClearMissingDeleteRequest(
  deleteRequestGid: string | null,
  downloads: ReadonlyArray<Pick<Aria2Download, "gid">>
): boolean {
  if (!deleteRequestGid) return false;
  return !downloads.some((d) => d.gid === deleteRequestGid);
}

function findDownloadByGid(state: DownloadState, gid: string | null) {
  if (!gid) return undefined;
  return [...state.active, ...state.completed, ...state.failed].find((d) => d.gid === gid);
}

export function KeyboardShortcuts() {
  const escapeBlockedByOverlayRef = useRef(false);
  const deleteRequestGid = useAppStore((state) => state.deleteRequestGid);
  const clearDeleteRequest = useAppStore((state) => state.clearDeleteRequest);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const active = useAppStore((state) => state.active);
  const completed = useAppStore((state) => state.completed);
  const failed = useAppStore((state) => state.failed);

  const allDownloads = useMemo(
    () => [...active, ...completed, ...failed],
    [active, completed, failed]
  );
  const pendingDeleteDownload = useMemo(
    () => resolveDeleteRequestDownload(deleteRequestGid, allDownloads),
    [deleteRequestGid, allDownloads]
  );

  useEffect(() => {
    if (shouldClearMissingDeleteRequest(deleteRequestGid, allDownloads)) {
      clearDeleteRequest();
    }
  }, [deleteRequestGid, allDownloads, clearDeleteRequest]);

  useEffect(() => {
    const handleCaptureKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isShortcutRecorderTarget(document, e.target)) {
        escapeBlockedByOverlayRef.current = false;
        return;
      }
      const state = useAppStore.getState();
      const flags = getModalFlagsFromState(state);
      escapeBlockedByOverlayRef.current =
        hasOpenDialog(document, flags) || Boolean(document.querySelector(FLOATING_MENU_SELECTOR));
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const recording = isShortcutRecorderTarget(document, e.target);
      if (recording) {
        escapeBlockedByOverlayRef.current = false;
        return;
      }

      const state = useAppStore.getState();
      const flags = getModalFlagsFromState(state);
      const isEscape = e.key === "Escape";

      if (isEscape && escapeBlockedByOverlayRef.current) {
        escapeBlockedByOverlayRef.current = false;
        if (state.isCommandPaletteOpen && !hasOtherOpenDialog(document, flags) && !e.defaultPrevented) {
          e.preventDefault();
          state.setCommandPaletteOpen(false);
        }
        return;
      }

      const action = classifyShortcut(
        e,
        {
          ...flags,
          selectedDownloadId: state.selectedDownloadId,
          hasSearchInput: Boolean(document.querySelector(SEARCH_INPUT_SELECTOR)),
          hasOtherDialogOpen: hasOtherOpenDialog(document, flags),
          hasFloatingMenuOpen: Boolean(document.querySelector(FLOATING_MENU_SELECTOR)),
          isRecordingShortcut: recording,
        },
        state.keyboardShortcuts
      );

      if (!action) return;

      switch (action) {
        case "toggle-command-palette": {
          e.preventDefault();
          state.setCommandPaletteOpen(!state.isCommandPaletteOpen);
          break;
        }
        case "open-add-download": {
          e.preventDefault();
          state.setAddDownloadOpen(true);
          break;
        }
        case "focus-search": {
          if (focusSearchInput(document)) {
            e.preventDefault();
          }
          break;
        }
        case "toggle-pause-selected": {
          const target = findDownloadByGid(state, state.selectedDownloadId);
          if (!target) return;
          if (target.status === "active" || target.status === "waiting") {
            e.preventDefault();
            void state.pauseDownload(target.gid).catch(console.warn);
          } else if (target.status === "paused") {
            e.preventDefault();
            void state.resumeDownload(target.gid).catch(console.warn);
          }
          break;
        }
        case "request-delete-selected": {
          const target = findDownloadByGid(state, state.selectedDownloadId);
          if (!target) return;
          e.preventDefault();
          state.requestDeleteDownload(target.gid);
          break;
        }
        case "close-command-palette": {
          e.preventDefault();
          state.setCommandPaletteOpen(false);
          break;
        }
        case "close-details-panel": {
          e.preventDefault();
          state.setSelectedDownload(null);
          break;
        }
      }
    };

    window.addEventListener("keydown", handleCaptureKeyDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleCaptureKeyDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const handleConfirmDelete = async (deleteLocalFile: boolean) => {
    if (!pendingDeleteDownload) {
      clearDeleteRequest();
      return;
    }
    const targetGid = pendingDeleteDownload.gid;
    await deleteDownload(targetGid, deleteLocalFile);
    if (useAppStore.getState().selectedDownloadId === targetGid) {
      setSelectedDownload(null);
    }
    clearDeleteRequest();
  };

  return (
    <DeleteDownloadDialog
      open={Boolean(pendingDeleteDownload)}
      onOpenChange={(open) => {
        if (!open) {
          clearDeleteRequest();
        }
      }}
      onConfirm={handleConfirmDelete}
      checkboxId="delete-local-shortcut"
    />
  );
}
