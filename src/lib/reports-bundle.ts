import { prisma } from './db';
import type { SessionUser } from './auth/current-user';
import { addDays, diffDays, startOfLocalDay, todayIn, type LocalDate } from './dates';
import { filterParam, sectionDefaults } from './default-filters';
import { listCampaigns } from './campaigns-query';
import { filterOptions } from './tasks-query';
import { buildReports, comparisonRange, parseReportAudience, REPORT_AUDIENCES, reportingRange, reportingTimezone, type Reports } from './reports-query';
import { DEFAULT_REPORT_DAYS, parseReportTab, REPORT_PERIODS, TABS_WITH_AUDIENCE, type ReportParams, type ReportTab } from './report-keys';
import { parseTier, productInterest, tierActivity, tierChanges, tierNumber, type ProductInterestRow, type TierActivity, type TierChanges } from './reports-tiers';
import { overdueByPerson, type PersonOverdue } from './overdue-by-person';
import { callReport, productsDiscussed, type CallReport } from './calls/analytics';
import type { AudienceScope } from './subject';
import { isJuniorFo, visiblePodIds } from './auth/rbac';
import type { Tier } from './reports-tiers';

/**
 * Reports, loaded one tab at a time (owner, 4 Dec 2026: tabs, so nothing is read that is not shown).
 * The frame is what every tab shares: the period and the one before it, the pod and FO, which
 * outreach, and the choices the filters offer. The export loads every tab.
 */
export type ReportSearch = { tab?: string; view?: string; from?: string; to?: string; custom?: string; pod?: string; fo?: string; audience?: string; tier?: string; kind?: string; move?: string; more?: string; rank?: string; page?: string; upage?: string };

export type ReportFrame = {
  today: LocalDate;
  tab: ReportTab;
  range: ReturnType<typeof reportingRange>;
  previousRange: ReturnType<typeof reportingRange>;
  /** The preset the period is, or null for dates of the reader's own. */
  preset: (typeof REPORT_PERIODS)[number]['key'] | null;
  podId: string | null;
  foUserId: string | null;
  audience: AudienceScope;
  pods: { id: string; name: string }[];
  fos: { id: string; name: string; podIds: string[] }[];
  params: ReportParams;
  /** "All pods", a pod, or an FO: who the figures cover, for the export's heading. */
  scope: string;
};

export async function loadReportFrame(user: SessionUser, sp: ReportSearch): Promise<ReportFrame> {
  const today = todayIn(reportingTimezone());
  const tab = parseReportTab(sp.tab, sp.view);
  const range = reportingRange(sp.from, sp.to, today, DEFAULT_REPORT_DAYS);
  const before = comparisonRange(range.from, range.to);
  const previousRange = reportingRange(before.from, before.to, today);
  const [defaults, options, removed] = await Promise.all([
    sectionDefaults(user), filterOptions(user),
    // N065: a rep who has left keeps their figures, marked "(removed)", so their row can still be picked.
    prisma.user.findMany({ where: { active: false, OR: [{ enrollments: { some: {} } }, { calls: { some: {} } }] }, select: { id: true, name: true, pods: { select: { podId: true } } }, orderBy: { name: 'asc' } }),
  ]);
  for (const u of removed) if (!options.fos.some((f) => f.id === u.id)) options.fos.push({ id: u.id, name: `${u.name} (removed)`, podIds: u.pods.map((p) => p.podId) });
  const wantedPod = filterParam(sp.pod, defaults.podId);
  const wantedFo = filterParam(sp.fo, defaults.foUserId);
  // A pod or FO the address names but nobody can pick (an old link, a typo) is no filter at all: a
  // filter nobody can see on the screen must not be quietly emptying every figure.
  const podId = wantedPod && options.pods.some((p) => p.id === wantedPod) ? wantedPod : null;
  const fo = wantedFo ? options.fos.find((f) => f.id === wantedFo) ?? (await prisma.user.findUnique({ where: { id: wantedFo }, select: { id: true, name: true, pods: { select: { podId: true } } } }).then((u) => (u ? { id: u.id, name: u.name, podIds: u.pods.map((p) => p.podId) } : null))) : null;
  if (fo && !options.fos.some((f) => f.id === fo.id)) options.fos.push(fo);
  const foUserId = fo && (!podId || fo.podIds.includes(podId)) ? fo.id : null;
  const audience = TABS_WITH_AUDIENCE.includes(tab) ? parseReportAudience(sp.audience) : tab === 'cold' ? 'cold' : 'all';
  const days = diffDays(range.from, range.to) + 1;
  const preset = range.to === today && !sp.custom ? REPORT_PERIODS.find((p) => p.days === days)?.key ?? null : null;
  const params: ReportParams = {
    tab, from: range.from, to: range.to, custom: !preset, pod: podId ?? '', fo: foUserId ?? '', audience: parseReportAudience(sp.audience),
    tier: /^[1-4]$/.test(sp.tier ?? '') ? sp.tier! : '1', kind: sp.kind === 'up' || sp.kind === 'down' ? sp.kind : 'all',
    move: /^[1-4]?-[1-4]?$/.test(sp.move ?? '') && sp.move !== '-' ? sp.move! : '', more: sp.more === '1', rank: sp.rank === 'booked' || sp.rank === 'sent' ? sp.rank : 'rate',
  };
  const scope = [TABS_WITH_AUDIENCE.includes(tab) ? REPORT_AUDIENCES.find((a) => a.key === audience)!.label : null, podId ? options.pods.find((p) => p.id === podId)?.name : 'All pods', foUserId ? options.fos.find((f) => f.id === foUserId)?.name : null].filter(Boolean).join(' · ');
  return { today, tab, range, previousRange, preset, podId, foUserId, audience, pods: options.pods, fos: options.fos, params, scope };
}

