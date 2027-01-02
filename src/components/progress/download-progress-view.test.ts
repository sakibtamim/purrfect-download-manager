import { describe, it, expect } from "vitest";
import {
  getNextPollDelayOnError,
  getProgressPollIntervalMs,
  MAX_CONSECUTIVE_POLL_ERRORS,
} from "./download-progress-view";

describe("download-progress-view poll recovery", () => {
  it("retries transient RPC errors with bounded exponential backoff before halting", () => {
    expect(MAX_CONSECUTIVE_POLL_ERRORS).toBe(5);
    expect(getNextPollDelayOnError(1)).toBe(1000);
    expect(getNextPollDelayOnError(2)).toBe(2000);
    expect(getNextPollDelayOnError(3)).toBe(4000);
    expect(getNextPollDelayOnError(4)).toBe(8000);
    expect(getNextPollDelayOnError(5)).toBeNull();
    expect(getNextPollDelayOnError(10)).toBeNull();
  });

  it("slows polling intervals when document is hidden", () => {
    expect(getProgressPollIntervalMs("active", false)).toBe(1000);
    expect(getProgressPollIntervalMs("waiting", false)).toBe(1000);
    expect(getProgressPollIntervalMs("active", true)).toBe(5000);
    expect(getProgressPollIntervalMs("waiting", true)).toBe(5000);
    expect(getProgressPollIntervalMs("paused", false)).toBe(3000);
    expect(getProgressPollIntervalMs("paused", true)).toBe(15000);
  });
});
