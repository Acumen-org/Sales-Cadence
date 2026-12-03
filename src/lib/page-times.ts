/**
 * How long the last page renders took on this server, kept in memory for /api/health/timings
 * (3 Dec 2026). Home's reads take about 0.1 s when timed on their own, yet a Home click that has to
 * be fetched takes 0.5 to 2 s; this says how long the page itself spent, and whether the layout was
 * built again with it. Times only, the last forty, gone at the next restart.
 */
type PageTime = { what: string; at: string; ms: Record<string, number> };

// On globalThis, as the settings cache is: pages and routes are separate module instances.
const kept = globalThis as unknown as { __cadencePageTimes?: PageTime[] };

export function notePageTime(what: string, ms: Record<string, number>): void {
  const list = (kept.__cadencePageTimes ??= []);
  list.push({ what, at: new Date().toISOString(), ms: Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(v * 10) / 10])) });
  if (list.length > 40) list.splice(0, list.length - 40);
}

export function recentPageTimes(): PageTime[] {
  return [...(kept.__cadencePageTimes ?? [])];
}