const windowOf = (r: { fromInstant: Date; toInstant: Date }) => ({ from: r.fromInstant, to: r.toInstant });

const keptReports = globalThis as unknown as { __cadenceReports?: Map<string, { until: number; value: Promise<unknown> }>; __cadenceReportStamp?: { at: number; value: Promise<string> } };

/**
 * Everything Reports counts, in one cheap read: the newest change of each kind (an index answers most).
 * While it reads the same, figures already worked out are still true.
 */
async function reportStamp(): Promise<string> {
  const [row] = await prisma.$queryRaw<Array<{ v: string }>>`
    SELECT concat_ws('|',
      coalesce((SELECT max("updatedAt") FROM "Task")::text, '-'),
      coalesce((SELECT max("createdAt") FROM "Touch")::text, '-'),
      coalesce((SELECT max("updatedAt") FROM "Enrollment")::text, '-'),
      coalesce((SELECT max("updatedAt") FROM "NextAction")::text, '-'),
      coalesce((SELECT max("updatedAt") FROM "CallLog")::text, '-'),
      coalesce((SELECT max("updatedAt") FROM "SandboxContact")::text, '-'),
      (SELECT count(*)::text || ':' || coalesce(max("updatedAt")::text, '-') FROM "Meeting"),
      (SELECT count(*)::text || ':' || coalesce(max("updatedAt")::text, '-') FROM "Campaign"),
      (SELECT count(*)::text || ':' || coalesce(max("updatedAt")::text, '-') FROM "LinkedInFollowUp"),
      (SELECT count(*)::text || ':' || coalesce(max("updatedAt")::text, '-') FROM "LinkedInLink"),
      (SELECT count(*)::text || ':' || coalesce(max("createdAt")::text, '-') FROM "TierChange"),
      coalesce((SELECT max("syncedAt") FROM "PersonCache")::text, '-')) AS v`;
  return row?.v ?? '';
}

/**
 * The stamp, read once for the pieces of one page: they ask within the same moment. A quarter of a
 * second, so a change made just before a click is never missed by more than that.
 */
function currentStamp(): Promise<string> {
  const now = Date.now();
  const held = keptReports.__cadenceReportStamp;
  if (held && now - held.at < 250) return held.value;
  const value = reportStamp();
  keptReports.__cadenceReportStamp = { at: now, value };
  value.catch(() => { if (keptReports.__cadenceReportStamp?.value === value) keptReports.__cadenceReportStamp = undefined; });
  return value;
}

/**
 * Figures worked out once and kept (owner, 4 Dec 2026: Reports slow on every click). On
 * production a tab took 0.3 to 1.8 s on the server, and going back to a tab or a period already seen
 * read it all again. Kept until anything Reports counts changes, never longer than a minute (for a
 * write that stamps nothing), at most a couple of dozen at once; two readers asking at once share one
 * reading. Tests read fresh every time.
 */
