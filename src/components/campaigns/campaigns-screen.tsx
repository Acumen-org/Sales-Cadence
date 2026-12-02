import Link from 'next/link';
import { filterParam, sectionDefaults } from '@/lib/default-filters';
import { barColour } from '@/lib/bar-colour';
import { formatLocalDate, todayIn, diffDays } from '@/lib/dates';
import type { SessionUser } from '@/lib/auth/current-user';
import { canCreateCampaign, canApproveCampaign, needsPod, visiblePodIds } from '@/lib/auth/rbac';
import { listCampaigns, type CampaignSummary } from '@/lib/campaigns-query';
import { prisma } from '@/lib/db';
import { defaultTwentySchema } from '@/lib/twenty/twenty-schema';
import { optionLabel } from '@/lib/twenty/labels';
import { approveCampaignAction, rejectCampaignAction } from '@/lib/actions/campaigns';
import { ActionButton } from '@/components/action-form';
import { CampaignsToolbar } from '@/components/campaigns/campaigns-toolbar';
import { IconCampaigns, IconPlus } from '@/components/icons';
import { Badge, Count, Empty, EmptyState, Surface, Tabs, Toolbar, ViewHeader } from '@/components/ui';
import { campaignStatusLabel } from '@/lib/campaign-status';
import { declineCampaignConfirm } from '@/lib/confirms';

/**
 * Three lists, because they are three different things. Upcoming is a plan with an audience and
 * a capacity; Active is work in progress with a day count and touches done; Finished is a result.
 * Active opens first, Upcoming when nothing is active.
 *
 * One screen for both kinds (cold outreach PLAN 4.4, B134, B200): Campaigns lists CRM campaigns, and
 * Cold outreach > Campaigns is the same screen with `audience='SANDBOX'`, inside the section's page.
 */
type Tab = 'upcoming' | 'active' | 'finished';
const TAB_OF: Record<string, Tab> = { DRAFT: 'upcoming', PENDING_APPROVAL: 'upcoming', SCHEDULED: 'upcoming', ACTIVE: 'active', PAUSED: 'active', STOPPED: 'finished', COMPLETED: 'finished' };
export type CampaignsSearch = { tab?: string; view?: string; q?: string; pod?: string; sequence?: string; product?: string; fo?: string; from?: string; to?: string };

export type CampaignsScreenProps = {
  user: SessionUser;
  sp: CampaignsSearch;
  audience: 'CRM' | 'SANDBOX';
  title: string;
  /** Where the screen lives, and the parameters its address always carries (Cold outreach's tab=campaigns). */
  base: string;
  fixed?: Record<string, string>;
  /** The parameter for Upcoming / Active / Finished: `tab` on Campaigns, `view` inside Cold outreach. */
  tabParam?: 'tab' | 'view';
  newHref: string;
  /** Open on the reader's own pod, as Tasks does (owner, 10 Nov 2026); everyone, juniors too, sees all of the pod's campaigns (owner, 12 Nov 2026). */
  defaultScope?: boolean;
};

