import Link from 'next/link';
import { Suspense } from 'react';
import { LogoThenShape } from '@/components/cadence-loader';
import { filterParam, sectionDefaults } from '@/lib/default-filters';
import { requireUser } from '@/lib/auth/current-user';
import { isJuniorFo, visiblePodIds } from '@/lib/auth/rbac';
import { prisma } from '@/lib/db';
import { ACTIVITY_KINDS, KIND_LABELS, listActivity, parseActivityAudience, type ActivityKind } from '@/lib/activity-query';
import { formatInstant, formatLocalDate, toLocalDate, todayIn } from '@/lib/dates';
import { reportingRange, reportingTimezone } from '@/lib/reports-query';
import { ActivityToolbar } from '@/components/activity/activity-toolbar';
import { ActionIcon } from '@/components/icons';
import { Badge, DataValue, EmptyState, EventDetail, Notice, PersonName, Surface, Toolbar, ViewHeader } from '@/components/ui';

type Search = { actor?: string; pod?: string; channel?: string; kind?: string; q?: string; before?: string; from?: string; to?: string; audience?: string };

/**
 * The page's content sits inside its own Suspense boundary, for hydration rather than loading.
 * Without one the page hydrates as part of the root, and when its slice of the streamed payload
 * has not arrived by the time React reaches it, hydration suspends at the page's root element and
 * resumes one level off - React error 418, and the whole document re-rendered on the client. It
 * happened about once in ten loads of this page, the largest in the app, on a slow machine.
 * Inside a boundary the page re-enters hydration through its own markers. The boundary is here
 * and not in the layout or a loading file: around the router's children it breaks the router's
 * lazy segment fetch in this Next version, and client navigations hang.
 */
export default function ActivityPage(props: { searchParams: Promise<Search> }) {
  return (
    <Suspense fallback={<div className="space-y-4 px-6 pb-8 pt-2"><LogoThenShape><div className="surface h-[52vh]" /></LogoThenShape></div>}>
      <ActivityContent {...props} />
    </Suspense>
  );
}

