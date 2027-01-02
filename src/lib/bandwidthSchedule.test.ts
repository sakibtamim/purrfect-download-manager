import { describe, it, expect } from 'vitest';
import {
  DEFAULT_BANDWIDTH_SCHEDULE,
  minutesToTimeString,
  normalizeBandwidthSchedule,
  timeStringToMinutes,
  validateBandwidthSchedule,
} from './bandwidthSchedule';

describe('bandwidthSchedule helpers', () => {
  it('converts between HH:MM strings and minute offsets', () => {
    expect(minutesToTimeString(0)).toBe('00:00');
    expect(minutesToTimeString(545)).toBe('09:05');
    expect(minutesToTimeString(1439)).toBe('23:59');
    expect(minutesToTimeString(2000)).toBe('23:59');

    expect(timeStringToMinutes('00:00')).toBe(0);
    expect(timeStringToMinutes('09:05')).toBe(545);
    expect(timeStringToMinutes('23:59')).toBe(1439);
    expect(timeStringToMinutes('24:00')).toBeNull();
    expect(timeStringToMinutes('12:60')).toBeNull();
    expect(timeStringToMinutes('9:00')).toBeNull();
  });

  it('validates valid and invalid schedules', () => {
    expect(validateBandwidthSchedule(DEFAULT_BANDWIDTH_SCHEDULE)).toBeNull();

    expect(
      validateBandwidthSchedule({
        enabled: true,
        defaultLimitKbps: 0,
        rules: [
          { id: 'r1', days: [1, 2], startMin: 540, endMin: 1020, action: 'limit', limitKbps: 250 },
        ],
      })
    ).toBeNull();

    expect(
      validateBandwidthSchedule({
        enabled: true,
        defaultLimitKbps: 0,
        rules: [
          { id: 'r1', days: [], startMin: 540, endMin: 1020, action: 'unlimited' },
        ],
      })
    ).toMatch(/at least one day/i);

    expect(
      validateBandwidthSchedule({
        enabled: true,
        defaultLimitKbps: 0,
        rules: [
          { id: 'r1', days: [0], startMin: 0, endMin: 60, action: 'limit', limitKbps: 0 },
        ],
      })
    ).toMatch(/greater than 0/i);

    expect(
      validateBandwidthSchedule({
        enabled: true,
        defaultLimitKbps: 0,
        rules: [
          { id: 'dup', days: [0], startMin: 0, endMin: 60, action: 'unlimited' },
          { id: 'dup', days: [1], startMin: 0, endMin: 60, action: 'pause_queue' },
        ],
      })
    ).toMatch(/duplicate/i);
  });

  it('normalizes malformed stored objects safely', () => {
    expect(normalizeBandwidthSchedule(null)).toEqual(DEFAULT_BANDWIDTH_SCHEDULE);
    expect(normalizeBandwidthSchedule({ enabled: true, defaultLimitKbps: -5, rules: 'bad' })).toEqual({
      enabled: true,
      defaultLimitKbps: 0,
      rules: [],
    });

    const normalized = normalizeBandwidthSchedule({
      enabled: true,
      defaultLimitKbps: 120.4,
      rules: [
        {
          id: 'night',
          days: [4, 2, 2, 9],
          startMin: 1380,
          endMin: 360,
          action: 'limit',
          limitKbps: 500,
          label: '  Night  ',
        },
      ],
    });
    expect(normalized).toEqual({
      enabled: true,
      defaultLimitKbps: 120,
      rules: [
        {
          id: 'night',
          days: [2, 4],
          startMin: 1380,
          endMin: 360,
          action: 'limit',
          limitKbps: 500,
          label: 'Night',
        },
      ],
    });
  });

  it('drops only invalid or duplicate rules while preserving valid rules and enabled state', () => {
    const normalized = normalizeBandwidthSchedule({
      enabled: true,
      defaultLimitKbps: 100,
      rules: [
        null,
        { id: '', days: [1], startMin: 0, endMin: 60, action: 'unlimited' },
        { id: 'empty-days', days: [], startMin: 0, endMin: 60, action: 'unlimited' },
        { id: 'bad-limit', days: [1], startMin: 0, endMin: 60, action: 'limit', limitKbps: 0 },
        { id: 'tiny-limit', days: [1], startMin: 0, endMin: 60, action: 'limit', limitKbps: 0.4 },
        { id: 'good-1', days: [1, 3], startMin: 540, endMin: 1020, action: 'limit', limitKbps: 250, label: 'Work' },
        { id: 'good-1', days: [2], startMin: 0, endMin: 60, action: 'pause_queue', label: 'Duplicate' },
        { id: 'good-2', days: [0, 6], startMin: 0, endMin: 1439, action: 'unlimited', label: 'Weekend' },
      ],
    });

    expect(normalized).toEqual({
      enabled: true,
      defaultLimitKbps: 100,
      rules: [
        { id: 'good-1', days: [1, 3], startMin: 540, endMin: 1020, action: 'limit', limitKbps: 250, label: 'Work' },
        { id: 'good-2', days: [0, 6], startMin: 0, endMin: 1439, action: 'unlimited', label: 'Weekend' },
      ],
    });
    expect(validateBandwidthSchedule(normalized)).toBeNull();
  });
});
