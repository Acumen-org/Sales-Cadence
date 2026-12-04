import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReportDocument, type ReportDocumentProps } from '@/components/reports/report-document';
import { REPORT_DOCUMENT_STYLES, REPORT_EXPORT_STYLES, REPORT_VIEW_STYLES } from '@/lib/report-export-styles';
import { CallsView, CampaignsView, ColdView, LinkedInView, OverviewView, ProductsView, TeamView, TierActivityView, TierChangesView, type ReportNav } from '@/components/reports/report-views';
import type { TierActivity, TierChanges } from '@/lib/reports-tiers';
import type { Reports } from '@/lib/reports-query';
import { CallsDocument, type CallsDocumentProps } from '@/components/reports/calls-report';
import type { CallReport } from '@/lib/calls/analytics';

const group = (key: string, label: string, n: number, cold = false) => ({ key, label, sent: 6 * n, emails: 3 * n, calls: 2 * n, answered: n, linkedin: n, reached: 4 * n, replies: n, meetings: n, booked: n, replyRate: n / 6, meetingRate: n / 6, cold });
const activity = (n: number) => ({ sent: 3 * n, emails: n, calls: n, linkedin: n, dials: 2 * n, connects: n, replies: n, meetings: n, booked: n });
const people = (n: number) => ({ all: 4 * n, crm: 3 * n, cold: n + 1, both: n ? 1 : 0 });
const bucket = (from: string, n: number) => ({ from, to: from, label: from.slice(5), emails: n, calls: n, linkedin: 0, sent: 2 * n, replies: n, meetings: 0 });
const report = (n: number, audience: 'all' | 'crm' | 'cold' = 'all') => ({
  today: '2026-09-24', audience, range: { from: '2026-09-01', to: '2026-09-24' }, unit: 'day',
  parts: { crm: activity(n), cold: activity(n), unmatched: { ...activity(0), dials: n, sent: n } },
  people: { reached: people(n), replied: people(n) },
  cold: audience === 'cold' ? { funnel: { added: 9 * n, fromBellwether: 6 * n, claimed: 5 * n, worked: 4 * n, connected: 2 * n, booked: n, moved: n, optedOut: 1, removed: 0 }, byRep: n ? [{ key: 'fo', label: 'Alyssa', claimed: n, worked: n, connected: n, booked: n, moved: n }] : [] } : null,
  series: [bucket('2026-09-23', n), bucket('2026-09-24', 2 * n)],
  totals: { sent: 6 * n, emails: 3 * n, calls: 2 * n, answered: n, linkedin: n, reached: 4 * n, replies: n, repliedPeople: n, meetings: n, booked: n, dials: 2 * n, connects: n, replyRate: n / 6, meetingRate: n / 6, doNotContactEmails: n },
  sentByChannel: [{ key: 'EMAIL', label: 'Email', value: 3 * n }, { key: 'CALL', label: 'Calls', value: 2 * n }, { key: 'LINKEDIN', label: 'LinkedIn', value: n }],
  meetingsByProduct: n ? [{ key: 'PHH', label: 'PHH', value: n }, { key: 'none', label: 'No product', value: 1 }] : [],
  byPod: n ? [group('pod', "Alisa's pod", n)] : [], byFo: n ? [group('fo', 'Alyssa', n)] : [], byCampaign: n ? [group('c', 'Late September', n), group('d', 'Cold Q4', n, true)] : [],
  byProduct: n ? [group('PHH', 'PHH', n), group('none', 'No product', n)] : [],
  channels: n ? [{ action: 'EMAIL', label: 'Email', done: 3 * n, observed: 2, manual: 1, skipped: 1, open: 2, overdue: 0 }] : [],
  linkedin: { totals: { requests: 4 * n, accepted: n, acceptanceRate: n ? 0.25 : 0, messages: 2 * n, replies: n, open: n, overdue: 0 }, byRep: n ? [{ key: 'fo', label: 'Alyssa', requests: 4 * n, accepted: n, acceptanceRate: 0.25, messages: 2 * n, replies: n, open: n, overdue: 0 }] : [] },
}) as unknown as Reports;
const campaigns = [
  { id: 'a', name: 'Late September', podName: "Alisa's pod", products: ['PHH'], paused: false, startDate: '2026-09-24', endDate: '2026-09-30', day: 1, total: 7, touchesDone: 1, touchesPlanned: 1, cold: true },
  { id: 'b', name: 'Older', podName: "Andrew's pod", products: [], paused: true, startDate: '2026-09-01', endDate: null, day: 24, total: null, touchesDone: 3, touchesPlanned: 9 },
  { id: 'c', name: 'Tomorrow', podName: "Andrew's pod", products: ['GLYNAC', 'PHH'], paused: false, startDate: '2026-09-25', endDate: '2026-10-25', day: 0, total: 31, touchesDone: 0, touchesPlanned: 4 },
];
const base: ReportDocumentProps = { reports: report(2), previous: report(1), range: { from: '2026-09-01', to: '2026-09-24' }, compared: { from: '2026-08-01', to: '2026-08-24' }, scope: 'All pods', campaigns, generatedBy: 'Admin', generatedAt: new Date('2026-09-24T12:00:00Z') };
// Up, down and unchanged figures; no earlier period; an empty period with no campaigns.
const variants: ReportDocumentProps[] = [base, { ...base, reports: report(1), previous: report(2) }, { ...base, previous: report(2), reports: report(2) }, { ...base, previous: null, compared: null }, { ...base, reports: report(0), previous: report(0), campaigns: [] }, { ...base, reports: report(2, 'cold'), previous: report(1, 'cold') }, { ...base, reports: report(2, 'crm'), previous: report(1, 'crm') }];

