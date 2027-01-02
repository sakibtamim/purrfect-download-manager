"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { formatInvokeError } from "@/lib/diagnostics";

export interface DeleteDownloadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (deleteLocalFile: boolean) => void | Promise<void>;
  checkboxId?: string;
}

interface DeleteDownloadDialogBodyProps {
  onClose: () => void;
  onConfirm: (deleteLocalFile: boolean) => void | Promise<void>;
  checkboxId: string;
}

function DeleteDownloadDialogBody({
  onClose,
  onConfirm,
  checkboxId,
}: DeleteDownloadDialogBodyProps) {
  const [deleteLocalFile, setDeleteLocalFile] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const handleConfirm = async () => {
    if (isDeleting) return;
    setIsDeleting(true);
    setErrorMessage("");
    try {
      await onConfirm(deleteLocalFile);
      setDeleteLocalFile(false);
      onClose();
    } catch (err) {
      setErrorMessage(formatInvokeError(err, "Failed to remove download."));
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <DialogContent onClick={(e) => e.stopPropagation()}>
      <DialogHeader>
        <DialogTitle>Remove Download</DialogTitle>
        <DialogDescription>
          Are you sure you want to remove this download from the list?
        </DialogDescription>
      </DialogHeader>
      <div className="flex items-center space-x-2 py-4">
        <input
          type="checkbox"
          id={checkboxId}
          checked={deleteLocalFile}
          onChange={(e) => setDeleteLocalFile(e.target.checked)}
          disabled={isDeleting}
          className="h-4 w-4 rounded border-border text-primary focus:ring-primary cursor-pointer"
        />
        <label
          htmlFor={checkboxId}
          className="text-sm font-medium leading-none text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-70 cursor-pointer"
        >
          Also remove the downloaded file from local disk
        </label>
      </div>
      {errorMessage && (
        <p role="alert" className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5 mb-2">
          {errorMessage}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={isDeleting}>
          Cancel
        </Button>
        <Button variant="destructive" onClick={() => void handleConfirm()} disabled={isDeleting}>
          {isDeleting ? "Removing..." : "Remove"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

/**
 * Shared delete confirmation dialog that cleanly resets its local-file checkbox
 * whenever opened or closed.
 */
export function DeleteDownloadDialog({
  open,
  onOpenChange,
  onConfirm,
  checkboxId = "delete-local-file",
}: DeleteDownloadDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DeleteDownloadDialogBody
          key={checkboxId}
          checkboxId={checkboxId}
          onClose={() => onOpenChange(false)}
          onConfirm={onConfirm}
        />
      )}
    </Dialog>
  );
}
