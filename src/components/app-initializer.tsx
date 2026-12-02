"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useAppStore } from "@/store";
import { invoke } from "@tauri-apps/api/core";
import { formatSpeed, isSafeHttpUrl, sanitizeHeaderLines, type DetectedChecksum } from "@/lib/utils";

export function AppInitializer() {
  const pathname = usePathname();
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  
  useEffect(() => {
    setSelectedDownload(null);
  }, [pathname, setSelectedDownload]);

  const active = useAppStore((state) => state.active);
  const globalSpeed = useAppStore((state) => state.globalSpeed);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const showTaskbarProgress = useAppStore((state) => state.showTaskbarProgress);

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
      return;
    }

    if (showTaskbarProgress) {
      if (active.length > 0) {
        let total = 0;
        let completed = 0;
        for (const d of active) {
          total += Number(d.totalLength) || 0;
          completed += Number(d.completedLength) || 0;
        }
        const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
        invoke('set_taskbar_progress', { progress: pct, status: 'normal' }).catch(console.warn);
      } else {
        invoke('set_taskbar_progress', { progress: null, status: 'none' }).catch(console.warn);
      }
    } else {
      invoke('set_taskbar_progress', { progress: null, status: 'none' }).catch(console.warn);
    }

    const tooltip = active.length > 0
      ? `Purrfect DL: ${active.length} active (${formatSpeed(globalSpeed, speedUnit)})`
      : 'Purrfect DL — Ready';
    invoke('update_tray_tooltip', { tooltip }).catch(console.warn);
  }, [active, globalSpeed, speedUnit, showTaskbarProgress]);

  const fetchDownloads = useAppStore((state) => state.fetchDownloads);
  const stageDownload = useAppStore((state) => state.stageDownload);
  const initSettings = useAppStore((state) => state.initSettings);
  const pauseAllDownloads = useAppStore((state) => state.pauseAllDownloads);
  const resumeAllDownloads = useAppStore((state) => state.resumeAllDownloads);

  useEffect(() => {
    let active = true;
    const unlistens: (() => void)[] = [];
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      import('@tauri-apps/api/core').then(({ invoke }) => {
        if (!active) return;
        invoke<string | null>('get_aria2_error').then(err => {
          if (err && active) {
            useAppStore.getState().setEngineStatus('error', err);
          }
        }).catch(() => {});
      }).catch(console.warn);

      import('@tauri-apps/api/event').then(({ listen }) => {
        if (!active) return;
        listen('tray-pause-all', () => pauseAllDownloads()).then(f => {
          if (active) unlistens.push(f); else f();
        }).catch(console.warn);
        listen('tray-resume-all', () => resumeAllDownloads()).then(f => {
          if (active) unlistens.push(f); else f();
        }).catch(console.warn);
        listen<boolean>('tray-autostart-changed', (event) => {
          useAppStore.setState({ autoStart: event.payload });
        }).then(f => {
          if (active) unlistens.push(f); else f();
        }).catch(console.warn);
        listen<string>('aria2-error', (event) => {
          useAppStore.getState().setEngineStatus('error', event.payload);
        }).then(f => {
          if (active) unlistens.push(f); else f();
        }).catch(console.warn);
      }).catch(console.warn);
    }
    return () => {
      active = false;
      unlistens.forEach(f => f());
    };
  }, [pauseAllDownloads, resumeAllDownloads]);

  useEffect(() => {
    // Initialize Settings
    initSettings();

    // Adaptive polling: 1s when downloads are active, 3s when idle to conserve system resources
    let timer: NodeJS.Timeout;
    let isRunning = true;
    const poll = async () => {
      if (!isRunning) return;
      await fetchDownloads();
      if (!isRunning) return;
      const hasActive = useAppStore.getState().active.length > 0;
      timer = setTimeout(poll, hasActive ? 1000 : 3000);
    };
    poll();
    
    // Listen for browser integration events
    let unlisten: (() => void) | undefined;
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      import('@tauri-apps/api/event')
        .then(({ listen }) => {
          if (!isRunning) return;
          return listen('browser-download', (event) => {
            const payload = event.payload as Record<string, unknown>;
            if (!payload || typeof payload.url !== 'string' || !isSafeHttpUrl(payload.url)) {
              return;
            }
            const safeUrl = payload.url.trim();
            const safeReferrer =
              typeof payload.referrer === 'string' && isSafeHttpUrl(payload.referrer)
                ? payload.referrer.trim()
                : undefined;

            const rawHeaders: string[] = [];
            if (typeof payload.cookies === 'string') rawHeaders.push(`Cookie: ${payload.cookies}`);
            if (safeReferrer) rawHeaders.push(`Referer: ${safeReferrer}`);
            if (typeof payload.userAgent === 'string') rawHeaders.push(`User-Agent: ${payload.userAgent}`);
            const headers = sanitizeHeaderLines(rawHeaders);

            stageDownload({
              url: safeUrl,
              sourceUrl: safeReferrer || safeUrl,
              headers,
              filename: typeof payload.filename === 'string' ? payload.filename : undefined,
              fileSize: typeof payload.fileSize === 'number' ? payload.fileSize : undefined,
              checksum:
                typeof payload.checksum === 'object' && payload.checksum !== null
                  ? (payload.checksum as DetectedChecksum)
                  : undefined,
            });
          }).then((f) => {
            if (isRunning) {
              unlisten = f;
            } else {
              f();
            }
          });
        })
        .catch((e) => console.warn("Tauri event listen failed:", e));
    }

    // Handle Drag & Drop
    const handleDragOver = (e: DragEvent) => e.preventDefault();
    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      const rawDrop = e.dataTransfer?.getData('text/plain') || e.dataTransfer?.getData('text/uri-list') || '';
      const candidateUrl = rawDrop
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith('#'));
      if (candidateUrl && isSafeHttpUrl(candidateUrl)) {
        stageDownload({ url: candidateUrl, headers: [] });
      }
    };
    
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('drop', handleDrop);

    return () => {
      isRunning = false;
      clearTimeout(timer);
      if (unlisten) unlisten();
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('drop', handleDrop);
    };
  }, [fetchDownloads, stageDownload, initSettings, pauseAllDownloads, resumeAllDownloads]);

  // Global WebKit/Browser context menu suppression
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      const target = e.target instanceof Element
        ? e.target
        : e.target instanceof Node
          ? e.target.parentElement
          : null;
      if (!target) return;
      const isEditable =
        (target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(target.closest("[contenteditable]:not([contenteditable='false'])"));
      const allowNativeMenu =
        isEditable ||
        Boolean(target.closest("input, textarea, a[href], .select-all, .select-text, [data-native-contextmenu]"));
      if (!allowNativeMenu) {
        e.preventDefault();
      }
    };

    window.addEventListener("contextmenu", handleContextMenu);
    return () => {
      window.removeEventListener("contextmenu", handleContextMenu);
    };
  }, []);

  return null;
}