async function ActivityContent({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const kinds = (sp.kind ?? '').split(',').map((kind) => kind.trim()).filter((kind): kind is ActivityKind => (ACTIVITY_KINDS as readonly string[]).includes(kind));
  const channel = ['EMAIL', 'CALL', 'LINKEDIN'].includes(sp.channel ?? '') ? sp.channel as 'EMAIL' | 'CALL' | 'LINKEDIN' : null;
  const before = sp.before?.trim() || null;
  const q = (sp.q ?? '').trim().slice(0, 200);
  const audience = parseActivityAudience(sp.audience);
  const defaults = await sectionDefaults(user);
  const actorId = filterParam(sp.actor, defaults.foUserId);
  const podId = filterParam(sp.pod, defaults.podId);
  const today = todayIn(reportingTimezone());
  const range = reportingRange(sp.from, sp.to, today, 7);
  const defaultRange = reportingRange(undefined, undefined, today, 7);
  const visiblePods = visiblePodIds(user);
  const [page, users, pods] = await Promise.all([
    listActivity({ before, actorId, podId, channel, audience, kinds: kinds.length ? kinds : null, q, from: range.fromInstant, to: range.toInstant, viewer: user, limit: 60 }),
    prisma.user.findMany({
      where: isJuniorFo(user) ? { id: user.id } : visiblePods === null ? {} : { OR: [{ id: user.id }, { pods: { some: { podId: { in: visiblePods } } } }] },
      select: { id: true, name: true, pods: { select: { podId: true } } }, orderBy: { name: 'asc' },
    }),
    prisma.pod.findMany({ where: visiblePods === null ? {} : { id: { in: visiblePods } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  // A teammate's initials go only beside an actor who is a Cadence user, never beside a sync or a sender's handle.
  const userIds = new Set(users.map((u) => u.id));
  const groups: Array<{ day: string; items: typeof page.items }> = [];
  for (const item of page.items) {
    const day = toLocalDate(item.at, reportingTimezone());
    const last = groups.at(-1);
    if (last?.day === day) last.items.push(item);
    else groups.push({ day, items: [item] });
  }
  const pageHref = (cursor?: string | null) => {
    const params = new URLSearchParams({ from: range.from, to: range.to });
    params.set('actor', actorId ?? '');
    params.set('pod', podId ?? '');
    if (channel) params.set('channel', channel);
    if (audience !== 'all') params.set('audience', audience);
    if (kinds.length) params.set('kind', kinds.join(','));
    if (q) params.set('q', q);
    if (cursor) params.set('before', cursor);
    return `/activity?${params.toString()}`;
  };
  return (
    <div className="space-y-4 px-6 pb-8 pt-2">
      <Surface flush>
        <ViewHeader title="Workspace timeline" meta={<><span className="font-medium text-ink-900">{page.items.length}{page.hasMore ? '+' : ''}</span> <span className="text-ink-500">events</span></>} />
        <Toolbar><ActivityToolbar key={`${podId}:${actorId}:${range.from}:${range.to}:${channel}:${audience}:${kinds.join(',')}:${q}`} audience={audience === 'all' ? '' : audience} users={users.map((item) => ({ id: item.id, name: item.name, podIds: item.pods.map((pod) => pod.podId) }))} pods={pods} actorId={actorId} podId={podId} channel={channel} defaultRange={{ from: defaultRange.from, to: defaultRange.to }} kinds={kinds} q={q} from={range.from} to={range.to} /></Toolbar>
        {range.error ? <div className="px-4 pb-4"><Notice tone="error">{range.error}</Notice></div> : null}
        {page.lookedTo ? <div className="px-4 pb-3"><Notice>Looked back to {formatInstant(page.lookedTo, reportingTimezone())} for this view. Load older activity to look further.</Notice></div> : null}
        {page.items.length === 0 ? <EmptyState title={page.lookedTo ? 'Nothing in this view among the newest events' : 'No activity in this view'} action={<Link href="/activity" className="btn-secondary">Reset filters</Link>} /> : (
          <div>{groups.map((group) => (
            <section key={group.day}>
              <h2 className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-canvas/80 px-5 py-3">
                <DataValue className="!text-[14px]">{group.day === today ? 'Today' : formatLocalDate(group.day, 'long')}</DataValue>
                <span className="text-[12px] text-ink-500"><DataValue>{group.items.length}</DataValue> events</span>
              </h2>
              <ol className="divide-y divide-line">{group.items.map((item) => (
                <li key={item.id} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-5 py-4 sm:grid-cols-[3rem_2rem_minmax(0,1fr)_auto]">
                  <time dateTime={item.at.toISOString()} className="col-span-2 text-[13px] tabular-nums text-ink-600 sm:col-span-1 sm:pt-1">{formatInstant(item.at, reportingTimezone()).split(', ').pop()}</time>
                  <span className={`flex h-8 w-8 items-center justify-center rounded-lg ${item.tone === 'in' ? 'bg-white text-emerald-700' : 'bg-brand-50 text-brand-700'}`}>
                    <ActionIcon action={item.icon} size={17} />
                  </span>
                  <div className="min-w-0 space-y-2">
                    <p className="break-words text-[14px] font-medium text-ink-900">{item.title}</p>
                    {item.subjectName ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1">{item.subjectHref ? <Link href={item.subjectHref} className="text-[14px] font-medium text-brand-700 hover:underline">{item.subjectName}</Link> : <DataValue>{item.subjectName}</DataValue>}{item.companyName ? <DataValue>{item.companyName}</DataValue> : null}</div> : null}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px]"><span className="inline-flex items-center gap-2 text-ink-500">By <DataValue>{item.actorName && item.actorId && userIds.has(item.actorId) ? <PersonName name={item.actorName} size={18} /> : item.actorName ?? 'System'}</DataValue></span><EventDetail fields={item.fields} /></div>
                  </div>
                  <div className="col-start-2 flex flex-wrap items-start gap-1.5 sm:col-start-auto sm:justify-end">{item.audience === 'cold' ? <Badge tone="sky">Cold outreach</Badge> : null}<Badge tone={item.tone === 'in' ? 'green' : 'gray'}>{item.kind === 'touch' ? item.icon === 'EMAIL' ? 'Email' : item.icon === 'CALL' ? 'Call' : item.icon === 'LINKEDIN' ? 'LinkedIn' : item.icon === 'MEETING' ? 'Meeting' : KIND_LABELS[item.kind] : KIND_LABELS[item.kind]}</Badge></div>
                </li>
              ))}</ol>
            </section>
          ))}</div>
        )}
      </Surface>
      <div className="flex justify-center gap-3">{before ? <a href={pageHref()} className="btn-secondary">Newest in this view</a> : null}{page.hasMore ? <a href={pageHref(page.nextCursor)} className="btn-secondary">Load older activity</a> : null}</div>
    </div>
  );
}