async function kept<T>(key: unknown[], compute: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'test') return compute();
  const id = JSON.stringify([...key, await currentStamp()]);
  const store = (keptReports.__cadenceReports ??= new Map());
  const now = Date.now();
  for (const [k, v] of store) if (v.until <= now) store.delete(k);
  const hit = store.get(id);
  if (hit) return hit.value as Promise<T>;
  const value = compute();
  store.set(id, { until: now + 60_000, value });
  while (store.size > 60) store.delete(store.keys().next().value!);
  value.catch(() => { if (store.get(id)?.value === value) store.delete(id); });
  return value;
}

/**
 * What a reader may see, which is all a report depends on about them: a junior FO sees their own
 * work, everyone else every pod they may read (today every pod). Readers who see the same share.
 */
const readerKey = (user: SessionUser) => { const pods = visiblePodIds(user); return [isJuniorFo(user) ? `own:${user.id}` : 'everyone', pods === null ? 'every pod' : [...pods].sort().join(',')]; };
const frameKey = (f: ReportFrame) => [f.today, f.range.from, f.range.to, f.podId, f.foUserId, f.audience];
/** Tier figures read contacts, not outreach, so they ignore which outreach is chosen. */
const tierKey = (f: ReportFrame) => [f.today, f.range.from, f.range.to, f.podId, f.foUserId];
const filtersOf = (f: ReportFrame, audience: AudienceScope = f.audience) => ({ podId: f.podId, foUserId: f.foUserId, audience });

/** Each person's overdue work now, and each pod's (its FOs' together). */
async function overdueNow(f: ReportFrame): Promise<{ byFo: Map<string, PersonOverdue>; byPod: Map<string, number> }> {
  const today = todayIn(reportingTimezone());
  const byFo = await kept(['overdue', today], () => overdueByPerson(today));
  const byPod = new Map<string, number>();
  for (const fo of f.fos) for (const pod of fo.podIds) byPod.set(pod, (byPod.get(pod) ?? 0) + (byFo.get(fo.id)?.overdue ?? 0));
  return { byFo, byPod };
}

export type RunningCampaign = { id: string; name: string; podName: string; products: string[]; cold: boolean; paused: boolean; endDate: string | null; done: number; planned: number; replied: number; meetings: number; /** Touches done against those due by today on an even pace; null with no end date. */ pace: number | null };

async function runningCampaigns(user: SessionUser, f: ReportFrame): Promise<RunningCampaign[]> {
  const kinds = f.audience === 'all' ? (['CRM', 'SANDBOX'] as const) : f.audience === 'crm' ? (['CRM'] as const) : (['SANDBOX'] as const);
  const lists = await Promise.all(kinds.map((a) => listCampaigns(user, { podId: f.podId, foUserId: f.foUserId, statuses: ['ACTIVE', 'PAUSED'], audience: a }).then((list) => list.map((c) => ({ ...c, cold: a === 'SANDBOX' })))));
  return lists.flat()
    .filter((c) => c.startDate <= f.today)
    .map((c) => {
      const total = c.endDate ? diffDays(c.startDate, c.endDate) + 1 : null;
      const day = diffDays(c.startDate, f.today) + 1;
      const due = total && c.touches.planned ? c.touches.planned * Math.min(1, day / total) : null;
      return { id: c.id, name: c.name, podName: c.podName, products: c.productInterest, cold: c.cold, paused: c.status === 'PAUSED', endDate: c.endDate, done: c.touches.done, planned: c.touches.planned, replied: c.counts.replied, meetings: c.counts.meeting, pace: due ? c.touches.done / due : null };
    })
    // Behind plan first: what needs a look leads.
    .sort((a, b) => (a.pace ?? 9) - (b.pace ?? 9) || a.name.localeCompare(b.name));
}

export type OverviewData = { reports: Reports; previous: Reports; tier1: TierActivity; changes: { up: number; down: number }; overdue: Awaited<ReturnType<typeof overdueNow>> };
export type TeamData = { reports: Reports; previous: Reports; overdue: Awaited<ReturnType<typeof overdueNow>> };
export type CampaignsData = { reports: Reports; running: RunningCampaign[] };

/*
 * The pieces tabs are made of, each kept on its own (owner, 4 Dec 2026), so a piece one tab has read
 * is there for the next: the period's report is Overview's, Team's, Campaigns' and LinkedIn's; Tier 1
 * activity and the tier changes are Overview's and their own tabs'.
 */
