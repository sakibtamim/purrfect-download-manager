const ISO_639_1_TO_2T: Record<string, string> = {
  // South Asian & East/SE Asian
  hi: 'hin',
  bn: 'ben',
  ta: 'tam',
  te: 'tel',
  ml: 'mal',
  mr: 'mar',
  gu: 'guj',
  pa: 'pan',
  ur: 'urd',
  kn: 'kan',
  or: 'ori',
  as: 'asm',
  ne: 'nep',
  si: 'sin',
  ko: 'kor',
  ja: 'jpn',
  zh: 'zho',
  th: 'tha',
  vi: 'vie',
  id: 'ind',
  ms: 'msa',
  fil: 'fil',
  tl: 'fil',
  my: 'mya',
  km: 'khm',
  lo: 'lao',

  // Global languages
  en: 'eng',
  es: 'spa',
  fr: 'fra',
  de: 'deu',
  pt: 'por',
  ru: 'rus',
  ar: 'ara',
  it: 'ita',
  tr: 'tur',
  nl: 'nld',
  pl: 'pol',
  uk: 'ukr',
  sv: 'swe',
  no: 'nor',
  nb: 'nor',
  nn: 'nor',
  da: 'dan',
  fi: 'fin',
  el: 'ell',
  he: 'heb',
  iw: 'heb',
  fa: 'fas',
  cs: 'ces',
  hu: 'hun',
  ro: 'ron',
  bg: 'bul',
  hr: 'hrv',
  sr: 'srp',
  sk: 'slk',
  sl: 'slv',
  ca: 'cat',
  sw: 'swa',
  am: 'amh',
};

const ISO_639_2B_TO_2T: Record<string, string> = {
  fre: 'fra',
  ger: 'deu',
  chi: 'zho',
  bur: 'mya',
  cze: 'ces',
  dut: 'nld',
  gre: 'ell',
  per: 'fas',
  rum: 'ron',
  slo: 'slk',
  may: 'msa',
};

const CANONICAL_BASE_OVERRIDES: Record<string, string> = {
  nb: 'no',
  nn: 'no',
  iw: 'he',
  tl: 'fil',
};

const ISO_639_2T_TO_BASE: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [iso1, iso2t] of Object.entries(ISO_639_1_TO_2T)) {
    if (Object.hasOwn(CANONICAL_BASE_OVERRIDES, iso1)) continue;
    if (!Object.hasOwn(map, iso2t)) {
      map[iso2t] = iso1;
    }
  }
  return map;
})();

const LANGUAGE_LABELS: Record<string, string> = {
  hi: 'Hindi',
  bn: 'Bengali',
  ta: 'Tamil',
  te: 'Telugu',
  ml: 'Malayalam',
  mr: 'Marathi',
  gu: 'Gujarati',
  pa: 'Punjabi',
  ur: 'Urdu',
  kn: 'Kannada',
  or: 'Odia',
  as: 'Assamese',
  ne: 'Nepali',
  si: 'Sinhala',
  ko: 'Korean',
  ja: 'Japanese',
  zh: 'Chinese',
  th: 'Thai',
  vi: 'Vietnamese',
  id: 'Indonesian',
  ms: 'Malay',
  fil: 'Filipino',
  my: 'Burmese',
  km: 'Khmer',
  lo: 'Lao',

  en: 'English',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  pt: 'Portuguese',
  ru: 'Russian',
  ar: 'Arabic',
  it: 'Italian',
  tr: 'Turkish',
  nl: 'Dutch',
  pl: 'Polish',
  uk: 'Ukrainian',
  sv: 'Swedish',
  no: 'Norwegian',
  da: 'Danish',
  fi: 'Finnish',
  el: 'Greek',
  he: 'Hebrew',
  fa: 'Persian',
  cs: 'Czech',
  hu: 'Hungarian',
  ro: 'Romanian',
  bg: 'Bulgarian',
  hr: 'Croatian',
  sr: 'Serbian',
  sk: 'Slovak',
  sl: 'Slovenian',
  ca: 'Catalan',
  sw: 'Swahili',
  am: 'Amharic',
};

