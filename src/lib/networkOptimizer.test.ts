import { describe, it, expect } from 'vitest';
import { calculateOptimalSplit } from './networkOptimizer';

describe('calculateOptimalSplit', () => {
  describe('Dynamic throughput profile (default)', () => {
    it('allocates maximum 32 splits and 16 per server when dynamicEnabled is omitted', () => {
      expect(calculateOptimalSplit({})).toEqual({
        split: 32,
        maxConnectionPerServer: 16,
        minSplitSize: '1M',
      });
    });

    it('allocates maximum 32 splits when dynamicEnabled is true regardless of userSetting', () => {
      expect(calculateOptimalSplit({ userSetting: 4, dynamicEnabled: true })).toEqual({
        split: 32,
        maxConnectionPerServer: 16,
        minSplitSize: '1M',
      });
    });
  });

  describe('Manual Override (dynamicEnabled = false)', () => {
    it('honors user manual setting within bounds', () => {
      const result = calculateOptimalSplit({
        userSetting: 4,
        dynamicEnabled: false,
      });

      expect(result).toEqual({
        split: 4,
        maxConnectionPerServer: 4,
        minSplitSize: '1M',
      });
    });

    it('caps maxConnectionPerServer to 16 even if user chooses up to 32', () => {
      const result = calculateOptimalSplit({
        userSetting: 32,
        dynamicEnabled: false,
      });

      expect(result).toEqual({
        split: 32,
        maxConnectionPerServer: 16,
        minSplitSize: '1M',
      });
    });

    it('clamps user settings between 1 and 32', () => {
      const belowMin = calculateOptimalSplit({
        userSetting: 0,
        dynamicEnabled: false,
      });
      expect(belowMin.split).toBe(1);
      expect(belowMin.maxConnectionPerServer).toBe(1);

      const aboveMax = calculateOptimalSplit({
        userSetting: 64,
        dynamicEnabled: false,
      });
      expect(aboveMax.split).toBe(32);
      expect(aboveMax.maxConnectionPerServer).toBe(16);
    });
  });
});
