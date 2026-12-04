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

export const loadOverview = async (user: SessionUser, f: ReportFrame): Promise<OverviewData> => {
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

export const loadTiers = (f: ReportFrame, tier: string, more: boolean) =>
  tierActivity({ scope: { podId: f.podId, foUserId: f.foUserId }, tier: parseTier(tier), current: windowOf(f.range), previous: windowOf(f.previousRange), listLimit: more ? 500 : 8 });

export const loadTierChanges = (f: ReportFrame): Promise<TierChanges> =>
  tierChanges({ scope: { podId: f.podId, foUserId: f.foUserId }, current: windowOf(f.range), previous: windowOf(f.previousRange) });

export const loadTeam = async (user: SessionUser, f: ReportFrame): Promise<TeamData> => {
  const [reports, previous, overdue] = await Promise.all([
    buildReports(user, f.today, { range: f.range, ...filtersOf(f) }),
    buildReports(user, f.today, { range: f.previousRange, ...filtersOf(f) }),
    overdueNow(f),
  ]);
  return { reports, previous, overdue };
};

export const loadCampaigns = async (user: SessionUser, f: ReportFrame): Promise<CampaignsData> => {
  const [reports, running] = await Promise.all([buildReports(user, f.today, { range: f.range, ...filtersOf(f) }), runningCampaigns(user, f)]);
  return { reports, running };
};

export const loadCalls = (f: ReportFrame, opts: { page?: number; unmatchedPage?: number; allRows?: boolean } = {}): Promise<CallReport> => {
  const tz = reportingTimezone();
  const at = (d: string) => startOfLocalDay(d, tz);
  return callReport({ from: at(f.range.from), to: at(addDays(f.range.to, 1)), podId: f.podId, foUserId: f.foUserId, audience: f.audience, previous: { from: at(f.previousRange.from), to: at(addDays(f.previousRange.to, 1)) }, page: opts.page, unmatchedPage: opts.unmatchedPage, allRows: opts.allRows });
};

/** LinkedIn and Cold outreach read the report for their own audience: all of it, or cold only. */
export const loadAudienceReport = (user: SessionUser, f: ReportFrame, audience: AudienceScope) => buildReports(user, f.today, { range: f.range, ...filtersOf(f, audience) });

export { tierNumber };
