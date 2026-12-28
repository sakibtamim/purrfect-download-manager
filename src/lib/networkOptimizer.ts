export interface DynamicSplitOptions {
  fileSize?: number;
  url: string;
  sourceUrl?: string;
  userSetting?: number;
  dynamicEnabled?: boolean;
}

export interface SplitResult {
  split: number;
  maxConnectionPerServer: number;
  minSplitSize: string;
}

/**
 * Deterministic connection profile helper for aria2 split settings.
 * Returns the user's clamped manual setting when `dynamicEnabled` is false,
 * or the maximum throughput profile (32 splits, 16 per server, 1M min split) when enabled.
 */
export function calculateOptimalSplit(options: DynamicSplitOptions): SplitResult {
  const { userSetting = 16, dynamicEnabled = true } = options;
  if (!dynamicEnabled) {
    const fixed = Math.max(1, Math.min(32, Math.round(userSetting)));
    return {
      split: fixed,
      maxConnectionPerServer: Math.min(fixed, 16),
      minSplitSize: '1M',
    };
  }

  return {
    split: 32,
    maxConnectionPerServer: 16,
    minSplitSize: '1M',
  };
}
