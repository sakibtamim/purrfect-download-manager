import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/lib/platform';

const RAISE_AND_NOTIFY_DEBOUNCE_MS = 1500;

let lastRaiseAt = 0;
let lastNotifyAt = 0;

export interface WindowNotificationPayload {
  title: string;
  body: string;
}

export async function raiseAndNotifyWindow(
  notification: WindowNotificationPayload
): Promise<void> {
  if (!isTauri()) {
    return;
  }

  const now = Date.now();
  if (now - lastRaiseAt >= RAISE_AND_NOTIFY_DEBOUNCE_MS) {
    lastRaiseAt = now;
    try {
      try {
        await invoke('raise_window');
      } catch {
        // fallback to Tauri window APIs below
      }
      const appWindow = getCurrentWindow();
      await appWindow.unminimize();
      await appWindow.show();
      await appWindow.setAlwaysOnTop(true);
      await appWindow.setFocus();
      try {
        await appWindow.requestUserAttention(UserAttentionType.Critical);
      } catch {
        // ignore if platform does not support user attention
      }
    } catch (e) {
      console.warn('Failed to focus window', e);
    }
  }

  if (now - lastNotifyAt >= RAISE_AND_NOTIFY_DEBOUNCE_MS) {
    lastNotifyAt = now;
    try {
      let permissionGranted = await isPermissionGranted();
      if (!permissionGranted) {
        const permission = await requestPermission();
        permissionGranted = permission === 'granted';
      }
      if (permissionGranted) {
        sendNotification({
          title: notification.title,
          body: notification.body,
        });
      }
    } catch (e) {
      console.warn('Notification failed', e);
    }
  }
}

export async function clearWindowAlwaysOnTop(): Promise<void> {
  if (!isTauri()) {
    return;
  }
  try {
    const appWindow = getCurrentWindow();
    await appWindow.setAlwaysOnTop(false);
  } catch (e) {
    console.warn('Failed to reset always on top', e);
  }
}

export function _resetWindowAttentionForTesting(): void {
  lastRaiseAt = 0;
  lastNotifyAt = 0;
}
