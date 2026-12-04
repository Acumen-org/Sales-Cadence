import { hasAiAnalysis } from '@/lib/meetings/analysis';
import { PageFrame } from '@/components/page-frame';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { optionLabel } from '@/lib/twenty/labels';
import type { Prisma } from '@prisma/client';
import { requireUser, toActor } from '@/lib/auth/current-user';
import { meetingsTabCounts } from '@/lib/meetings/approval';
import { MeetingsTabs } from '@/components/meetings/meetings-tabs';
import { ScoreboardPanel } from '@/components/meetings/scoreboard';
import { scoreboard } from '@/lib/meetings/scoreboard';
import { NUMBERING_STARTS_WORDS } from '@/lib/meetings/numbering';
import { MeetingNumberWord } from '@/components/meetings/meeting-number-word';
import { InfoTip } from '@/components/info-tip';
import { canCreateMeeting, ROLES_NEEDING_POD } from '@/lib/auth/rbac';
import { COUNTED_WHERE } from '@/lib/meetings/counted';
import { attendeeIsExternal, meetingReadWhere } from '@/lib/meetings-query';
import { getSettings } from '@/lib/settings';
import { prisma } from '@/lib/db';
import { addDays, formatLocalDate, isLocalDate, startOfLocalDay } from '@/lib/dates';
import { meetingDay } from '@/lib/meetings/day';
import { PRODUCTS } from '@/lib/workspace';
import { MeetingsToolbar } from '@/components/meetings/meetings-toolbar';
import { PillList } from '@/components/pill-list';
import { FavouriteButton } from '@/components/meetings/favourite-button';
import { platformLabel } from '@/lib/meetings/providers';
import { IconCalendar, IconPlus } from '@/components/icons';
import { Badge, Empty, EmptyState, IdentityCell, Notice, PersonName, Surface, Toolbar, ViewHeader } from '@/components/ui';

const PAGE_SIZE = 50;