export async function CampaignsScreen({ user, sp, audience, title, base, fixed = {}, tabParam = 'tab', newHref, defaultScope = false }: CampaignsScreenProps) {
  // An absent pod means the reader's own; an empty one means All (src/lib/default-filters.ts). The FO filter starts empty.
  const defaults = defaultScope ? await sectionDefaults(user) : null;
  const podId = defaults ? filterParam(sp.pod, defaults.podId) : sp.pod || null;
  const foId = sp.fo || null;
  const today = todayIn(user.timezone);
  const visible = visiblePodIds(user);
  const values = defaultTwentySchema.personValues;
  const product = sp.product && (values.productInterest as readonly string[]).includes(sp.product) ? sp.product : '';
  const cold = audience === 'SANDBOX';
  const [all, pods, sequences] = await Promise.all([
    listCampaigns(user, { audience, q: sp.q ?? '', podId, sequenceId: sp.sequence || null, product: product || null, foUserId: foId, from: sp.from || null, to: sp.to || null }),
    prisma.pod.findMany({ where: { archived: false, ...(visible === null ? {} : { id: { in: visible } }) }, orderBy: { name: 'asc' }, include: { users: { include: { user: { select: { id: true, name: true, active: true, role: true } } } } } }),
    prisma.sequence.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
  ]);
  const fos = [...new Map(pods.flatMap((p) => p.users.filter((u) => u.user.active && needsPod(u.user.role)).map((u) => [u.user.id, { id: u.user.id, name: u.user.name }] as const))).values()].sort((a, b) => a.name.localeCompare(b.name));
  const byTab: Record<Tab, CampaignSummary[]> = { upcoming: [], active: [], finished: [] };
  for (const c of all) byTab[TAB_OF[c.status] ?? 'finished'].push(c);
  const asked = sp[tabParam];
  const requested = asked === 'upcoming' || asked === 'active' || asked === 'finished' ? asked : null;
  // R14: with no tab asked for, open the first that holds a match, so a search for a finished campaign shows it.
  const tab: Tab = requested ?? (byTab.active.length ? 'active' : byTab.upcoming.length ? 'upcoming' : byTab.finished.length ? 'finished' : 'upcoming');
  const rows = byTab[tab];
  const query = new URLSearchParams(fixed);
  for (const [k, v] of Object.entries({ q: sp.q, pod: podId, sequence: sp.sequence, product, fo: foId, from: sp.from, to: sp.to })) if (v) query.set(k, v);
  if (defaults) query.set('pod', podId ?? '');
  const tabHref = (t: Tab) => { const p = new URLSearchParams(query); p.set(tabParam, t); return `${base}?${p.toString()}`; };
  const filtered = Boolean(sp.q || podId || sp.sequence || product || foId || sp.from || sp.to);
  const newButton = canCreateCampaign(user) ? <Link href={newHref} className="btn-primary"><IconPlus size={14} />New campaign</Link> : null;

  return (
    <Surface flush>
      <ViewHeader title={title} actions={newButton} />
      <Tabs inset={false} current={tab} tabs={[
        { key: 'upcoming', label: 'Upcoming', href: tabHref('upcoming'), count: byTab.upcoming.length },
        { key: 'active', label: 'Active', href: tabHref('active'), count: byTab.active.length },
        { key: 'finished', label: 'Finished', href: tabHref('finished'), count: byTab.finished.length },
      ]} />
      <Toolbar className="pt-3">
        <CampaignsToolbar q={sp.q ?? ''} pods={pods.map((p) => ({ id: p.id, name: p.name }))} sequences={sequences} fos={fos} products={[...values.productInterest]} pod={podId ?? ''} sequence={sp.sequence ?? ''} fo={foId ?? ''} product={product} from={sp.from ?? ''} to={sp.to ?? ''} explicitAll={Boolean(defaults)} />
      </Toolbar>
      {!rows.length ? (
        <EmptyState icon={<IconCampaigns size={22} />} title={filtered ? 'No campaigns match' : !byTab.upcoming.length && !byTab.active.length && !byTab.finished.length ? (cold ? 'No cold campaigns yet' : 'No campaigns yet') : tab === 'upcoming' ? 'Nothing scheduled' : tab === 'active' ? 'Nothing running' : 'Nothing finished yet'} action={!filtered && newButton ? newButton : undefined} />
      ) : tab === 'upcoming' ? (
        <div key="upcoming" className="overflow-x-auto"><table className="table table-dense w-full table-fixed">
          <colgroup>{['24%', '12%', '15%', '13%', '12%', '9%', '15%'].map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
          <thead><tr><th>Campaign</th><th>Pod</th><th>Outreach</th><th>Starts</th><th>Runs until</th><th className="num">{cold ? 'Contacts' : 'People'}</th><th>State</th></tr></thead>
          <tbody>{rows.map((c) => {
            const daysUntil = diffDays(today, c.startDate);
            return <tr key={c.id}>
              <td><Link href={'/campaigns/' + c.id} title={c.name} className="block truncate text-[13px] font-medium text-ink-900 hover:text-brand-700">{c.name}</Link>{c.productInterest.length ? <div className="truncate text-[12px] text-ink-500">{c.productInterest.map(optionLabel).join(', ')}</div> : null}</td>
              <td className="truncate text-[12.5px]">{c.podName}</td>
              <td className="truncate text-[12.5px]"><Link href={'/campaigns/' + c.id} className="hover:text-brand-700">{c.sequenceName}</Link></td>
              <td className="text-[12.5px]"><div className="text-ink-900">{formatLocalDate(c.startDate)}</div><div className="text-[12px] text-ink-500">{daysUntil === 0 ? 'today' : daysUntil < 0 ? (cold && c.status === 'SCHEDULED' ? 'date passed: starts today' : 'date passed') : daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days`}</div></td>
              <td className="text-[12.5px]">{c.endDate ? formatLocalDate(c.endDate) : <Empty />}</td>
              <td className="num"><Count value={c.audience} /></td>
              <td>{c.status === 'PENDING_APPROVAL' ? (canApproveCampaign(user, c.podId) ? c.calendarPlan ? <Link className="btn-primary btn-sm" href={`/campaigns/${c.id}/edit`}>Review</Link> : <span className="flex flex-wrap gap-1.5"><ActionButton action={approveCampaignAction} payload={{ campaignId: c.id }} className="btn-primary btn-sm">Approve</ActionButton><ActionButton action={rejectCampaignAction} payload={{ campaignId: c.id }} className="btn-ghost btn-sm" confirm={declineCampaignConfirm(c.name)}>Decline</ActionButton></span> : <Badge tone="amber">Awaiting approval</Badge>) : <Badge tone={c.status === 'DRAFT' ? 'gray' : 'purple'}>{campaignStatusLabel(c.status)}</Badge>}</td>
            </tr>;
          })}</tbody>
        </table></div>
      ) : tab === 'active' ? (
        <div key="active" className="overflow-x-auto"><table className="table table-dense w-full table-fixed">
          <colgroup>{['25%', '10%', '17%', '11%', '9%', '8%', '9%', '11%'].map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
          <thead><tr><th>Campaign</th><th>Pod</th><th>Progress</th><th>Touches</th><th className="num">{cold ? 'Contacts' : 'People'}</th><th className="num">Replied</th><th className="num">Meetings</th><th>State</th></tr></thead>
          <tbody>{rows.map((c) => {
            const total = c.endDate ? diffDays(c.startDate, c.endDate) + 1 : null;
            const day = Math.max(1, diffDays(c.startDate, today) + 1);
            const pct = total ? Math.min(100, Math.round((Math.min(day, total) / total) * 100)) : null;
            const touchesTotal = c.touches.planned;
            return <tr key={c.id}>
              <td><Link href={'/campaigns/' + c.id} title={c.name} className="block truncate text-[13px] font-medium text-ink-900 hover:text-brand-700">{c.name}</Link><div className="truncate text-[12px] text-ink-500">{c.sequenceName}</div></td>
              <td className="truncate text-[12.5px]">{c.podName}</td>
              <td className="text-[12px]">{total ? <><div className="flex flex-wrap items-baseline justify-between gap-x-2 text-ink-700"><span className="whitespace-nowrap">Day <span className="tabular-nums">{Math.min(day, total)}</span> of <span className="tabular-nums">{total}</span></span><span className="whitespace-nowrap text-ink-500">{c.endDate ? (day > total ? `ran over ${formatLocalDate(c.endDate)}` : `ends ${formatLocalDate(c.endDate)}`) : null}</span></div><div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-100"><div className={`h-full rounded-full ${day > total ? 'bg-amber-500' : ''}`} style={{ width: `${pct}%`, background: day > total ? undefined : barColour((pct ?? 0) / 100) }} /></div></> : <span className="text-ink-500">Started {formatLocalDate(c.startDate)}</span>}</td>
              <td className="text-[12.5px] tabular-nums text-ink-700">{touchesTotal ? <><span className="text-ink-900">{c.touches.done.toLocaleString('en-US')}</span> of {touchesTotal.toLocaleString('en-US')}</> : <Empty />}</td>
              <td className="num"><Count value={c.counts.total} /></td>
              <td className="num"><Count value={c.counts.replied} /></td>
              <td className="num"><Count value={c.counts.meeting} /></td>
              <td><Badge tone={c.status === 'PAUSED' ? 'amber' : 'green'}>{campaignStatusLabel(c.status)}</Badge></td>
            </tr>;
          })}</tbody>
        </table></div>
      ) : (
        <div key="finished" className="overflow-x-auto"><table className="table table-dense w-full table-fixed">
          <colgroup>{['24%', '12%', '18%', '10%', '9%', '9%', '8%', '10%'].map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
          <thead><tr><th>Campaign</th><th>Pod</th><th>Ran</th><th className="num">{cold ? 'Contacts' : 'People'}</th><th className="num">Replied</th><th className="num">Meetings</th><th className="num">Reply rate</th><th>Outcome</th></tr></thead>
          <tbody>{rows.map((c) => <tr key={c.id}>
            <td><Link href={'/campaigns/' + c.id} title={c.name} className="block truncate text-[13px] font-medium text-ink-900 hover:text-brand-700">{c.name}</Link><div className="truncate text-[12px] text-ink-500">{c.sequenceName}</div></td>
            <td className="truncate text-[12.5px]">{c.podName}</td>
            <td className="text-[12.5px] text-ink-700">{formatLocalDate(c.startDate)}{c.endDate ? <> → {formatLocalDate(c.endDate)}</> : null}</td>
            <td className="num"><Count value={c.counts.total} /></td>
            <td className="num"><Count value={c.counts.replied} /></td>
            <td className="num"><Count value={c.counts.meeting} /></td>
            <td className="num">{c.counts.total ? `${Math.round(c.replyRate * 100)}%` : <Empty />}</td>
            <td><Badge tone="gray">{campaignStatusLabel(c.status)}</Badge></td>
          </tr>)}</tbody>
        </table></div>
      )}
    </Surface>
  );
}
