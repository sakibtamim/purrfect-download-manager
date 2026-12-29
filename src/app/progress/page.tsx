"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { DownloadProgressView } from "@/components/progress/download-progress-view";

function ProgressPageContent() {
  const searchParams = useSearchParams();
  const gid = searchParams.get("gid") || "";
  return <DownloadProgressView gid={gid} />;
}

export default function ProgressPage() {
  return (
    <Suspense
      fallback={
        <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground">
          Loading download progress...
        </div>
      }
    >
      <ProgressPageContent />
    </Suspense>
  );
}
