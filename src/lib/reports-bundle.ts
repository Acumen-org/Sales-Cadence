import { prisma } from './db';
import type { SessionUser } from './auth/current-user';
import { addDays, diffDays, startOfLocalDay, todayIn, type LocalDate } from './dates';
import { filterParam, sectionDefaults } from './default-filters';
import { listCampaigns } from './campaigns-query';
import { filterOptions } from './tasks-query';
import { buildReports, comparisonRange, parseReportAudience, REPORT_AUDIENCES, reportingRange, reportingTimezone, type Reports } from './reports-query';
import { DEFAULT_REPORT_DAYS, parseReportTab, REPORT_PERIODS, TABS_WITH_AUDIENCE, type ReportParams, type ReportTab } from './report-keys';
import { parseTier, tierActivity, tierChanges, tierNumber, type TierActivity, type TierChanges } from './reports-tiers';
import { overdueByPerson, type PersonOverdue } from './overdue-by-person';
import { callReport, type CallReport } from './calls/analytics';
import type { AudienceScope } from './subject';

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
    move: /^[1-4]-[1-4]$/.test(sp.move ?? '') ? sp.move! : '', more: sp.more === '1', rank: sp.rank === 'booked' || sp.rank === 'sent' ? sp.rank : 'rate',
  };
  const scope = [TABS_WITH_AUDIENCE.includes(tab) ? REPORT_AUDIENCES.find((a) => a.key === audience)!.label : null, podId ? options.pods.find((p) => p.id === podId)?.name : 'All pods', foUserId ? options.fos.find((f) => f.id === foUserId)?.name : null].filter(Boolean).join(' · ');
  return { today, tab, range, previousRange, preset, podId, foUserId, audience, pods: options.pods, fos: options.fos, params, scope };
}

const windowOf = (r: { fromInstant: Date; toInstant: Date }) => ({ from: r.fromInstant, to: r.toInstant });