// Reports > Calls, as the export renders it: All outreach with every part, and an empty CRM view.
const totals = (n: number) => ({ dials: 4 * n, inbound: n, connects: 2 * n, connectRate: n ? 0.5 : 0, inboundAnswered: n, conversations: n, talkSec: 300 * n, avgTalkPerConnect: 150, meetings: n, avgRating: n ? 4 : null, formsOutstanding: n, medianMinutesToForm: n ? 12 : null, costUsd: n, calledOptedOut: n, longVoicemails: n });
const call = (id: string, cold: boolean) => ({ id, startedAt: new Date('2026-09-23T15:00:00Z'), createdAt: new Date('2026-09-23T15:00:00Z'), direction: 'OUTBOUND', status: 'COMPLETED', toNumber: '+15550000000', fromNumber: '+15551111111', talkSec: 95, audience: cold ? 'SANDBOX' : 'CRM', formDueAt: null, formDoneAt: null, user: { id: 'u', name: 'Alyssa' }, form: { outcome: 'connected', rating: 4, flags: ['called_opted_out'] }, subject: { firstName: 'Jane', lastName: 'Doe', companyName: 'Acme', href: '/people/p' } });
const calls = (n: number, audience: 'all' | 'crm'): CallReport => ({ audience, totals: totals(n), previous: n ? totals(0) : null, split: { crm: totals(n), cold: totals(n), unmatched: totals(n), all: totals(3 * n) }, byRep: n ? [{ userId: 'u', name: 'Alyssa', ...totals(n), oldestFormDue: new Date('2026-09-22T10:00:00Z') }] : [], byOutcome: n ? [{ key: 'connected', label: 'Connected', count: n }] : [], bestHours: n ? [{ slot: 'Tue 10', dials: 4, connects: 2, rate: 0.5 }] : [], calls: n ? [call('c1', true), call('c2', false)] : [], callsTotal: n ? 120 : 0, page: 1, pages: n ? 3 : 1, unmatched: n ? [{ ...call('u1', false), user: null, subject: null }] : [], unmatchedTotal: n ? 60 : 0, unmatchedPage: 1, unmatchedPages: n ? 2 : 1, outcomes: [{ key: 'connected', label: 'Connected', answered: true, badPhone: false }] }) as unknown as CallReport;
const callVariants: CallsDocumentProps[] = [{ data: calls(2, 'all'), timezone: 'America/Chicago', compared: { from: '2026-08-01', to: '2026-08-24' }, links: { call: (id) => `/calls/${id}`, page: () => '/reports' } }, { data: calls(0, 'crm'), timezone: 'America/Chicago', compared: null }];

