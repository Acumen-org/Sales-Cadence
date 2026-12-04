/**
 * A person's initials and colour, the same on every page (owner, 4 Dec 2026). The app's Avatar uses
 * the Tailwind classes; Reports and its exported file, which carry no Tailwind, use the same colours
 * as values. Both pick by the same index, so one person is one colour everywhere.
 */
export function initialsOf(name: string): string {
  // Only word characters count, so "Company B - discovery (scheduled)" reads CD, not "C(".
  const parts = name
    .trim()
    .split(/[\s.,/\\|_-]+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** Which of the seven tones a name gets. */
export function toneIndex(seed: string, tones = 7): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 1000;
  return h % tones;
}

/** The tones as colours, in the order of ui.tsx's AVATAR_TONES (the 100 fill and the 800 ink). */
export const AVATAR_HEX: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: '#d8eee5', fg: '#1d4a3f' },
  { bg: '#d1fae5', fg: '#065f46' },
  { bg: '#fef3c7', fg: '#92400e' },
  { bg: '#e0f2fe', fg: '#075985' },
  { bg: '#ede9fe', fg: '#5b21b6' },
  { bg: '#ffe4e6', fg: '#9f1239' },
  { bg: '#ccfbf1', fg: '#115e59' },
];

export const avatarHex = (name: string) => AVATAR_HEX[toneIndex(name, AVATAR_HEX.length)];