const keptReports = globalThis as unknown as { __cadenceReports?: Map<string, { until: number; value: Promise<unknown> }> };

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
      (SELECT count(*)::text || ':' || coalesce(max("syncedAt")::text, '-') FROM "PersonCache")) AS v`;
  return row?.v ?? '';
}

/**
 * A tab's figures, worked out once and kept (owner, 4 Dec 2026: Reports slow on every click). On
 * production a tab took 0.3 to 1.8 s on the server, and going back to a tab or a period already seen
 * read it all again. Kept until anything Reports counts changes, never longer than a minute (for a
 * write that stamps nothing), at most a couple of dozen at once; two readers asking at once share one
 * reading. Tests read fresh every time.
 */
async function kept<T>(key: unknown[], compute: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'test') return compute();
  const id = JSON.stringify([...key, await reportStamp()]);
  const store = (keptReports.__cadenceReports ??= new Map());
  const now = Date.now();
  for (const [k, v] of store) if (v.until <= now) store.delete(k);
  const hit = store.get(id);
  if (hit) return hit.value as Promise<T>;
  const value = compute();
  store.set(id, { until: now + 60_000, value });
  while (store.size > 24) store.delete(store.keys().next().value!);
  value.catch(() => { if (store.get(id)?.value === value) store.delete(id); });
  return value;
}

/** Who is reading, where the figures depend on it (what a reader may see), and what the frame asks for. */
const readerKey = (user: SessionUser) => [user.id, user.role, [...user.podIds].sort().join(',')];
const frameKey = (f: ReportFrame) => [f.today, f.range.from, f.range.to, f.podId, f.foUserId, f.audience];
const filtersOf = (f: ReportFrame, audience: AudienceScope = f.audience) => ({ podId: f.podId, foUserId: f.foUserId, audience });

/** Each person's overdue work now, and each pod's (its FOs' together). */
async function overdueNow(f: ReportFrame): Promise<{ byFo: Map<string, PersonOverdue>; byPod: Map<string, number> }> {
  const byFo = await overdueByPerson(todayIn(reportingTimezone()));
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

export const loadOverview = (user: SessionUser, f: ReportFrame): Promise<OverviewData> => kept(['overview', ...readerKey(user), ...frameKey(f)], () => computeOverview(user, f));
const computeOverview = async (user: SessionUser, f: ReportFrame): Promise<OverviewData> => {
  const scope = { podId: f.podId, foUserId: f.foUserId };
  const [reports, previous, tier1, changes, overdue] = await Promise.all([
    buildReports(user, f.today, { range: f.range, ...filtersOf(f) }),
    buildReports(user, f.today, { range: f.previousRange, ...filtersOf(f) }),
    tierActivity({ scope, tier: 'LEVEL_1', current: windowOf(f.range), previous: windowOf(f.previousRange), listLimit: 0 }),
    tierChanges({ scope, current: windowOf(f.range), previous: windowOf(f.previousRange) }),
    overdueNow(f),
  ]);
  return { reports, previous, tier1, changes: { up: changes.counts.up, down: changes.counts.down }, overdue };
};

export const loadTiers = (f: ReportFrame, tier: string, more: boolean) => kept(['tiers', ...frameKey(f), tier, more], () =>
  tierActivity({ scope: { podId: f.podId, foUserId: f.foUserId }, tier: parseTier(tier), current: windowOf(f.range), previous: windowOf(f.previousRange), listLimit: more ? 500 : 8 }));

export const loadTierChanges = (f: ReportFrame): Promise<TierChanges> => kept(['tier-changes', ...frameKey(f)], () =>
  tierChanges({ scope: { podId: f.podId, foUserId: f.foUserId }, current: windowOf(f.range), previous: windowOf(f.previousRange) }));

export const loadTeam = (user: SessionUser, f: ReportFrame): Promise<TeamData> => kept(['team', ...readerKey(user), ...frameKey(f)], () => computeTeam(user, f));
const computeTeam = async (user: SessionUser, f: ReportFrame): Promise<TeamData> => {
  const [reports, previous, overdue] = await Promise.all([
    buildReports(user, f.today, { range: f.range, ...filtersOf(f) }),
    buildReports(user, f.today, { range: f.previousRange, ...filtersOf(f) }),
    overdueNow(f),
  ]);
  return { reports, previous, overdue };
};

export const loadCampaigns = (user: SessionUser, f: ReportFrame): Promise<CampaignsData> => kept(['campaigns', ...readerKey(user), ...frameKey(f)], () => computeCampaigns(user, f));
const computeCampaigns = async (user: SessionUser, f: ReportFrame): Promise<CampaignsData> => {
  const [reports, running] = await Promise.all([buildReports(user, f.today, { range: f.range, ...filtersOf(f) }), runningCampaigns(user, f)]);
  return { reports, running };
};

export const loadCalls = (f: ReportFrame, opts: { page?: number; unmatchedPage?: number; allRows?: boolean } = {}): Promise<CallReport> =>
  kept(['calls', ...frameKey(f), opts.page ?? 1, opts.unmatchedPage ?? 1, Boolean(opts.allRows)], () => computeCalls(f, opts));
const computeCalls = (f: ReportFrame, opts: { page?: number; unmatchedPage?: number; allRows?: boolean }): Promise<CallReport> => {
  const tz = reportingTimezone();
  const at = (d: string) => startOfLocalDay(d, tz);
  return callReport({ from: at(f.range.from), to: at(addDays(f.range.to, 1)), podId: f.podId, foUserId: f.foUserId, audience: f.audience, previous: { from: at(f.previousRange.from), to: at(addDays(f.previousRange.to, 1)) }, page: opts.page, unmatchedPage: opts.unmatchedPage, allRows: opts.allRows });
};

/** LinkedIn and Cold outreach read the report for their own audience: all of it, or cold only. */
export const loadAudienceReport = (user: SessionUser, f: ReportFrame, audience: AudienceScope) => kept(['audience', audience, ...readerKey(user), ...frameKey(f)], () => buildReports(user, f.today, { range: f.range, ...filtersOf(f, audience) }));

export { tierNumber };