/** Tailwind's class name as it appears in a stylesheet selector. */
const escape = (cls: string) => cls.replace(/[[\](),.:/%#!']/g, (c) => `\\${c}`);
const ruleFor = (cls: string) => new RegExp(`\\.${escape(cls).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s,{:>])`);
// Classes that only group or mark elements, styled through a parent rule.
const STRUCTURAL = new Set<string>();

describe('the exported report', () => {
  const html = [...variants.map((props) => renderToStaticMarkup(createElement(ReportDocument, props))), ...callVariants.map((props) => renderToStaticMarkup(createElement(CallsDocument, props)))];
  const used = new Set(html.flatMap((page) => [...page.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/).filter(Boolean))));

  it('has its own style rule for every class the document uses, in every state', () => {
    expect([...used].filter((cls) => !STRUCTURAL.has(cls) && !ruleFor(cls).test(REPORT_EXPORT_STYLES))).toEqual([]);
  });

  it('carries no rule for a class the document no longer uses', () => {
    // Only the selector side of each rule: values such as 1.5 or -0.02em are not class names.
    const heads = REPORT_DOCUMENT_STYLES.split('}').map((rule) => rule.split('{').at(-2) ?? '');
    const selectors = heads.flatMap((head) => [...head.matchAll(/\.((?:\\.|[\w-])+)/g)].map((m) => m[1].replace(/\\(.)/g, '$1')));
    // Base classes the table and surfaces are built on, written as element rules under them.
    const always = new Set<string>();
    expect([...new Set(selectors)].filter((cls) => !used.has(cls) && !always.has(cls))).toEqual([]);
  });
});

// Reports' tabs (owner, 4 Dec 2026), in every state the page and the export can show them.
const fos = [{ id: 'fo', name: 'Alyssa Senior', podIds: ['pod'] }, { id: 'fo2', name: 'Karl Junior', podIds: ['pod'] }];
const params = { tab: 'overview' as const, from: '2026-09-01', to: '2026-09-24', custom: false, pod: '', fo: '', audience: 'all' as const, tier: '1', kind: 'all', move: '', more: false, rank: 'rate' };
const podParams = { ...params, pod: 'pod' };
const nav: ReportNav = { href: () => '/reports', tasks: (id) => `/tasks?fo=${id}`, Link: ({ href, className, title, children }) => createElement('a', { href, className, title }, children) };
const figures = (n: number) => ({ contacts: 4 * n, contacted: n, contactedBefore: 2 * n, emails: n, calls: n, linkedin: n, replies: n, meetings: n });
const tierData = (kind: 'pod' | 'fo' | null): TierActivity => ({
  tier: 'LEVEL_1', byTier: (['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4'] as const).map((tier, i) => ({ tier, ...figures(i) })),
  groups: kind ? [{ key: kind === 'pod' ? 'pod' : 'fo', label: kind === 'pod' ? 'Pod A' : 'Alyssa Senior', kind, foId: kind === 'fo' ? 'fo' : null, ...figures(1) }, { key: 'none', label: 'No owner', kind, foId: null, ...figures(0) }, { key: 'total', label: 'Everyone', kind: 'total', foId: null, ...figures(1) }] : [],
  groupKind: kind,
  notContacted: [{ id: 'p1', name: 'Jo Bloggs', company: 'Firm', podName: 'Pod A', foName: 'Alyssa Senior', lastContactedAt: new Date('2026-08-01T12:00:00Z') }, { id: 'p2', name: 'Al Stone', company: null, podName: null, foName: null, lastContactedAt: null }],
  notContactedTotal: kind ? 9 : 2,
});
const counts = { up: 1, down: 1, intoTier1: 1, outOfTier1: 0 };
const changeData = (kind: 'pod' | 'fo' | null, previous: boolean): TierChanges => ({
  recordedSince: new Date('2026-08-06T00:00:00Z'),
  changes: [
    { id: 'c1', personId: 'p1', name: 'Jo Bloggs', company: 'Firm', from: 'LEVEL_2', to: 'LEVEL_1', move: 'up', at: new Date('2026-09-10T12:00:00Z'), podName: 'Pod A', foName: 'Alyssa Senior', contactedSince: new Date('2026-09-12T12:00:00Z') },
    { id: 'c2', personId: 'p2', name: 'Al Stone', company: null, from: 'LEVEL_3', to: 'LEVEL_4', move: 'down', at: new Date('2026-09-11T12:00:00Z'), podName: null, foName: null, contactedSince: null },
  ],
  counts,
  previousCounts: previous ? { up: 2, down: 0, intoTier1: 0, outOfTier1: 1 } : null,
  tiers: (['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4'] as const).map((tier, i) => ({ tier, contacts: 10 * i, cameIn: i % 2, wentOut: i ? 0 : 2 })),
  share: { changed: 2, contacts: 60, changedBefore: previous ? 2 : null },
  groups: kind ? [{ key: kind === 'pod' ? 'pod' : 'fo', label: kind === 'pod' ? 'Pod A' : 'Alyssa Senior', kind, foId: kind === 'fo' ? 'fo' : null, ...counts, changed: 2, contacts: 40 }, { key: 'total', label: 'Everyone', kind: 'total', foId: null, ...counts, changed: 2, contacts: 60 }] : [],
  groupKind: kind,
});
const overdue = { byFo: new Map([['fo', { overdue: 3, oldest: '2026-09-20', byChannel: { CALL: 1, EMAIL: 2, LINKEDIN: 0 } }]]), byPod: new Map([['pod', 3]]) };
const running = [
  { id: 'r1', name: 'Late September', podName: 'Pod A', products: ['PHH'], cold: false, paused: false, endDate: '2026-10-01', done: 10, planned: 40, replied: 2, meetings: 1, pace: 0.6 },
  { id: 'r2', name: 'Ahead', podName: 'Pod A', products: [], cold: true, paused: false, endDate: '2026-10-01', done: 30, planned: 40, replied: 0, meetings: 0, pace: 1.2 },
  { id: 'r3', name: 'Open ended', podName: 'Pod B', products: [], cold: false, paused: false, endDate: null, done: 3, planned: 9, replied: 0, meetings: 0, pace: null },
  { id: 'r4', name: 'Held', podName: 'Pod B', products: [], cold: false, paused: true, endDate: '2026-10-01', done: 3, planned: 9, replied: 0, meetings: 0, pace: 0.5 },
];
const callsData = { ...calls(2, 'all'), byOutcome: [{ key: 'voicemail', label: 'Voicemail', count: 3 }, { key: 'connected', label: 'Connected', count: 2 }], bestHours: [{ slot: 10, dials: 6, connects: 2, rate: 0.33 }, { slot: 15, dials: 4, connects: 2, rate: 0.5 }, { slot: 9, dials: 3, connects: 0, rate: 0 }] } as unknown as CallReport;
const page = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const viewPages = [
  ...[nav, null].flatMap((n) => [
    page(createElement(OverviewView, { data: { reports: report(2), previous: report(1), tier1: tierData('pod'), changes: { up: 1, down: 1 }, overdue }, params, podName: null, nav: n, fos })),
    page(createElement(OverviewView, { data: { reports: report(0), previous: report(0), tier1: tierData('fo'), changes: { up: 0, down: 0 }, overdue: { byFo: new Map(), byPod: new Map() } }, params: podParams, podName: 'Pod A', nav: n, fos })),
    page(createElement(TierActivityView, { data: tierData('pod'), params, podName: null, foName: null, periodWords: 'last 2 weeks', nav: n })),
    page(createElement(TierActivityView, { data: tierData('fo'), params: { ...podParams, more: true }, podName: 'Pod A', foName: null, periodWords: 'last 2 weeks', nav: n })),
    page(createElement(TierActivityView, { data: { ...tierData(null), notContacted: [], notContactedTotal: 0 }, params: { ...params, fo: 'fo' }, podName: null, foName: 'Alyssa Senior', periodWords: 'last 2 weeks', nav: n })),
    page(createElement(TierChangesView, { data: changeData('pod', true), params, podName: null, nav: n })),
    page(createElement(TierChangesView, { data: changeData('fo', false), params: { ...podParams, move: '2-1' }, podName: 'Pod A', nav: n })),
    page(createElement(TierChangesView, { data: { ...changeData(null, false), changes: [] }, params: { ...params, fo: 'fo' }, podName: null, nav: n })),
    page(createElement(TeamView, { data: { reports: report(2), previous: report(1), overdue }, params, podName: null, nav: n, fos })),
    page(createElement(TeamView, { data: { reports: report(2), previous: report(1), overdue }, params: podParams, podName: 'Pod A', nav: n, fos })),
    page(createElement(TeamView, { data: { reports: report(0), previous: report(0), overdue }, params: { ...podParams, fo: 'fo' }, podName: 'Pod A', nav: n, fos })),
    page(createElement(CampaignsView, { data: { reports: report(2), running }, params, nav: n })),
    page(createElement(CampaignsView, { data: { reports: report(0), running: [] }, params: { ...params, rank: 'booked' }, nav: n })),
    page(createElement(CallsView, { data: callsData, timezone: 'UTC', nav: n, links: n ? { call: (id: string) => `/calls/${id}`, page: () => '/reports' } : null })),
    page(createElement(CallsView, { data: { ...calls(0, 'crm'), byOutcome: [], bestHours: [] } as unknown as CallReport, timezone: 'UTC', nav: n, links: null })),
  ]),
  page(createElement(TierChangesView, { data: changeData('pod', false), params: { ...params, move: '1-', kind: 'up' }, podName: null, nav, moveFilter: createElement('span', null, 'From To') })),
  page(createElement(ProductsView, { data: { reports: report(2), previous: report(1), interest: [{ product: 'PHH', interested: 40, tier1: 6, contacted: 12, contactedBefore: 9 }, { product: 'TOLLBOOTH', interested: 3, tier1: 0, contacted: 0, contactedBefore: 0 }], discussed: new Map([['PHH', 4]]) } })),
  page(createElement(ProductsView, { data: { reports: report(0), previous: report(0), interest: [], discussed: new Map() } })),
  page(createElement(LinkedInView, { reports: report(2) })),
  page(createElement(LinkedInView, { reports: report(0) })),
  page(createElement(ColdView, { reports: report(2, 'cold') })),
  page(createElement(ColdView, { reports: report(1) })),
];

describe("Reports' tabs, on the page and in the export", () => {
  const usedHere = new Set(viewPages.flatMap((html) => [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/).filter(Boolean))));
  // ColumnChart (charts.tsx) is the one piece the tabs share with the document before them.
  const fromDocument = (cls: string) => cls.startsWith('rp-');
  it('has a style rule for every class the tabs use', () => {
    expect([...usedHere].filter((cls) => !(fromDocument(cls) ? ruleFor(cls).test(REPORT_DOCUMENT_STYLES) : ruleFor(cls).test(REPORT_VIEW_STYLES)))).toEqual([]);
  });
  it('carries no rule the tabs no longer use', () => {
    const heads = REPORT_VIEW_STYLES.split('}').map((rule) => rule.split('{').at(-2) ?? '');
    const selectors = heads.flatMap((head) => [...head.matchAll(/\.([\w-]+)/g)].map((m) => m[1]));
    // Written by the page (the dates' i) and by the export route (its sections and heading).
    const outside = new Set(['rx-tip-left', 'rx-section', 'rx-scope']);
    expect([...new Set(selectors)].filter((cls) => !usedHere.has(cls) && !outside.has(cls))).toEqual([]);
  });
  it('carries every rule into the exported file', () => {
    expect(REPORT_EXPORT_STYLES).toContain(REPORT_VIEW_STYLES);
  });
});
