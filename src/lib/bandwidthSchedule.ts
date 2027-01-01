export type BandwidthScheduleAction = 'limit' | 'unlimited' | 'pause_queue';

export interface BandwidthScheduleRule {
  id: string;
  days: number[];
  startMin: number;
  endMin: number;
  action: BandwidthScheduleAction;
  limitKbps?: number;
  label?: string;
}

export interface BandwidthScheduleConfig {
  enabled: boolean;
  defaultLimitKbps: number;
  rules: BandwidthScheduleRule[];
}

export interface SchedulerStatus {
  active: boolean;
  ruleId: string | null;
  label: string | null;
  action: BandwidthScheduleAction;
  limitKbps: number;
  manualOverride: boolean;
  windowKey: string;
}

export const DAY_LABELS: readonly string[] = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
export const DAY_NAMES: readonly string[] = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const DEFAULT_BANDWIDTH_SCHEDULE: BandwidthScheduleConfig = {
  enabled: false,
  defaultLimitKbps: 0,
  rules: [],
};

export function minutesToTimeString(minutes: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.floor(Number.isFinite(minutes) ? minutes : 0)));
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function timeStringToMinutes(time: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

export function validateBandwidthSchedule(config: BandwidthScheduleConfig): string | null {
  if (!Number.isFinite(config.defaultLimitKbps) || config.defaultLimitKbps < 0) {
    return 'Default speed limit must be 0 or greater.';
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < config.rules.length; i += 1) {
    const rule = config.rules[i];
    const rowLabel = rule.label?.trim() || `Rule ${i + 1}`;
    if (!rule.id || !rule.id.trim()) {
      return `${rowLabel} is missing an identifier.`;
    }
    if (seenIds.has(rule.id)) {
      return `Duplicate rule ID detected for ${rowLabel}.`;
    }
    seenIds.add(rule.id);
    if (!Array.isArray(rule.days) || rule.days.length === 0) {
      return `${rowLabel}: select at least one day.`;
    }
    if (rule.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      return `${rowLabel}: contains an invalid day.`;
    }
    if (
      !Number.isInteger(rule.startMin) ||
      rule.startMin < 0 ||
      rule.startMin > 1439 ||
      !Number.isInteger(rule.endMin) ||
      rule.endMin < 0 ||
      rule.endMin > 1439
    ) {
      return `${rowLabel}: start and end times must be between 00:00 and 23:59.`;
    }
    if (rule.action === 'limit') {
      if (typeof rule.limitKbps !== 'number' || !Number.isFinite(rule.limitKbps) || rule.limitKbps <= 0) {
        return `${rowLabel}: enter a limit greater than 0 KB/s.`;
      }
    }
  }
  return null;
}

export function normalizeBandwidthSchedule(raw: unknown): BandwidthScheduleConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_BANDWIDTH_SCHEDULE, rules: [] };
  }
  const obj = raw as Partial<BandwidthScheduleConfig>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : false;
  const rawDefault = obj.defaultLimitKbps;
  const defaultLimitKbps =
    typeof rawDefault === 'number' && Number.isFinite(rawDefault) && rawDefault >= 0
      ? Math.round(rawDefault)
      : 0;
  const seenIds = new Set<string>();
  const rules: BandwidthScheduleRule[] = [];
  if (Array.isArray(obj.rules)) {
    for (const r of obj.rules) {
      if (!r || typeof r !== 'object') continue;
      const action: BandwidthScheduleAction =
        r.action === 'limit' || r.action === 'unlimited' || r.action === 'pause_queue'
          ? r.action
          : 'limit';
      const days = Array.isArray(r.days)
        ? Array.from(
            new Set(r.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))
          ).sort((a, b) => a - b)
        : [];
      const startMin =
        typeof r.startMin === 'number' && Number.isFinite(r.startMin)
          ? Math.max(0, Math.min(1439, Math.round(r.startMin)))
          : 0;
      const endMin =
        typeof r.endMin === 'number' && Number.isFinite(r.endMin)
          ? Math.max(0, Math.min(1439, Math.round(r.endMin)))
          : 0;
      const roundedLimit =
        action === 'limit' &&
        typeof r.limitKbps === 'number' &&
        Number.isFinite(r.limitKbps)
          ? Math.round(r.limitKbps)
          : undefined;
      const limitKbps = roundedLimit !== undefined && roundedLimit > 0 ? roundedLimit : undefined;
      const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim() : undefined;
      const id = typeof r.id === 'string' ? r.id.trim() : '';
      if (!id || seenIds.has(id) || days.length === 0) continue;
      if (action === 'limit' && limitKbps === undefined) continue;
      seenIds.add(id);
      rules.push({
        id,
        days,
        startMin,
        endMin,
        action,
        ...(limitKbps !== undefined ? { limitKbps } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    }
  }

  return { enabled, defaultLimitKbps, rules };
}
