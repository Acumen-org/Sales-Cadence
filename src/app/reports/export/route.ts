import { NextResponse } from 'next/server';
import { prerender } from 'react-dom/static';
import { createElement, Fragment, type ReactNode } from 'react';
import { getCurrentUser } from '@/lib/auth/current-user';
import { canViewReports, toActor } from '@/lib/auth/rbac';
import { loadAudienceReport, loadCalls, loadCampaigns, loadOverview, loadProducts, loadReportFrame, loadTeam, loadTierChanges, loadTiers } from '@/lib/reports-bundle';
import { ReportDocument } from '@/components/reports/report-document';
import { CallsDocument } from '@/components/reports/calls-report';
import { CampaignsView, ColdView, LinkedInView, OverviewView, ProductsView, TeamView, TierActivityView, TierChangesView } from '@/components/reports/report-views';
import { REPORT_AUDIENCES } from '@/lib/reports-query';
import { REPORT_EXPORT_STYLES as STYLES } from '@/lib/report-export-styles';
import { workspaceTimezone } from '@/lib/workspace';
import { formatLocalDate } from '@/lib/dates';
import { REPORT_PERIODS } from '@/lib/report-keys';

export const dynamic = 'force-dynamic';

/**
 * The report as one file (owner, 4 Dec 2026: "Export stays: one file with every tab, for the period
 * and filters chosen"): every tab of the Reports page in order, then every figure the page used to
 * show (the CRM, Cold and "in both" lines, the channel table) and every call of the period. Its
 * styles inside, no scripts, so it opens anywhere, prints to PDF and can be sent on. Same roles as
 * Reports.
 */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  const url = new URL(request.url);
  // R22: an ended session goes to sign-in and back to the same Reports view, never a bare line of text.
  if (!user) return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(`/reports${url.search}`)}`, url), 303);
  if (!canViewReports(toActor(user))) return new NextResponse('Reports are not available to this role.', { status: 403 });
  const sp = Object.fromEntries(url.searchParams);
  // The figures that follow a choice of outreach are read for the one the address names.
  const frame = await loadReportFrame(user, { ...sp, tab: 'overview' });
  const { params } = frame;
  const podName = frame.pods.find((p) => p.id === frame.podId)?.name ?? null;
  const foName = frame.fos.find((f) => f.id === frame.foUserId)?.name ?? null;
  const tz = workspaceTimezone();
  const periodWords = frame.preset ? `last ${REPORT_PERIODS.find((p) => p.key === frame.preset)!.label}` : `${formatLocalDate(frame.range.from)} to ${formatLocalDate(frame.range.to)}`;
  const [overview, tiers, changes, team, campaigns, products, linkedin, cold, calls] = await Promise.all([
    loadOverview(user, frame), loadTiers(frame, params.tier, true), loadTierChanges(frame), loadTeam(user, frame), loadCampaigns(user, frame), loadProducts(user, frame),
    loadAudienceReport(user, frame, 'all'), loadAudienceReport(user, frame, 'cold'), loadCalls(frame, { allRows: true }),
  ]);
  const section = (title: string, body: ReactNode) => createElement('section', { className: 'rx-section', key: title }, createElement('h2', null, title), body);
  const { prelude } = await prerender(createElement(Fragment, null,
    section('Overview', createElement(OverviewView, { data: overview, params, podName, nav: null, fos: frame.fos })),
    section('Tier activity', createElement(TierActivityView, { data: tiers, params: { ...params, more: true }, podName, foName, periodWords, nav: null })),
    section('Tier changes', createElement(TierChangesView, { data: changes, params: { ...params, kind: 'all', move: '', more: true }, podName, nav: null })),
    section('Team', createElement(TeamView, { data: team, params, podName, nav: null, fos: frame.fos })),
    section('Campaigns', createElement(CampaignsView, { data: campaigns, params, nav: null })),
    section('Products', createElement(ProductsView, { data: products })),
    section('LinkedIn', createElement(LinkedInView, { reports: linkedin })),
    section('Cold outreach', createElement(ColdView, { reports: cold })),
    section('Calls', createElement(CallsDocument, { data: calls, timezone: tz, compared: frame.previousRange })),
    section('Every figure', createElement(ReportDocument, { reports: overview.reports, previous: overview.previous, range: { from: frame.range.from, to: frame.range.to }, compared: frame.previousRange, scope: frame.scope, campaigns: [], generatedBy: user.name, generatedAt: new Date(), timezone: tz })),
  ));
  const body = await new Response(prelude).text();
  const audience = REPORT_AUDIENCES.find((a) => a.key === frame.audience)!.label;
  const title = `Cadence report, ${audience}, ${formatLocalDate(frame.range.from, 'year')} to ${formatLocalDate(frame.range.to, 'year')}`;
  const esc = (v: string) => v.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${STYLES}</style></head><body><h1>${title}</h1><p class="rx-scope">${esc([podName ?? 'All pods', foName].filter(Boolean).join(' · '))}</p>${body}</body></html>`;
  const file = `cadence-report-${frame.audience === 'all' ? 'all-outreach' : frame.audience === 'crm' ? 'crm' : 'cold-outreach'}-${frame.range.from}-to-${frame.range.to}.html`;
  return new NextResponse(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-disposition': `inline; filename="${file}"`, 'cache-control': 'no-store' } });
}
