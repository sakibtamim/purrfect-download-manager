import { getFileCategory, type FileCategory } from './utils';

export type FolderRuleMatchType = 'extension' | 'domain';

export interface FolderRule {
  id: string;
  matchType: FolderRuleMatchType;
  pattern: string;
  targetDir: string;
  enabled: boolean;
}

export type CategoryFolders = Partial<Record<FileCategory, string>>;

export type RoutableCategory = Exclude<FileCategory, 'all'>;

export const ROUTABLE_CATEGORIES: readonly RoutableCategory[] = [
  'software',
  'media',
  'documents',
  'archives',
  'other',
] as const;

export const CATEGORY_LABELS: Record<RoutableCategory, string> = {
  software: 'Software',
  media: 'Media',
  documents: 'Documents',
  archives: 'Archives',
  other: 'Other (fallback)',
};

export interface ResolveTargetDownloadDirInput {
  url?: string;
  filename?: string;
  explicitDir?: string;
  autoRouteByCategory?: boolean;
  categoryFolders?: CategoryFolders;
  folderRules?: FolderRule[];
  defaultDownloadDir?: string;
}

function extractHostname(rawUrl?: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
}

function stripUrlQueryAndHash(raw: string): string {
  const withoutHash = raw.split('#')[0] ?? raw;
  const withoutQuery = withoutHash.split('?')[0] ?? withoutHash;
  return withoutQuery;
}

function matchesDomainPattern(hostname: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '');
  if (!pattern) return false;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    if (!suffix) return false;
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  return hostname === pattern;
}

function matchesExtensionPattern(fileSource: string, rawPattern: string): boolean {
  const normalized = rawPattern.trim().toLowerCase().replace(/^\.+/, '');
  if (!normalized) return false;
  const cleaned = stripUrlQueryAndHash(fileSource.trim());
  const base = (cleaned.split(/[/\\]/).pop() || '').toLowerCase();
  const suffix = `.${normalized}`;
  return base.length > suffix.length && base.endsWith(suffix);
}

/**
 * Validates a folder rule pattern for either `domain` or `extension` matching.
 * Returns a human-readable error message, or `null` when valid.
 */
export function validateFolderRulePattern(
  matchType: FolderRuleMatchType,
  pattern: string
): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return 'Pattern is required.';
  }

  if (matchType === 'extension') {
    const clean = trimmed.replace(/^\.+/, '');
    if (!clean) {
      return 'Extension cannot be just dots.';
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(clean)) {
      return 'Invalid extension pattern (use alphanumeric characters, e.g. mp4 or tar.gz).';
    }
    return null;
  }

  // domain
  if (/[\s\x00-\x1f\x7f/\\?#@]/.test(trimmed) || trimmed.includes('://')) {
    return 'Domain pattern must be a bare hostname or *.domain wildcard without scheme or path.';
  }
  const body = trimmed.startsWith('*.') ? trimmed.slice(2) : trimmed;
  if (!body || body.includes('*')) {
    return 'Only a leading *. wildcard is supported (e.g. *.example.com).';
  }
  if (body.startsWith('.') || body.endsWith('.')) {
    return 'Domain pattern must not start or end with a dot.';
  }
  const labels = body.split('.');
  if (labels.some((l) => !l || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(l))) {
    return 'Invalid domain hostname pattern.';
  }
  return null;
}

/**
 * Resolves the target download directory according to precedence:
 * explicitDir > enabled domain rule > enabled extension rule >
 * categoryFolders[category] (when autoRouteByCategory is true) > defaultDownloadDir.
 */
export function resolveTargetDownloadDir(input: ResolveTargetDownloadDirInput): string {
  const explicit = input.explicitDir?.trim();
  if (explicit) {
    return explicit;
  }

  const rules = Array.isArray(input.folderRules) ? input.folderRules : [];
  const hostname = extractHostname(input.url);

  if (hostname) {
    for (const rule of rules) {
      if (!rule.enabled || rule.matchType !== 'domain') continue;
      const target = rule.targetDir?.trim();
      if (!target) continue;
      if (matchesDomainPattern(hostname, rule.pattern)) {
        return target;
      }
    }
  }

  const fileSource = input.filename?.trim() || (input.url ? stripUrlQueryAndHash(input.url.trim()) : '');

  if (fileSource) {
    for (const rule of rules) {
      if (!rule.enabled || rule.matchType !== 'extension') continue;
      const target = rule.targetDir?.trim();
      if (!target) continue;
      if (matchesExtensionPattern(fileSource, rule.pattern)) {
        return target;
      }
    }
  }

  if (input.autoRouteByCategory && input.categoryFolders) {
    const category = getFileCategory(fileSource);
    const categoryDir = input.categoryFolders[category]?.trim();
    if (categoryDir) {
      return categoryDir;
    }
  }

  return input.defaultDownloadDir?.trim() || '';
}

export function normalizeCategoryFolders(raw: unknown): CategoryFolders {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const result: CategoryFolders = {};
  for (const cat of ROUTABLE_CATEGORIES) {
    const val = (raw as Record<string, unknown>)[cat];
    if (typeof val === 'string' && val.trim()) {
      result[cat] = val.trim();
    }
  }
  return result;
}

export function normalizeFolderRules(raw: unknown): FolderRule[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const rules: FolderRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== 'string' ||
      !rec.id.trim() ||
      (rec.matchType !== 'extension' && rec.matchType !== 'domain') ||
      typeof rec.pattern !== 'string' ||
      typeof rec.targetDir !== 'string'
    ) {
      continue;
    }
    rules.push({
      id: rec.id.trim(),
      matchType: rec.matchType,
      pattern: rec.pattern.trim(),
      targetDir: rec.targetDir.trim(),
      enabled: rec.enabled !== false,
    });
  }
  return rules;
}
