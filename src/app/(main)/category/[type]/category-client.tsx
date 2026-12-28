"use client";

import { useActiveDownloads, useCompletedDownloads, useFailedDownloads } from "@/store/selectors/downloadSelectors";
import { DownloadListView } from "@/components/download-list-view";
import { dedupeDownloadsByGid } from "@/lib/downloadUiHelpers";
import { getFileCategory } from "@/lib/utils";
import { useParams } from "next/navigation";
import { Folder } from "lucide-react";
import { useMemo } from "react";

export function CategoryClient() {
  const params = useParams();
  const rawType = params?.type;
  const type = typeof rawType === "string" ? rawType : Array.isArray(rawType) ? rawType[0] || "all" : "all";

  const active = useActiveDownloads();
  const completed = useCompletedDownloads();
  const failed = useFailedDownloads();

  const allDownloads = useMemo(
    () => dedupeDownloadsByGid([...active, ...completed, ...failed]),
    [active, completed, failed]
  );

  const filteredDownloads = useMemo(() => {
    const normalized = type.toLowerCase();
    return allDownloads.filter((d) => {
      if (normalized === "all") return true;
      const filePath = d.files?.[0]?.path || "";
      const category = getFileCategory(filePath);
      return category === normalized;
    });
  }, [allDownloads, type]);

  const categoryName = type ? type.charAt(0).toUpperCase() + type.slice(1) : "All";

  return (
    <DownloadListView
      title={categoryName}
      description={`Viewing all ${categoryName.toLowerCase()} downloads.`}
      downloads={filteredDownloads}
      emptyIcon={Folder}
      emptyTitle={`No ${categoryName.toLowerCase()} files found`}
      emptyMessage={`You haven't downloaded any ${categoryName.toLowerCase()} files yet.`}
    />
  );
}
