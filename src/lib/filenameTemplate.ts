import { decodeFilename, getFileCategory } from '@/lib/utils';

export const FILENAME_TEMPLATE_TOKENS = [
  'name',
  'ext',
  'domain',
  'category',
  'date',
  'resolution',
] as const;

export type FilenameTemplateToken = (typeof FILENAME_TEMPLATE_TOKENS)[number];

const ALLOWED_TOKEN_SET: ReadonlySet<string> = new Set(FILENAME_TEMPLATE_TOKENS);
const COMPOUND_EXTENSIONS = ['.tar.gz', '.tar.bz2', '.tar.xz'] as const;
const TOKEN_PATTERN = /\{([a-zA-Z0-9_]*)\}/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const CONTROL_CHARS_TEST_RE = /[\x00-\x1f\x7f]/;

export interface FilenameTemplateContext {
  filename: string;
  url?: string;
  sourceUrl?: string;
  resolution?: string;
  date?: Date | string;
}

export interface FilenameTemplateValidation {
  valid: boolean;
  warnings: string[];
}

export function splitNameAndExt(filename: string): { name: string; ext: string } {
  const safeBase = decodeFilename(filename);
  const lower = safeBase.toLowerCase();

  for (const compound of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(compound) && safeBase.length > compound.length) {
      return {
        name: safeBase.slice(0, safeBase.length - compound.length),
        ext: compound.slice(1),
      };
    }
  }

  const lastDot = safeBase.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === safeBase.length - 1) {
    return { name: safeBase, ext: '' };
  }

  return {
    name: safeBase.slice(0, lastDot),
    ext: safeBase.slice(lastDot + 1),
  };
}

function sanitizeTokenValue(raw: string): string {
  if (!raw) return '';
  let value = raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[/\\]/g, '')
    .replace(/\.\.+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading dashes so generated filenames cannot be interpreted as CLI flags
  value = value.replace(/^-+/, '').trim();
  return value;
}

function extractDomain(url?: string, sourceUrl?: string): string {
  const candidate = (sourceUrl || url || '').trim();
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function formatDateToken(date?: Date | string): string {
  if (typeof date === 'string') {
    const trimmed = date.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return formatDateObject(parsed);
    }
  }
  if (date instanceof Date && !Number.isNaN(date.getTime())) {
    return formatDateObject(date);
  }
  return formatDateObject(new Date());
}

function formatDateObject(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function sanitizeFinalFilename(raw: string, fallback: string): string {
  let cleaned = raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[/\\]/g, '')
    .replace(/\.\.+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading dashes/dots and trailing dots/spaces
  cleaned = cleaned.replace(/^[-.\s]+/, '').replace(/[.\s]+$/, '').trim();

  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === 'Unknown') {
    return fallback;
  }

  const decoded = decodeFilename(cleaned);
  if (!decoded || decoded === '.' || decoded === '..' || decoded === 'Unknown') {
    return fallback;
  }

  const finalCleaned = decoded
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[/\\]/g, '')
    .replace(/\.\.+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[-.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .trim();

  if (!finalCleaned || finalCleaned === '.' || finalCleaned === '..' || finalCleaned === 'Unknown') {
    return fallback;
  }

  return finalCleaned;
}

/**
 * Applies an allowlisted filename template to a download context.
 * Returns the sanitized original filename untouched when the template is blank.
 */
export function applyFilenameTemplate(template: string, ctx: FilenameTemplateContext): string {
  const original = decodeFilename(ctx.filename);
  if (!template || !template.trim()) {
    return original;
  }

  const { name, ext } = splitNameAndExt(original);
  const templateHasExt = /\{ext\}/i.test(template);

  const tokenValues: Record<FilenameTemplateToken, string> = {
    name: sanitizeTokenValue(name),
    ext: sanitizeTokenValue(ext.toLowerCase()),
    domain: sanitizeTokenValue(extractDomain(ctx.url, ctx.sourceUrl)),
    category: sanitizeTokenValue(getFileCategory(original)),
    date: sanitizeTokenValue(formatDateToken(ctx.date)),
    resolution: sanitizeTokenValue(ctx.resolution || ''),
  };

  let rendered = '';
  let lastIndex = 0;
  for (const match of template.matchAll(TOKEN_PATTERN)) {
    const matchIndex = match.index ?? 0;
    const literalSegment = template.slice(lastIndex, matchIndex).replace(/[{}]/g, '');
    rendered += literalSegment;
    const key = (match[1] || '').toLowerCase();
    if (ALLOWED_TOKEN_SET.has(key)) {
      rendered += tokenValues[key as FilenameTemplateToken];
    }
    lastIndex = matchIndex + match[0].length;
  }
  rendered += template.slice(lastIndex).replace(/[{}]/g, '');

  // Collapse whitespace and trim stray trailing dots
  rendered = rendered.replace(/\s+/g, ' ').trim();

  if (ext && !templateHasExt) {
    const stem = rendered.replace(/[.\s]+$/, '');
    if (!stem) {
      return original;
    }
    rendered = `${stem}.${ext.toLowerCase()}`;
  } else {
    rendered = rendered.replace(/[.\s]+$/, '');
  }

  return sanitizeFinalFilename(rendered, original);
}

/**
 * Validates a filename template and returns warnings for disallowed characters
 * or unknown tokens.
 */
export function validateFilenameTemplate(template: string): FilenameTemplateValidation {
  if (!template || !template.trim()) {
    return { valid: true, warnings: [] };
  }

  const warnings: string[] = [];

  if (/[\\/]/.test(template)) {
    warnings.push('Path separators (/ or \\) are not allowed and will be stripped.');
  }
  if (template.includes('..')) {
    warnings.push('Directory traversal (..) is not allowed and will be stripped.');
  }
  if (CONTROL_CHARS_TEST_RE.test(template)) {
    warnings.push('Control characters are not allowed and will be stripped.');
  }

  const unknownTokens = new Set<string>();
  const matches = template.matchAll(TOKEN_PATTERN);
  for (const match of matches) {
    const token = (match[1] || '').toLowerCase();
    if (!ALLOWED_TOKEN_SET.has(token)) {
      unknownTokens.add(`{${match[1]}}`);
    }
  }

  if (unknownTokens.size > 0) {
    warnings.push(`Unknown token(s) will be removed: ${Array.from(unknownTokens).join(', ')}.`);
  }

  return {
    valid: warnings.length === 0,
    warnings,
  };
}
