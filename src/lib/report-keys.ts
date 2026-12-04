import { optionLabel } from './twenty/labels';

/** The channels a report splits outreach into. */
export type Channel = 'EMAIL' | 'CALL' | 'LINKEDIN';
export const CHANNELS: { key: Channel; label: string }[] = [
  { key: 'EMAIL', label: 'Email' },
  { key: 'CALL', label: 'Calls' },
  { key: 'LINKEDIN', label: 'LinkedIn' },
];
export const channelOf = (action: string): Channel => (action === 'EMAIL' ? 'EMAIL' : action === 'CALL' ? 'CALL' : 'LINKEDIN');

/** The products a campaign or meeting can be about, in the order every chart and table uses. */
export const PRODUCT_ORDER = ['PHH', 'ACUBOOTH', 'GLYNAC', 'TOLLBOOTH'];
export const NO_PRODUCT = 'none';
export const SEVERAL_PRODUCTS = 'several';
export const productRank = (p: string) => { const i = PRODUCT_ORDER.indexOf(p); return i < 0 ? PRODUCT_ORDER.length : i; };
/**
 * A tier move as the address carries it: "1-3" (Tier 1 to Tier 3), "1-" (from Tier 1, to any tier) or
 * "-3" (to Tier 3, from any). Null for any tier on that side (owner, 4 Dec 2026: a From and a To).
 */
export function parseMove(move: string): { from: number | null; to: number | null } {
  const m = /^([1-4]?)-([1-4]?)$/.exec(move);
  return { from: m?.[1] ? Number(m[1]) : null, to: m?.[2] ? Number(m[2]) : null };
}
export const productLabel = (key: string) => (key === NO_PRODUCT ? 'No product' : key === SEVERAL_PRODUCTS ? 'Several products' : optionLabel(key));

/** Reports' tabs (owner, 4 Dec 2026: one question per tab, so each one lands). */
export const REPORT_TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'tiers', label: 'Tier activity' },
  { key: 'tier-changes', label: 'Tier changes' },
  { key: 'team', label: 'Team' },
  { key: 'campaigns', label: 'Campaigns' },
  { key: 'products', label: 'Products' },
  { key: 'calls', label: 'Calls' },
  { key: 'linkedin', label: 'LinkedIn' },
  { key: 'cold', label: 'Cold outreach' },
] as const;
export type ReportTab = (typeof REPORT_TABS)[number]['key'];

/** The tab an address names; links from before the tabs (?tab=fos, ?view=calls) land on the tab that holds what they showed. */
export function parseReportTab(tab: string | undefined, view?: string): ReportTab {
  if (REPORT_TABS.some((t) => t.key === tab)) return tab as ReportTab;
  if (view === 'calls') return 'calls';
  if (tab === 'fos' || tab === 'pods') return 'team';
  if (tab === 'campaigns') return 'campaigns';
  return 'overview';
}

/** The periods a leader asks for (owner: "2 weeks, 1 month, 3 months, etc"), each ending today. */
export const REPORT_PERIODS = [
  { key: '2w', label: '2 weeks', days: 14 },
  { key: '1m', label: '1 month', days: 30 },
  { key: '3m', label: '3 months', days: 91 },
  { key: '6m', label: '6 months', days: 182 },
] as const;
export const DEFAULT_REPORT_DAYS = 14;

/** Which tabs the All outreach / CRM / Cold outreach choice applies to. */
export const TABS_WITH_AUDIENCE: ReportTab[] = ['overview', 'team', 'campaigns', 'products', 'calls'];

/**
 * What a Reports address carries: the tab, the period, whose work or contacts, which outreach, and
 * each tab's own choices (the tier, a kind of tier move, one from-to cell, the full list, what the
 * campaigns are ranked by). Every link keeps the rest, so the filters stay as you move between tabs.
 */
export type ReportParams = {
  tab: ReportTab; from: string; to: string; custom: boolean; pod: string; fo: string; audience: 'all' | 'crm' | 'cold';
  tier: string; kind: string; move: string; more: boolean; rank: string;
};

/**
 * A Reports address. An empty pod or FO is kept as the reader's "All"; the defaults (Overview, All
 * outreach, Tier 1) and a tab's own choices on other tabs are left out.
 */
export function reportsHref(base: ReportParams, patch: Partial<ReportParams> = {}, path = '/reports'): string {
  const p = { ...base, ...patch };
  const q = new URLSearchParams();
  if (p.tab !== 'overview') q.set('tab', p.tab);
  q.set('from', p.from);
  q.set('to', p.to);
  if (p.custom) q.set('custom', '1');
  q.set('pod', p.pod);
  q.set('fo', p.fo);
  if (p.audience !== 'all') q.set('audience', p.audience);
  if (p.tab === 'tiers' && p.tier && p.tier !== '1') q.set('tier', p.tier);
  if (p.tab === 'tier-changes' && p.kind && p.kind !== 'all') q.set('kind', p.kind);
  if (p.tab === 'tier-changes' && p.move) q.set('move', p.move);
  if ((p.tab === 'tiers' || p.tab === 'tier-changes') && p.more) q.set('more', '1');
  if (p.tab === 'campaigns' && p.rank && p.rank !== 'rate') q.set('rank', p.rank);
  return `${path}?${q.toString()}`;
}
