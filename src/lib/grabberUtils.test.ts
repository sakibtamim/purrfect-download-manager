import { describe, it, expect } from 'vitest';
import { extractGrabbedLinks } from './grabberUtils';

interface FakeEl {
  getAttribute: (name: string) => string | null;
  alt?: string;
  textContent?: string | null;
}

function makeFakeDocument(elements: { img?: FakeEl[]; video?: FakeEl[]; a?: FakeEl[] }): Document {
  return {
    querySelectorAll: (selector: string) => {
      if (selector === 'img') return elements.img ?? [];
      if (selector === 'video, source') return elements.video ?? [];
      if (selector === 'a') return elements.a ?? [];
      return [];
    },
  } as unknown as Document;
}

describe('extractGrabbedLinks', () => {
  it('filters out unsafe URL schemes and preserves image/video classifications over anchor links', () => {
    const doc = makeFakeDocument({
      img: [
        { getAttribute: (n) => (n === 'src' ? '/assets/photo.png' : n === 'alt' ? 'Photo' : null) },
        { getAttribute: (n) => (n === 'src' ? 'javascript:alert(1)' : null) },
        { getAttribute: (n) => (n === 'src' ? 'data:image/svg+xml,<svg/>' : null) },
      ],
      video: [
        { getAttribute: (n) => (n === 'src' ? 'https://cdn.example.com/clip.mp4' : null) },
        { getAttribute: (n) => (n === 'src' ? 'file:///etc/passwd' : null) },
      ],
      a: [
        { getAttribute: (n) => (n === 'href' ? '/assets/photo.png' : null), textContent: 'Download Photo' },
        { getAttribute: (n) => (n === 'href' ? 'https://example.com/docs#section-2' : null), textContent: 'Docs Section' },
        { getAttribute: (n) => (n === 'href' ? '#local-anchor' : null), textContent: 'Skip Anchor' },
        { getAttribute: (n) => (n === 'href' ? 'mailto:test@example.com' : null), textContent: 'Email' },
        { getAttribute: (n) => (n === 'href' ? 'javascript:void(0)' : null), textContent: 'JS' },
      ],
    });

    const { links, skippedUnsafe } = extractGrabbedLinks(doc, 'https://example.com/page/');

    expect(skippedUnsafe).toBe(5);
    expect(links).toEqual([
      {
        url: 'https://example.com/assets/photo.png',
        type: 'image',
        text: 'Photo',
        selected: true,
      },
      {
        url: 'https://cdn.example.com/clip.mp4',
        type: 'video',
        text: 'Video Source',
        selected: true,
      },
      {
        url: 'https://example.com/docs#section-2',
        type: 'link',
        text: 'Docs Section',
        selected: false,
      },
    ]);
  });
});
