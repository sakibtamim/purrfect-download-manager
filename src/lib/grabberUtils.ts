import { isSafeHttpUrl } from './utils';

export type GrabbedLink = {
  url: string;
  type: 'image' | 'video' | 'link';
  text: string;
  selected: boolean;
};

export interface ExtractGrabbedLinksResult {
  links: GrabbedLink[];
  skippedUnsafe: number;
}

/**
 * Extracts and sanitizes HTTP(S) image, video, and anchor links from a parsed HTML Document.
 * Preserves existing `image`/`video` classifications instead of overwriting them with `link`,
 * and rejects unsafe schemes (`javascript:`, `data:`, `file:`, etc.).
 */
export function extractGrabbedLinks(doc: Document, baseUrl: string): ExtractGrabbedLinksResult {
  const linksMap = new Map<string, GrabbedLink>();
  let skippedUnsafe = 0;

  const resolveSafeUrl = (raw: string): string | null => {
    try {
      const parsed = new URL(raw.trim(), baseUrl);
      if (!isSafeHttpUrl(parsed.href)) {
        skippedUnsafe++;
        return null;
      }
      return parsed.href;
    } catch (err) {
      console.debug('[grabber] Skipped unparseable URL:', err);
      return null;
    }
  };

  doc.querySelectorAll('img').forEach((img) => {
    const rawSrc = img.getAttribute('src');
    if (!rawSrc) return;
    const url = resolveSafeUrl(rawSrc);
    if (url) {
      linksMap.set(url, {
        url,
        type: 'image',
        text: img.getAttribute('alt') || (img as HTMLImageElement).alt || 'Image',
        selected: true,
      });
    }
  });

  doc.querySelectorAll('video, source').forEach((vid) => {
    const rawSrc = vid.getAttribute('src');
    if (!rawSrc) return;
    const url = resolveSafeUrl(rawSrc);
    if (url) {
      linksMap.set(url, {
        url,
        type: 'video',
        text: 'Video Source',
        selected: true,
      });
    }
  });

  doc.querySelectorAll('a').forEach((a) => {
    const rawHref = a.getAttribute('href');
    if (!rawHref) return;
    const trimmedHref = rawHref.trim();
    if (!trimmedHref || trimmedHref.startsWith('#')) return;
    const url = resolveSafeUrl(trimmedHref);
    if (url && !linksMap.has(url)) {
      linksMap.set(url, {
        url,
        type: 'link',
        text: a.textContent?.trim() || 'Link',
        selected: false,
      });
    }
  });

  return {
    links: Array.from(linksMap.values()),
    skippedUnsafe,
  };
}
