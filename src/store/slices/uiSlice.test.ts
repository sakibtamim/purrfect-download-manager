import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../index';
import { evaluatePostQueueTransition } from './uiSlice';

describe('evaluatePostQueueTransition', () => {
  it('never arms or triggers on initial fetch', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'shutdown',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: true,
      activeCount: 2,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(result.patch).toEqual({});
    expect(result.triggerNotify).toBeUndefined();
  });

  it('never arms or triggers when idle', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'shutdown',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(result.patch).toEqual({});
    expect(result.triggerNotify).toBeUndefined();
  });

  it('arms when active downloads are observed', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'sleep',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 1,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(result.patch).toEqual({ postQueueArmed: true, postQueueSawError: false });
    expect(result.triggerNotify).toBeUndefined();
  });

  it('arms when non-error pending muxes are observed', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'quit',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 1,
      sawNewError: false,
    });
    expect(result.patch).toEqual({ postQueueArmed: true, postQueueSawError: false });
  });

  it('does not trigger while paused items remain in active list', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'shutdown',
      postQueueArmed: true,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 1,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(result.patch).toEqual({});
    expect(result.triggerNotify).toBeUndefined();
  });

  it('tracks errors while armed and skips sleep/shutdown on drain', () => {
    const midRun = evaluatePostQueueTransition({
      postQueueAction: 'shutdown',
      postQueueArmed: true,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 1,
      nonErrorPendingMuxCount: 0,
      sawNewError: true,
    });
    expect(midRun.patch).toEqual({ postQueueSawError: true });

    const drained = evaluatePostQueueTransition({
      postQueueAction: 'shutdown',
      postQueueArmed: true,
      postQueueSawError: true,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(drained.patch).toEqual({
      postQueueArmed: false,
      postQueueSawError: false,
      postQueueAction: 'none',
    });
    expect(drained.patch.pendingPostQueueAction).toBeUndefined();
    expect(drained.triggerNotify?.title).toBe('Post-Queue Action Skipped');
    expect(drained.triggerNotify?.body).toContain('shutdown');
  });

  it('skips sleep when error occurs on the draining poll', () => {
    const drained = evaluatePostQueueTransition({
      postQueueAction: 'sleep',
      postQueueArmed: true,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 0,
      sawNewError: true,
    });
    expect(drained.patch).toEqual({
      postQueueArmed: false,
      postQueueSawError: false,
      postQueueAction: 'none',
    });
    expect(drained.triggerNotify?.body).toContain('sleep');
  });

  it('triggers countdown on clean drain for quit/sleep/shutdown and resets action', () => {
    for (const action of ['quit', 'sleep', 'shutdown'] as const) {
      const result = evaluatePostQueueTransition({
        postQueueAction: action,
        postQueueArmed: true,
        postQueueSawError: false,
        pendingPostQueueAction: null,
        wasInitialFetch: false,
        activeCount: 0,
        nonErrorPendingMuxCount: 0,
        sawNewError: false,
      });
      expect(result.patch).toEqual({
        postQueueArmed: false,
        postQueueSawError: false,
        postQueueAction: 'none',
        pendingPostQueueAction: action,
      });
      expect(result.triggerNotify).toBeUndefined();
    }
  });

  it('still triggers quit countdown even if an error occurred', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'quit',
      postQueueArmed: true,
      postQueueSawError: true,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(result.patch).toEqual({
      postQueueArmed: false,
      postQueueSawError: false,
      postQueueAction: 'none',
      pendingPostQueueAction: 'quit',
    });
  });

  it('fires notify on drain and resets action', () => {
    const clean = evaluatePostQueueTransition({
      postQueueAction: 'notify',
      postQueueArmed: true,
      postQueueSawError: false,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(clean.patch).toEqual({
      postQueueArmed: false,
      postQueueSawError: false,
      postQueueAction: 'none',
    });
    expect(clean.triggerNotify?.title).toBe('Queue Complete');
    expect(clean.triggerNotify?.body).toBe('All queued downloads have finished.');

    const withError = evaluatePostQueueTransition({
      postQueueAction: 'notify',
      postQueueArmed: true,
      postQueueSawError: true,
      pendingPostQueueAction: null,
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(withError.triggerNotify?.body).toContain('failed');
  });

  it('auto-cancels pendingPostQueueAction when a new active download starts', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'none',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: 'shutdown',
      wasInitialFetch: false,
      activeCount: 1,
      nonErrorPendingMuxCount: 0,
      sawNewError: false,
    });
    expect(result.patch).toEqual({ pendingPostQueueAction: null });
  });

  it('auto-cancels pendingPostQueueAction when a non-error pending mux appears', () => {
    const result = evaluatePostQueueTransition({
      postQueueAction: 'none',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: 'sleep',
      wasInitialFetch: false,
      activeCount: 0,
      nonErrorPendingMuxCount: 1,
      sawNewError: false,
    });
    expect(result.patch).toEqual({ pendingPostQueueAction: null });
  });
});

describe('uiSlice post-queue actions', () => {
  beforeEach(() => {
    useAppStore.getState().clearPostQueueAction();
  });

  it('defaults to ephemeral none state and updates cleanly', () => {
    expect(useAppStore.getState().postQueueAction).toBe('none');
    expect(useAppStore.getState().postQueueArmed).toBe(false);
    expect(useAppStore.getState().postQueueSawError).toBe(false);
    expect(useAppStore.getState().pendingPostQueueAction).toBeNull();

    useAppStore.getState().setPostQueueAction('sleep');
    expect(useAppStore.getState().postQueueAction).toBe('sleep');

    useAppStore.getState().setPostQueueState({
      postQueueArmed: true,
      postQueueSawError: true,
      pendingPostQueueAction: 'sleep',
    });
    expect(useAppStore.getState().postQueueArmed).toBe(true);
    expect(useAppStore.getState().pendingPostQueueAction).toBe('sleep');

    useAppStore.getState().cancelPostQueueCountdown();
    expect(useAppStore.getState().pendingPostQueueAction).toBeNull();

    useAppStore.getState().clearPostQueueAction();
    expect(useAppStore.getState().postQueueAction).toBe('none');
    expect(useAppStore.getState().postQueueArmed).toBe(false);
    expect(useAppStore.getState().postQueueSawError).toBe(false);
  });
});

describe('uiSlice deleteRequestGid lifecycle', () => {
  beforeEach(() => {
    useAppStore.getState().clearDeleteRequest();
    useAppStore.getState().setSelectedDownload(null);
  });

  it('clears deleteRequestGid when selection is cleared or switches to another download', () => {
    useAppStore.getState().setSelectedDownload('gid-1');
    useAppStore.getState().requestDeleteDownload('gid-1');
    expect(useAppStore.getState().deleteRequestGid).toBe('gid-1');

    // Re-selecting the same download preserves the active request.
    useAppStore.getState().setSelectedDownload('gid-1');
    expect(useAppStore.getState().deleteRequestGid).toBe('gid-1');

    // Switching selection clears the stale delete request.
    useAppStore.getState().setSelectedDownload('gid-2');
    expect(useAppStore.getState().deleteRequestGid).toBeNull();

    // Clearing selection clears the stale delete request.
    useAppStore.getState().requestDeleteDownload('gid-2');
    useAppStore.getState().setSelectedDownload(null);
    expect(useAppStore.getState().deleteRequestGid).toBeNull();
  });
});