export default async function MeetingsPage({ searchParams }: { searchParams: Promise<{ page?: string; who?: string; product?: string; from?: string; to?: string; fav?: string; booked?: string; counted?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const page = Math.max(1, Number.parseInt(sp.page ?? '1', 10) || 1);
  const who = (sp.who ?? '').trim().slice(0, 120);
  const product = (PRODUCTS as readonly string[]).includes(sp.product ?? '') ? sp.product! : '';
  const from = isLocalDate(sp.from) ? sp.from! : '';
  const to = isLocalDate(sp.to) ? sp.to! : '';
  const favourites = sp.fav === '1';
  // The same people the scoreboard scores, so a name on it always opens their meetings.
  const fos = await prisma.user.findMany({ where: { active: true, roleAssigned: true, role: { in: ROLES_NEEDING_POD } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const booked = fos.some((f) => f.id === sp.booked) ? sp.booked! : '';

  const readable = await meetingReadWhere(user);
  const filters: Prisma.MeetingWhereInput[] = [readable];
  // Every word must be found somewhere: the title, the account, or an attendee by the name they
  // were typed with, their address, or the CRM record they were picked from.
  for (const term of who.split(/\s+/).filter(Boolean)) {
    const has = { contains: term, mode: 'insensitive' as const };
    filters.push({ OR: [
      { title: has },
      { companyName: has },
      { attendees: { some: { OR: [{ name: has }, { email: has }, { person: { OR: [{ firstName: has }, { lastName: has }, { companyName: has }] } }] } } },
    ] });
  }
  if (product) filters.push({ products: { has: product } });
  if (from) filters.push({ occurredAt: { gte: startOfLocalDay(from, user.timezone) } });
  if (to) filters.push({ occurredAt: { lt: startOfLocalDay(addDays(to, 1), user.timezone) } });
  if (favourites) filters.push({ favourites: { some: { userId: user.id } } });
  if (booked) filters.push({ bookedById: booked });
  // From the scoreboard (owner, 22 Nov 2026): only the meetings that count, so the list matches its number.
  const counted = sp.counted === '1';
  if (counted) filters.push(COUNTED_WHERE);
  const where: Prisma.MeetingWhereInput = { AND: filters };
  const filtered = Boolean(who || product || from || to || favourites || booked || counted);

  // The scoreboard heads the first page of every meeting (owner, 21 Nov 2026), not a search.
  const [{ rules }, tabCounts, board] = await Promise.all([getSettings(), meetingsTabCounts(toActor(user)), page === 1 && !filtered ? scoreboard(toActor(user)) : null]);
  const externalCount = (attendees: { email: string | null; external: boolean; userId: string | null }[]) => attendees.filter((a) => attendeeIsExternal(a, rules.internalDomains)).length;
  const [meetings, total] = await Promise.all([
    prisma.meeting.findMany({
      where,
      // A meeting has a day, not a time, so a day's meetings tie: the newest saved first, then the id,
      // so no meeting repeats or goes missing between pages.
      orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        title: true,
        provider: true,
        sourceUrl: true,
        occurredAt: true,
        companyName: true,
        companyId: true,
        products: true,
        meetingNumber: true,
        transcript: true,
        approval: true,
        createdBy: { select: { name: true } },
        bookedBy: { select: { name: true } },
        analysisStatus: true,
        analysis: true,
        analysisModel: true,
        _count: { select: { attendees: true } },
        attendees: { select: { email: true, external: true, userId: true, prospect: true } },
        favourites: { where: { userId: user.id }, select: { userId: true } },
      },
    }),
    prisma.meeting.count({ where }),
  ]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const pageHref = (n: number) => {
    const p = new URLSearchParams();
    if (who) p.set('who', who);
    if (product) p.set('product', product);
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    if (favourites) p.set('fav', '1');
    if (booked) p.set('booked', booked);
    if (counted) p.set('counted', '1');
    p.set('page', String(n));
    return `/meetings?${p.toString()}`;
  };
  // A page past the end (an old link, fewer meetings now) opens the last page that has any.
  if (page > pages) redirect(pageHref(pages));

  return (
    <PageFrame className="space-y-3 px-6 pb-8 pt-2">
      {board ? <ScoreboardPanel s={board} now={Date.now()} /> : null}
      <Surface flush>
        <ViewHeader
          title="Meetings"
          caret
          meta={`${total} meeting${total === 1 ? '' : 's'}`}
          actions={
            <>
              {canCreateMeeting(user) && <Link href="/meetings/new" className="btn-primary">
                <IconPlus size={14} /> Add meeting
              </Link>}
            </>
          }
        />
        <div className="mb-3"><MeetingsTabs current="all" counts={tabCounts} /></div>
        <Toolbar>
          <MeetingsToolbar who={who} product={product} from={from} to={to} favourites={favourites} products={PRODUCTS} booked={booked} fos={fos} />
        </Toolbar>
        {counted ? (
          <div className="px-4 pb-3">
            <Notice tone="info">
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>Showing the meetings that count on the scoreboard{booked ? ` for ${fos.find((f) => f.id === booked)?.name ?? 'this FO'}` : ''}{from && to ? `, ${formatLocalDate(from, 'short')} to ${formatLocalDate(to, 'short')}` : ''}: approved or recorded. Meetings waiting for approval are left out.</span>
                <Link href={pageHref(1).replace('counted=1&', '').replace('&counted=1', '')} className="font-medium underline underline-offset-2">Show all their meetings</Link>
              </span>
            </Notice>
          </div>
        ) : null}

        {meetings.length === 0 ? (
          <EmptyState
            icon={<IconCalendar size={20} />}
            title={filtered ? 'No meetings match' : 'No meetings yet'}
            hint={filtered ? 'Change the search or the filters to see more.' : canCreateMeeting(user) ? 'Press Add meeting, say who was there, and paste the recording link if there is one.' : undefined}
            action={
              canCreateMeeting(user) && <Link href="/meetings/new" className="btn-primary">
                <IconPlus size={15} /> Add meeting
              </Link>
            }
          />
        ) : (
          <div className="min-w-0">
            <table className="table table-dense table-meetings w-full table-fixed">
              <colgroup><col className="w-10" /><col style={{width:'22%'}} /><col style={{width:'11%'}} /><col style={{width:'11%'}} /><col style={{width:'14%'}} /><col style={{width:'9%'}} /><col style={{width:'10%'}} /><col style={{width:'10%'}} /><col style={{width:'9%'}} /></colgroup>
              <thead>
                <tr>
                  <th aria-label="Favourite" />
                  <th>Meeting</th>
                  <th>Date</th>
                  <th><span className="inline-flex items-center">Number<InfoTip title="Meeting number">Which meeting this is with the prospect: the first, the 2nd, and so on. Meetings before {NUMBERING_STARTS_WORDS} are not counted, and one waiting for approval gets its number once it is approved.</InfoTip></span></th>
                  <th>Account</th>
                  <th>Products</th>
                  <th>Attendees</th>
                  <th>Content</th>
                  <th>Booked by</th>
                </tr>
              </thead>
              <tbody>
                {meetings.map((m) => (
                  <tr key={m.id}>
                    <td data-label="Favourite" className="!pr-0"><FavouriteButton meetingId={m.id} favourite={m.favourites.length > 0} compact /></td>
                    <td data-label="Meeting">
                      <IdentityCell name={m.title} href={`/meetings/${m.id}`} sub={m.approval === 'WAITING' ? <span className="flex flex-wrap items-center gap-1.5">{platformLabel(m.provider, m.sourceUrl)}<Badge tone="amber">Waiting for approval</Badge></span> : platformLabel(m.provider, m.sourceUrl)} />
                    </td>
                    <td data-label="When" className="text-[12.5px]"><time className="block font-medium text-ink-900">{formatLocalDate(meetingDay(m.occurredAt), 'long')}</time></td>
                    {/* Its own column (owner, 4 Dec 2026: under the date, "2nd meeting" could not be seen). */}
                    <td data-label="Number" className="[&_.badge]:whitespace-normal">{m.meetingNumber ? <MeetingNumberWord n={m.meetingNumber} /> : m.approval === 'WAITING' ? <Badge tone="gray">Once approved</Badge> : m.attendees.some((a) => a.prospect) ? <span title={`Before ${NUMBERING_STARTS_WORDS}, not counted`}><Badge tone="gray">Not counted</Badge></span> : <span title="No prospect on this meeting, so it has no number"><Badge tone="amber">No prospect</Badge></span>}</td>
                    <td data-label="Account" className="break-words text-[12.5px]">
                      {m.companyId ? (
                        <Link href={`/accounts/${m.companyId}`} className="text-brand-700 hover:underline">
                          {m.companyName}
                        </Link>
                      ) : (
                        m.companyName ?? <Empty />
                      )}
                    </td>
                    <td data-label="Products" className="text-[12.5px]"><PillList max={1} noun="products" items={m.products.map(p => ({ label: optionLabel(p), node: <span className="block truncate text-[12.5px] text-ink-800">{optionLabel(p)}</span> }))} /></td>
                    <td data-label="Attendees" className="text-[12.5px]">
                      <div className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="font-medium tabular-nums text-ink-900">{m._count.attendees}</span>
                        {externalCount(m.attendees) ? <span className="text-[12.5px] text-ink-600">{externalCount(m.attendees)} external</span> : null}
                      </div>
                    </td>
                    <td data-label="Content"><div className="flex flex-wrap gap-1">{m.transcript ? <Badge tone="blue">Transcript</Badge> : null}{hasAiAnalysis(m.analysis, m.analysisModel, m.analysisStatus) ? <Badge tone="green">Analysis</Badge> : null}{!m.transcript && !hasAiAnalysis(m.analysis, m.analysisModel, m.analysisStatus) ? <Empty /> : null}</div></td>
                    <td data-label="Booked by" className="break-words text-[12.5px]">{m.bookedBy?.name ? <PersonName name={m.bookedBy.name} size={18} /> : <Empty />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Surface>

      {pages > 1 ? (
        <div className="flex items-center justify-between text-[13px] text-ink-500">
          <span>
            Page <span className="font-medium text-ink-900">{page}</span> of <span className="font-medium text-ink-900">{pages}</span>
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Link href={pageHref(page - 1)} className="btn-secondary btn-sm">
                Previous
              </Link>
            ) : null}
            {page < pages ? (
              <Link href={pageHref(page + 1)} className="btn-secondary btn-sm">
                Next
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </PageFrame>
  );
}
