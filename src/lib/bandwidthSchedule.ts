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
  const rules: BandwidthScheduleRule[] = Array.isArray(obj.rules)
    ? obj.rules
        .filter((r): r is BandwidthScheduleRule => Boolean(r && typeof r === 'object'))
        .map((r) => {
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
          const limitKbps =
            action === 'limit' &&
            typeof r.limitKbps === 'number' &&
            Number.isFinite(r.limitKbps) &&
            r.limitKbps > 0
              ? Math.round(r.limitKbps)
              : undefined;
          const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim() : undefined;
          return {
            id: typeof r.id === 'string' ? r.id.trim() : '',
            days,
            startMin,
            endMin,
            action,
            ...(limitKbps !== undefined ? { limitKbps } : {}),
            ...(label !== undefined ? { label } : {}),
          };
        })
    : [];

  const candidate: BandwidthScheduleConfig = { enabled, defaultLimitKbps, rules };
  return validateBandwidthSchedule(candidate) === null
    ? candidate
    : { enabled: false, defaultLimitKbps, rules: [] };
}