const reportFor = (user: SessionUser, f: ReportFrame, range: ReportFrame['range'], audience: AudienceScope = f.audience): Promise<Reports> =>
  kept(['report', ...readerKey(user), f.today, range.from, range.to, f.podId, f.foUserId, audience], () => buildReports(user, f.today, { range, ...filtersOf(f, audience) }));

/** Tier activity, with the whole list of who was not contacted kept, and as much of it given as asked. */
async function tierActivityFor(f: ReportFrame, tier: Tier, listLimit: number): Promise<TierActivity> {
  const full = await kept(['tier-activity', ...tierKey(f), tier], () => tierActivity({ scope: { podId: f.podId, foUserId: f.foUserId }, tier, current: windowOf(f.range), previous: windowOf(f.previousRange), listLimit: 500 }));
  return { ...full, notContacted: full.notContacted.slice(0, listLimit) };
}

const tierChangesFor = (f: ReportFrame): Promise<TierChanges> =>
  kept(['tier-changes', ...tierKey(f)], () => tierChanges({ scope: { podId: f.podId, foUserId: f.foUserId }, current: windowOf(f.range), previous: windowOf(f.previousRange) }));

export const loadOverview = async (user: SessionUser, f: ReportFrame): Promise<OverviewData> => {
  const [reports, previous, tier1, changes, overdue] = await Promise.all([
    reportFor(user, f, f.range),
    reportFor(user, f, f.previousRange),
    tierActivityFor(f, 'LEVEL_1', 0),
    tierChangesFor(f),
    overdueNow(f),
  ]);
  return { reports, previous, tier1, changes: { up: changes.counts.up, down: changes.counts.down }, overdue };
};

export const loadTiers = (f: ReportFrame, tier: string, more: boolean) => tierActivityFor(f, parseTier(tier), more ? 500 : 8);

export const loadTierChanges = tierChangesFor;

export const loadTeam = async (user: SessionUser, f: ReportFrame): Promise<TeamData> => {
  const [reports, previous, overdue] = await Promise.all([reportFor(user, f, f.range), reportFor(user, f, f.previousRange), overdueNow(f)]);
  return { reports, previous, overdue };
};

export const loadCampaigns = async (user: SessionUser, f: ReportFrame): Promise<CampaignsData> => {
  const [reports, running] = await Promise.all([reportFor(user, f, f.range), kept(['running', ...readerKey(user), ...frameKey(f)], () => runningCampaigns(user, f))]);
  return { reports, running };
};

export type ProductsData = { reports: Reports; previous: Reports; interest: ProductInterestRow[]; discussed: Map<string, number> };

/** Products (owner, 4 Dec 2026): the period's report per product, the interest in each, and the calls that discussed it. */
export const loadProducts = async (user: SessionUser, f: ReportFrame): Promise<ProductsData> => {
  const scope = { podId: f.podId, foUserId: f.foUserId };
  const [reports, previous, interest, discussed] = await Promise.all([
    reportFor(user, f, f.range),
    reportFor(user, f, f.previousRange),
    kept(['product-interest', ...tierKey(f)], () => productInterest({ scope, current: windowOf(f.range), previous: windowOf(f.previousRange) })),
    kept(['products-discussed', ...frameKey(f)], () => productsDiscussed({ ...windowOf(f.range), ...scope, audience: f.audience })),
  ]);
  return { reports, previous, interest, discussed };
};

export const loadCalls = (f: ReportFrame, opts: { page?: number; unmatchedPage?: number; allRows?: boolean } = {}): Promise<CallReport> =>
  kept(['calls', ...frameKey(f), opts.page ?? 1, opts.unmatchedPage ?? 1, Boolean(opts.allRows)], () => computeCalls(f, opts));
const computeCalls = (f: ReportFrame, opts: { page?: number; unmatchedPage?: number; allRows?: boolean }): Promise<CallReport> => {
  const tz = reportingTimezone();
  const at = (d: string) => startOfLocalDay(d, tz);
  return callReport({ from: at(f.range.from), to: at(addDays(f.range.to, 1)), podId: f.podId, foUserId: f.foUserId, audience: f.audience, previous: { from: at(f.previousRange.from), to: at(addDays(f.previousRange.to, 1)) }, page: opts.page, unmatchedPage: opts.unmatchedPage, allRows: opts.allRows });
};

/** LinkedIn and Cold outreach read the report for their own audience: all of it, or cold only. */
export const loadAudienceReport = (user: SessionUser, f: ReportFrame, audience: AudienceScope) => reportFor(user, f, f.range, audience);

export { tierNumber };
