import { describe, expect, it } from 'vitest';
import { mergePending } from '@/components/reports/report-navigation';

/**
 * Reports answers a click at once and reads the next page behind it (owner, 4 Dec 2026). A second
 * click made before the first has landed is drawn from the page still on screen, so it must keep
 * what the first one changed.
 */
describe('a Reports click made while another is being read', () => {
  const shown = '?tab=overview&from=2026-11-21&to=2026-12-04&pod=&fo=';

  it('with nothing in flight, goes where it says', () => {
    expect(mergePending('/reports?tab=team&from=2026-11-21&to=2026-12-04&pod=&fo=', null, shown)).toBe('/reports?tab=team&from=2026-11-21&to=2026-12-04&pod=&fo=');
  });

  it('keeps a period chosen a moment before an outreach', () => {
    const period = '/reports?from=2026-11-05&to=2026-12-04&pod=&fo=';
    const outreach = '/reports?tab=overview&from=2026-11-21&to=2026-12-04&pod=&fo=&audience=cold';
    const q = new URLSearchParams(mergePending(outreach, period, shown).split('?')[1]);
    expect([q.get('from'), q.get('to'), q.get('audience')]).toEqual(['2026-11-05', '2026-12-04', 'cold']);
  });

  it('keeps a pod picked a moment before a tab, and the newer choice of the same thing wins', () => {
    const pod = '/reports?tab=overview&from=2026-11-21&to=2026-12-04&pod=p1&fo=';
    const tab = '/reports?tab=tiers&from=2026-11-21&to=2026-12-04&pod=&fo=';
    const q = new URLSearchParams(mergePending(tab, pod, shown).split('?')[1]);
    expect([q.get('tab'), q.get('pod')]).toEqual(['tiers', 'p1']);
    const otherPod = '/reports?tab=overview&from=2026-11-21&to=2026-12-04&pod=p2&fo=';
    expect(new URLSearchParams(mergePending(otherPod, pod, shown).split('?')[1]).get('pod')).toBe('p2');
  });

  it('drops what the click in flight took away', () => {
    const shownMore = '?tab=tier-changes&from=2026-11-21&to=2026-12-04&pod=&fo=&more=1';
    const fewer = '/reports?tab=tier-changes&from=2026-11-21&to=2026-12-04&pod=&fo=';
    const period = '/reports?tab=tier-changes&from=2026-11-05&to=2026-12-04&pod=&fo=&more=1';
    const q = new URLSearchParams(mergePending(period, fewer, shownMore).split('?')[1]);
    expect(q.get('more')).toBeNull();
    expect(q.get('from')).toBe('2026-11-05');
  });
});