const NOISE_NOTE_TOKENS = new Set([
  'low',
  'medium',
  'high',
  'opus',
  'aac',
  'm4a',
  'webm',
  'mp4a',
  'vorbis',
  'flac',
  'default',
  'original',
  'dubbed',
  'auto-dubbed',
  'audio',
  'only',
]);

/**
 * Normalizes a BCP-47, locale, or ISO-639 code into a canonical lowercase base key
 * (e.g., 'en-US' -> 'en', 'hi-IN' -> 'hi', 'hin' -> 'hi', 'fre' -> 'fr').
 * Returns 'und' when the input is missing or unrecognized.
 */
export function normalizeLanguageBase(rawLang?: string): string {
  if (!rawLang || typeof rawLang !== 'string') {
    return 'und';
  }

  const cleaned = rawLang.trim().toLowerCase();
  if (!cleaned || cleaned === 'und' || cleaned === 'unknown' || cleaned === 'none') {
    return 'und';
  }

  const subtag = cleaned.split(/[-_]/)[0]?.trim() || '';
  if (!subtag || subtag === 'und' || subtag === 'unknown' || subtag === 'none') {
    return 'und';
  }

  if (Object.hasOwn(CANONICAL_BASE_OVERRIDES, subtag)) {
    return CANONICAL_BASE_OVERRIDES[subtag];
  }

  if (Object.hasOwn(ISO_639_1_TO_2T, subtag)) {
    return subtag;
  }

  const mapped2t = Object.hasOwn(ISO_639_2B_TO_2T, subtag) ? ISO_639_2B_TO_2T[subtag] : subtag;
  if (Object.hasOwn(ISO_639_2T_TO_BASE, mapped2t)) {
    return ISO_639_2T_TO_BASE[mapped2t];
  }

  if (/^[a-z]{2,3}$/.test(subtag)) {
    return subtag;
  }

  return 'und';
}

/**
 * Converts a language tag into the 3-letter ISO-639-2/T code expected by FFmpeg / MP4 mdhd atoms.
 * Returns 'und' when the input cannot be resolved to a 3-letter code.
 */
export function toIso639_2(rawLang?: string): string {
  const base = normalizeLanguageBase(rawLang);
  if (base === 'und') {
    return 'und';
  }

  if (Object.hasOwn(ISO_639_1_TO_2T, base)) {
    return ISO_639_1_TO_2T[base];
  }

  if (Object.hasOwn(ISO_639_2B_TO_2T, base)) {
    return ISO_639_2B_TO_2T[base];
  }

  if (/^[a-z]{3}$/.test(base)) {
    return base;
  }

  return 'und';
}

function cleanFallbackNote(fallbackNote?: string): string {
  if (!fallbackNote || typeof fallbackNote !== 'string') {
    return '';
  }

  const withoutBitrate = fallbackNote.replace(/\b\d+(?:\.\d+)?\s*(?:k|kbps|mbps)\b/gi, ' ');
  const tokens = withoutBitrate
    .split(/[\s,|()[\]/]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && !NOISE_NOTE_TOKENS.has(token.toLowerCase()));

  return tokens.join(' ').trim();
}

/**
 * Resolves a human-readable track label for UI display and MP4 track titles.
 */
export function getLanguageLabel(rawLang?: string, fallbackNote?: string, defaultFallback = 'Default Audio'): string {
  const base = normalizeLanguageBase(rawLang);
  if (base !== 'und') {
    if (Object.hasOwn(LANGUAGE_LABELS, base)) {
      return LANGUAGE_LABELS[base];
    }

    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      try {
        const displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
        const resolved = displayNames.of(base);
        if (resolved && resolved.toLowerCase() !== base && resolved.toLowerCase() !== 'unknown language') {
          return resolved;
        }
      } catch {
        // Ignore unsupported Intl.DisplayNames codes and fall through
      }
    }
  }

  const cleanedNote = cleanFallbackNote(fallbackNote);
  if (cleanedNote) {
    return cleanedNote;
  }

  return defaultFallback;
}
