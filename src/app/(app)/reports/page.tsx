import { redirect } from 'next/navigation';
import { PageFrame } from '@/components/page-frame';
import { requireUser } from '@/lib/auth/current-user';
import { canAttachCalls, canViewReports, toActor } from '@/lib/auth/rbac';
import { addDays, formatLocalDate } from '@/lib/dates';
import { prisma } from '@/lib/db';
import { notePageTime } from '@/lib/page-times';
import { REPORT_DOCUMENT_STYLES, REPORT_VIEW_STYLES } from '@/lib/report-export-styles';
import { REPORT_PERIODS, REPORT_TABS, reportsHref, TABS_WITH_AUDIENCE, type ReportParams } from '@/lib/report-keys';
import { loadAudienceReport, loadCalls, loadCampaigns, loadOverview, loadProducts, loadReportFrame, loadTeam, loadTierChanges, loadTiers, type ReportSearch } from '@/lib/reports-bundle';
import { Notice } from '@/components/ui';
import { ReportBody, ReportLink, ReportNavigation, ReportTabs } from '@/components/reports/report-navigation';
import { ReportFilters, TierMoveFilter } from '@/components/reports/report-filters';
import { CallsView, CampaignsView, ColdView, LinkedInView, OverviewView, ProductsView, TeamView, TierActivityView, TierChangesView, Tip, type ReportNav } from '@/components/reports/report-views';
import { AssignCallRep, AttachCallContact, NewColdContactFromCall } from '@/components/calls/unmatched-controls';

/**
 * Reports (owner, 4 Dec 2026): one question per tab, so each one lands. The filters stay in view and
 * follow you from tab to tab; each tab reads only what it shows. Tier activity and Tier changes are
 * the two the owner asked for by name: how the best contacts are being worked, and who moved tier.
 */
export default async function ReportsPage({ searchParams }: { searchParams: Promise<ReportSearch> }) {
  const started = performance.now();
  const user = await requireUser();
  if (!canViewReports(toActor(user))) redirect('/tasks');
  const sp = await searchParams;
  const frame = await loadReportFrame(user, sp);
  const framed = performance.now();
  const { params, tab, today } = frame;
  const href = (patch: Partial<ReportParams>) => reportsHref(params, patch);
  // Every link in a report goes through Reports' own navigation, which answers the click at once.
  const nav: ReportNav = { href, tasks: (id) => `/tasks?tab=overdue&pod=&fo=${id}`, Link: ReportLink };
  const podName = frame.pods.find((p) => p.id === frame.podId)?.name ?? null;
  const foName = frame.fos.find((f) => f.id === frame.foUserId)?.name ?? null;
  const periods = [
    ...REPORT_PERIODS.map((p) => ({ key: p.key, label: p.label, href: href({ from: addDays(today, 1 - p.days), to: today, custom: false }), active: frame.preset === p.key })),
    { key: 'custom', label: 'Custom', href: href({ custom: true }), active: !frame.preset },
  ];
  const periodWords = frame.preset ? `last ${REPORT_PERIODS.find((p) => p.key === frame.preset)!.label}` : `${formatLocalDate(frame.range.from)} to ${formatLocalDate(frame.range.to)}`;

  let body;
  if (tab === 'overview') body = <OverviewView data={await loadOverview(user, frame)} params={params} podName={podName} nav={nav} fos={frame.fos} />;
  else if (tab === 'tiers') body = <TierActivityView data={await loadTiers(frame, params.tier, params.more)} params={params} podName={podName} foName={foName} periodWords={periodWords} nav={nav} />;
  else if (tab === 'tier-changes') body = <TierChangesView data={await loadTierChanges(frame)} params={params} podName={podName} nav={nav} moveFilter={<TierMoveFilter params={params} />} />;
  else if (tab === 'team') body = <TeamView data={await loadTeam(user, frame)} params={params} podName={podName} nav={nav} fos={frame.fos} />;
  else if (tab === 'campaigns') body = <CampaignsView data={await loadCampaigns(user, frame)} params={params} nav={nav} />;
  else if (tab === 'products') body = <ProductsView data={await loadProducts(user, frame)} />;
  else if (tab === 'linkedin') body = <LinkedInView reports={await loadAudienceReport(user, frame, 'all')} />;
  else if (tab === 'cold') body = <ColdView reports={await loadAudienceReport(user, frame, 'cold')} />;
  else {
    const mayAttach = canAttachCalls(toActor(user));
    const [calls, reps] = await Promise.all([
      loadCalls(frame, { page: Number(sp.page) || 1, unmatchedPage: Number(sp.upage) || 1 }),
      // B127: a call is given only to an active sales rep.
      mayAttach ? prisma.user.findMany({ where: { active: true, role: { in: ['JUNIOR_FO', 'SENIOR_FO', 'SALES_LEADER', 'POD_MANAGER'] } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }) : Promise.resolve([]),
    ]);
    const page = (patch: { page?: number; upage?: number }) => `${href({})}${patch.page ? `&page=${patch.page}` : ''}${patch.upage ? `&upage=${patch.upage}` : ''}`;
    body = <CallsView data={calls} timezone={user.timezone} nav={nav} links={{ call: (id) => `/calls/${id}`, page }}
      unmatchedControls={mayAttach ? (c) => ({
        rep: <AssignCallRep callId={c.id} reps={reps} />,
        contact: <div className="space-y-1"><AttachCallContact callId={c.id} candidates={(c.candidates as { kind: string; id: string; name: string }[] | null) ?? []} /><NewColdContactFromCall callId={c.id} /></div>,
      }) : null} />;
  }

  // How long the tab took on the server, for /api/health/timings (owner, 4 Dec 2026: Reports felt slow).
  notePageTime(`reports:${tab}`, { frame: framed - started, figures: performance.now() - framed });

  return (
    <PageFrame className="space-y-4 px-6 pb-8 pt-2"><ReportNavigation>
      <style dangerouslySetInnerHTML={{ __html: REPORT_DOCUMENT_STYLES + REPORT_VIEW_STYLES }} />
      <ReportFilters params={params} periods={periods} pods={frame.pods} fos={frame.fos} showTier={tab === 'tiers'} showAudience={TABS_WITH_AUDIENCE.includes(tab)} />
      {frame.range.error ? <Notice tone="error">{frame.range.error}</Notice> : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="-mx-1 min-w-0 [&>div]:!p-0"><ReportTabs current={tab} tabs={REPORT_TABS.map((t) => ({ key: t.key, label: t.label, href: href({ tab: t.key, more: false }) }))} /></div>
        <span className="rx-tip-left ml-auto inline-flex items-center whitespace-nowrap text-[12.5px] text-ink-500">{formatLocalDate(frame.range.from)} to {formatLocalDate(frame.range.to)}<Tip label="the dates">Each figure is set against the period before: {formatLocalDate(frame.previousRange.from)} to {formatLocalDate(frame.previousRange.to)}.</Tip></span>
        <a href={reportsHref(params, {}, '/reports/export')} target="_blank" rel="noreferrer" data-teach="export-report" className="btn-secondary">Export report</a>
      </div>
      <ReportBody>{body}</ReportBody>
    </ReportNavigation></PageFrame>
  );
}
