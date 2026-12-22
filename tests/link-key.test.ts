import { describe, expect, it } from 'vitest';
import { linkKey, linkNeedle, sameRecording } from '@/lib/meetings/link-key';

const stream = (file: string) =>
  `https://glynac-my.sharepoint.com/:v:/r/personal/alisa_acumen-strategy_com/_layouts/15/stream.aspx?id=${encodeURIComponent(`/personal/alisa_acumen-strategy_com/Documents/Recordings/${file}`)}&referrer=StreamWebApp.Web&referrerScenario=AddressBarCopied.view.abc`;

describe('sameRecording (22 Dec 2026: Lloyd\'s recording was "already in Cadence" as Barrett\'s)', () => {
  const lloyd = stream('Alisa and Lloyd-20261221_141618-Meeting Recording.mp4');
  const barrett = stream('Alisa and Barrett Connect-20261221_110147-Meeting Recording.mp4');

  it('two recordings of one person share a page but are not the same recording', () => {
    expect(linkKey(lloyd)).toBe(linkKey(barrett));
    expect(sameRecording(lloyd, barrett)).toBe(false);
  });

  it('the same recording copied twice is the same, whatever the referrer or encoding', () => {
    const again = lloyd.replace(/&referrer.*$/, '&referrer=Teams');
    const decoded = lloyd.replace(/id=[^&]+/, 'id=/personal/alisa_acumen-strategy_com/Documents/Recordings/Alisa%20and%20Lloyd-20261221_141618-Meeting%20Recording.mp4');
    expect(sameRecording(lloyd, again)).toBe(true);
    expect(sameRecording(lloyd, decoded)).toBe(true);
  });

  it('searches by the file, not the person\'s folder, and finds the link stored either way', () => {
    const needle = linkNeedle(lloyd)!;
    expect(needle).toBe('lloyd-20261221_141618-meeting');
    expect(barrett.toLowerCase()).not.toContain(needle);
    const plain = 'https://glynac-my.sharepoint.com/:v:/r/personal/alisa_acumen-strategy_com/_layouts/15/stream.aspx?id=/personal/alisa_acumen-strategy_com/Documents/Recordings/Alisa and Lloyd-20261221_141618-Meeting Recording.mp4&nav=x';
    for (const stored of [lloyd, plain, plain.replace(/ /g, '+'), encodeURI(plain)]) expect(stored.toLowerCase()).toContain(needle);
    expect(linkNeedle('https://meet.google.com/abc-defg-hij?authuser=1')).toBe('abc-defg-hij');
  });

  it('a link that names its meeting in the path still matches without the browser extras', () => {
    expect(sameRecording('https://meet.google.com/abc-defg-hij?authuser=1', 'https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(sameRecording('https://www.youtube.com/watch?v=aaa111', 'https://youtube.com/watch?v=bbb222')).toBe(false);
  });
});
