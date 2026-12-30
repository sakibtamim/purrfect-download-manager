import { TitleBar } from "@/components/title-bar";
import { Sidebar } from "@/components/sidebar";
import { DashboardHeader } from "@/components/dashboard-header";
import { AppInitializer } from "@/components/app-initializer";
import { ConfirmDownloadModal } from "@/components/confirm-download-modal";
import { BatchDownloadModal } from "@/components/batch-download-modal";
import { PlaylistDownloadModal } from "@/components/playlist-download-modal";
import { PostQueueCountdown } from "@/components/post-queue-countdown";
import { DownloadDetailsPanel } from "@/components/download-details-panel";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { CommandPalette } from "@/components/command-palette";

export default function MainLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <>
      <AppInitializer />
      <KeyboardShortcuts />
      <CommandPalette />
      <ConfirmDownloadModal />
      <BatchDownloadModal />
      <PlaylistDownloadModal />
      <PostQueueCountdown />
      <TitleBar />
      <div className="flex-1 flex overflow-hidden min-h-0">
        <Sidebar />
        <div className="flex-1 flex flex-col h-full min-w-0">
          <DashboardHeader />
          <main id="main-content" className="flex-1 overflow-y-auto p-4 md:p-5 relative min-h-0">
            {children}
          </main>
          <DownloadDetailsPanel />
        </div>
      </div>
    </>
  );
}
