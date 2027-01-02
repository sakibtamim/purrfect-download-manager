import { describe, it, expect } from 'vitest';
import { normalizeLanguageBase, toIso639_2, getLanguageLabel } from './audioLanguages';

describe('audioLanguages', () => {
  describe('normalizeLanguageBase', () => {
    it('extracts primary subtag from BCP-47 and locale strings', () => {
      expect(normalizeLanguageBase('en-US')).toBe('en');
      expect(normalizeLanguageBase('en_GB')).toBe('en');
      expect(normalizeLanguageBase('hi-IN')).toBe('hi');
      expect(normalizeLanguageBase('pt-BR')).toBe('pt');
      expect(normalizeLanguageBase('zh-Hans')).toBe('zh');
    });

    it('collapses 3-letter ISO-639-2/T and ISO-639-2/B codes to canonical base keys', () => {
      expect(normalizeLanguageBase('hin')).toBe('hi');
      expect(normalizeLanguageBase('eng')).toBe('en');
      expect(normalizeLanguageBase('kor')).toBe('ko');
      expect(normalizeLanguageBase('ben')).toBe('bn');
      expect(normalizeLanguageBase('jpn')).toBe('ja');
      expect(normalizeLanguageBase('fre')).toBe('fr');
      expect(normalizeLanguageBase('fra')).toBe('fr');
      expect(normalizeLanguageBase('ger')).toBe('de');
      expect(normalizeLanguageBase('deu')).toBe('de');
      expect(normalizeLanguageBase('chi')).toBe('zh');
      expect(normalizeLanguageBase('zho')).toBe('zh');
    });

    it('returns und for empty, missing, or unknown values', () => {
      expect(normalizeLanguageBase(undefined)).toBe('und');
      expect(normalizeLanguageBase('')).toBe('und');
      expect(normalizeLanguageBase('   ')).toBe('und');
      expect(normalizeLanguageBase('und')).toBe('und');
      expect(normalizeLanguageBase('unknown')).toBe('und');
      expect(normalizeLanguageBase('12345')).toBe('und');
    });
  });

  describe('toIso639_2', () => {
    it('maps South Asian, East/SE Asian, and global languages to ISO-639-2/T codes', () => {
      expect(toIso639_2('hi')).toBe('hin');
      expect(toIso639_2('hi-IN')).toBe('hin');
      expect(toIso639_2('bn')).toBe('ben');
      expect(toIso639_2('ta')).toBe('tam');
      expect(toIso639_2('te')).toBe('tel');
      expect(toIso639_2('ml')).toBe('mal');
      expect(toIso639_2('ko')).toBe('kor');
      expect(toIso639_2('ja')).toBe('jpn');
      expect(toIso639_2('zh-CN')).toBe('zho');
      expect(toIso639_2('fil')).toBe('fil');
      expect(toIso639_2('tl')).toBe('fil');
      expect(toIso639_2('en')).toBe('eng');
      expect(toIso639_2('es')).toBe('spa');
      expect(toIso639_2('fr')).toBe('fra');
      expect(toIso639_2('de')).toBe('deu');
      expect(toIso639_2('nb')).toBe('nor');
      expect(toIso639_2('iw')).toBe('heb');
    });

    it('converts ISO-639-2/B aliases to ISO-639-2/T codes', () => {
      expect(toIso639_2('fre')).toBe('fra');
      expect(toIso639_2('ger')).toBe('deu');
      expect(toIso639_2('chi')).toBe('zho');
      expect(toIso639_2('bur')).toBe('mya');
      expect(toIso639_2('cze')).toBe('ces');
      expect(toIso639_2('dut')).toBe('nld');
      expect(toIso639_2('gre')).toBe('ell');
      expect(toIso639_2('per')).toBe('fas');
      expect(toIso639_2('rum')).toBe('ron');
      expect(toIso639_2('slo')).toBe('slk');
    });

    it('passes through valid 3-letter codes and returns und for 2-letter unknowns or invalid inputs', () => {
      expect(toIso639_2('yue')).toBe('yue');
      expect(toIso639_2(undefined)).toBe('und');
      expect(toIso639_2('und')).toBe('und');
      expect(toIso639_2('zz')).toBe('und');
    });
  });

  describe('getLanguageLabel', () => {
    it('resolves human-readable names from language codes', () => {
      expect(getLanguageLabel('hi')).toBe('Hindi');
      expect(getLanguageLabel('hi-IN')).toBe('Hindi');
      expect(getLanguageLabel('hin')).toBe('Hindi');
      expect(getLanguageLabel('en-US')).toBe('English');
      expect(getLanguageLabel('bn')).toBe('Bengali');
      expect(getLanguageLabel('ko')).toBe('Korean');
      expect(getLanguageLabel('ja')).toBe('Japanese');
      expect(getLanguageLabel('fil')).toBe('Filipino');
    });

    it('uses cleaned fallbackNote when language is und and falls back to Default Audio or custom fallback', () => {
      expect(getLanguageLabel('und', 'medium, dubbed, 128 kbps')).toBe('Default Audio');
      expect(getLanguageLabel(undefined, 'Director Commentary (128k opus)')).toBe('Director Commentary');
      expect(getLanguageLabel(undefined, undefined)).toBe('Default Audio');
      expect(getLanguageLabel('und', undefined, 'Unknown Language')).toBe('Unknown Language');
      expect(getLanguageLabel(undefined, undefined, 'Unknown Language')).toBe('Unknown Language');
      expect(getLanguageLabel('en', undefined, 'Unknown Language')).toBe('English');
    });

    it('does not collide with Object.prototype properties such as constructor, __proto__, toString, or valueOf', () => {
      const protoInputs = ['constructor', 'constructor-US', '__proto__', 'toString', 'valueOf'];
      for (const input of protoInputs) {
        expect(normalizeLanguageBase(input)).toBe('und');
        expect(toIso639_2(input)).toBe('und');
        const label = getLanguageLabel(input);
        expect(typeof label).toBe('string');
        expect(label).toBe('Default Audio');
      }
    });
  });
});
