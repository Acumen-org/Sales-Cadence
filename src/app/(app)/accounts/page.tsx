import { barColour } from '@/lib/bar-colour';
import { sortDirection } from '@/lib/sorting';
import { optionLabel } from '@/lib/twenty/labels';
import { PageFrame } from '@/components/page-frame';
import { ListSkeleton } from '@/components/skeletons';
import { needsPod } from '@/lib/auth/rbac';
import { requireUser } from '@/lib/auth/current-user';
import { filterParam, sectionDefaults } from '@/lib/default-filters';
import { defaultTwentySchema } from '@/lib/twenty/twenty-schema';
import { foPeopleWhere, peopleScopeWhere } from '@/lib/people-scope';
import { prisma } from '@/lib/db';
import type { Prisma } from '@prisma/client';
import { visiblePodIds } from '@/lib/auth/rbac';
import { SyncNowButton } from '@/components/settings/sync-now-button';
import Link from 'next/link';
import { ACCOUNT_SORTS, ACCOUNTS_PAGE_SIZE, DEFAULT_ACCOUNT_SORT, listAccounts, countPeopleWithoutAccount, type AccountSort } from '@/lib/accounts-query';
import { formatInstant } from '@/lib/dates';
import { notePageTime } from '@/lib/page-times';
import { IconCampaigns } from '@/components/icons';
import { AccountsToolbar } from '@/components/accounts/accounts-toolbar';
import { PillList } from '@/components/pill-list';
import { SortableHeader } from '@/components/sort-control';
import { Count, Empty, EmptyState, IdentityCell, Surface, Toolbar, ViewHeader, Figures } from '@/components/ui';

/** The domain under an account's name, as people say it: "aamcompany.com", not "https://aamcompany.com/". Nothing when it is the name. */
function shortDomain(domain: string | null, name: string): string | null {
  const short = (domain ?? '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
  return short && short.toLowerCase() !== name.trim().toLowerCase() ? short : null;
}

export default async function AccountsPage({ searchParams }: { searchParams: Promise<{ q?: string; scope?: string; pod?: string; fo?: string; product?: string; campaign?: string; sort?: string; dir?: string; page?: string }> }) {
  const started = performance.now();
  const user = await requireUser();
  const sp = await searchParams;
  const q = (sp.q ?? '').trim();
  const defaults = await sectionDefaults(user);
  const pod = filterParam(sp.pod, defaults.podOwnerValue);
  const foUserId = filterParam(sp.fo, defaults.foUserId);
  const values = defaultTwentySchema.personValues;
  const product = sp.product && (values.productInterest as readonly string[]).includes(sp.product) ? sp.product : null;
  const campaign = sp.campaign === 'any' || sp.campaign === 'all' || sp.campaign === 'none' ? sp.campaign : null;
  const sort: AccountSort = ACCOUNT_SORTS.includes(sp.sort as AccountSort) ? (sp.sort as AccountSort) : DEFAULT_ACCOUNT_SORT;
  const dir = sortDirection(sp.dir, sort === 'name' ? 'asc' : 'desc');
  const page = Math.max(1, Number.parseInt(sp.page ?? '1', 10) || 1);
  const visible = visiblePodIds(user);
  // A pod or FO filter narrows the people figures to that pod's or FO's people, as People does.
  const whose: Prisma.PersonCacheWhereInput[] = [...(pod ? [{ podOwner: pod }] : []), ...(foUserId ? [foPeopleWhere(foUserId, (await prisma.user.findUnique({ where: { id: foUserId }, select: { twentyMemberId: true } }))?.twentyMemberId)] : [])];
  // R17: with a pod or FO filter, "with an account" counts those people at the accounts in view, so
  // narrowing the list can only lower it.
  const reading = performance.now();
  const parts: Record<string, number> = {};
  const timed = <T,>(name: string, run: Promise<T>): Promise<T> => run.finally(() => { parts[name] = performance.now() - reading; });
  const [list, podRows, withoutAccount] = await Promise.all([
    timed('list', listAccounts(user, { q, pod, foUserId, product, campaign, sort, dir, page, ...(whose.length ? { peopleWhere: [await peopleScopeWhere(user), ...whose] } : {}) })),
    prisma.pod.findMany({ where: { archived: false, ...(visible === null ? {} : { id: { in: visible } }) }, orderBy: { name: 'asc' }, include: { users: { include: { user: { select: { id: true, name: true, active: true, role: true } } } } } }),
    // The other half of the CRM: people under no account here. Counted here so the two people
    // figures on Accounts and People add up in the open.
    timed('without account', countPeopleWithoutAccount([await peopleScopeWhere(user), ...whose])),
  ]);
  notePageTime('accounts', { before: reading - started, ...parts, reads: performance.now() - reading });
  const fos = [...new Map(podRows.flatMap((x) => x.users.filter((up) => up.user.active && needsPod(up.user.role)).map((up) => [up.user.id, { id: up.user.id, name: up.user.name }] as const))).values()].sort((a, b) => a.name.localeCompare(b.name));
  const rows = list.rows;
  const pages = Math.max(1, Math.ceil(list.total / ACCOUNTS_PAGE_SIZE));
  const pageHref = (n: number) => {
    const p = new URLSearchParams();
    if (q) p.set('q', q);
    p.set('pod', pod ?? '');
    p.set('fo', foUserId ?? '');
    p.set('dir', dir);
    if (product) p.set('product', product);
    if (campaign) p.set('campaign', campaign);
    if (sort !== DEFAULT_ACCOUNT_SORT) p.set('sort', sort);
    p.set('page', String(n));
    return `/accounts?${p.toString()}`;
  };

  return (
    <PageFrame className="space-y-5 px-6 pb-8 pt-2" placeholder={<ListSkeleton tiles={5} gap="space-y-5" />}>
      <Figures items={[
        { label: 'Accounts in view', value: list.total.toLocaleString('en-US') },
        { label: list.peopleInFilter === undefined ? 'People with an account' : pod ? 'Pod people with an account' : 'FO people with an account', value: (list.peopleInFilter ?? list.people).toLocaleString('en-US') },
        { label: 'People without an account', value: withoutAccount.toLocaleString('en-US'), href: `/people?pod=${encodeURIComponent(pod ?? '')}&fo=${encodeURIComponent(foUserId ?? '')}&account=none` },
        { label: 'Accounts in a campaign', value: list.inCampaign.toLocaleString('en-US'), info: 'Accounts with at least one person in a running or paused campaign, or picked for one that has not started yet.' },
        { label: 'Engaged accounts', value: list.engaged.toLocaleString('en-US'), tone: 'good', info: 'Accounts where someone wrote back, called, answered a call or replied on LinkedIn, or that have an approved meeting. Automatic replies do not count.' },
      ]} />
      <Surface flush>
        <ViewHeader title="All accounts" caret actions={<SyncNowButton />} />
        <Toolbar>
          <AccountsToolbar q={q} pods={podRows.map((x) => ({ podOwnerValue: x.podOwnerValue, name: x.name }))} fos={fos} products={[...values.productInterest]} pod={pod ?? ''} fo={foUserId ?? ''} product={product ?? ''} campaign={campaign ?? ''} sort={sort} dir={dir} />
        </Toolbar>

        {rows.length === 0 ? (
          <EmptyState
            icon={<IconCampaigns size={20} />}
            title={q || pod || foUserId || product || campaign ? 'No accounts match' : 'No accounts yet'}
            hint={q || pod || foUserId || product || campaign ? 'Try a different search or filter.' : undefined}
          />
        ) : (
          <div className="overflow-x-auto scroll-thin">
            {/* Widths on the headings, not a colgroup, so a column hidden below 1280px gives its room back. */}
            <table className="table table-dense table-stack w-full table-fixed">
              <thead>
                <tr>
                  <SortableHeader field="name" label="Account" sort={sort} dir={dir} defaultValue={DEFAULT_ACCOUNT_SORT} defaultDir="asc" className="w-[21%]" />
                  <th className="hidden w-[12%] xl:table-cell">Pods</th>
                  <th className="w-[13%]">FOs</th>
                  <th className="hidden w-[10%] xl:table-cell">Product</th>
                  <SortableHeader field="people" label="People" sort={sort} dir={dir} defaultValue={DEFAULT_ACCOUNT_SORT} className="num w-[8%]" />
                  <SortableHeader field="inSequence" label="In campaign" sort={sort} dir={dir} defaultValue={DEFAULT_ACCOUNT_SORT} className="w-[11%]" info="People at the account who are in a running or paused campaign, or picked for one that has not started, out of everyone there." />
                  <SortableHeader field="replied" label="Replies" sort={sort} dir={dir} defaultValue={DEFAULT_ACCOUNT_SORT} className="num w-[8%]" info="What came back from the account's people: emails, calls and LinkedIn messages they sent, and calls they answered. Automatic replies are left out." />
                  <th className="num w-[8%]">Meetings</th>
                  <SortableHeader field="lastTouch" label="Last touch" sort={sort} dir={dir} defaultValue={DEFAULT_ACCOUNT_SORT} className="w-[11%]" />
                </tr>
              </thead>
              <tbody>
                {rows.map((a) => (
                  <tr key={a.id}>
                    <td className="cell-name">
                      <IdentityCell name={a.name} href={`/accounts/${a.id}`} sub={shortDomain(a.domain, a.name)} />
                    </td>
                    {[a.pods, a.fos, a.products].map((items, index) =>
                      <td key={index} data-label={['Pods', 'FOs', 'Product'][index]} className={index === 1 ? undefined : 'hidden xl:table-cell'}>
                        {!items.length ? <Empty /> : index === 1 ? (
                          <PillList
                            max={1}
                            noun="FOs"
                            items={items.map((value) => ({ label: optionLabel(value), node: <span title={optionLabel(value)} className="block truncate text-[12.5px] text-ink-800">{optionLabel(value)}</span> }))}
                          />
                        ) : (
                          // Pods and products as plain type, the rest on hover: a list that opens on a
                          // press is a piece of script per row, and three per row made the page 290 KB
                          // and 1.4 s to arrive on production (4 Dec 2026). FOs keep theirs.
                          <span title={items.map(optionLabel).join(', ')} className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-ink-800"><span className="truncate">{optionLabel(items[0])}</span>{items.length > 1 ? <span className="shrink-0 text-[11.5px] font-semibold text-ink-600">+{items.length - 1}</span> : null}</span>
                        )}
                      </td>
                    )}
                    <td data-label="People" className="num"><Count value={a.people} /></td>
                    <td data-label="In campaign" className="text-[12.5px]">
                      {/* Part of an account can be in a campaign: the count against everyone there, and a bar for the share. */}
                      {a.people ? (
                        <div className="min-w-0">
                          <div className="tabular-nums text-ink-800"><span className={a.inSequence ? 'text-ink-900' : 'text-ink-400'}>{a.inSequence.toLocaleString('en-US')}</span> <span className="text-ink-400">of {a.people.toLocaleString('en-US')}</span></div>
                          <div className="mt-1 h-1 w-full max-w-[6rem] overflow-hidden rounded-full bg-ink-100"><div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.round((a.inSequence / a.people) * 100))}%`, background: barColour(a.inSequence / a.people) }} /></div>
                        </div>
                      ) : <Empty />}
                    </td>
                    <td data-label="Replies" className="num"><Count value={a.replied} /></td>
                    <td data-label="Meetings" className="num"><Count value={a.meetings} /></td>
                    <td data-label="Last touch" className="text-[12px] text-ink-600">{a.lastTouchAt ? formatInstant(a.lastTouchAt, user.timezone) : <Empty />}</td>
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
            {page > 1 ? <Link href={pageHref(page - 1)} className="btn-secondary btn-sm">Previous</Link> : null}
            {page < pages ? <Link href={pageHref(page + 1)} className="btn-secondary btn-sm">Next</Link> : null}
          </div>
        </div>
      ) : null}
    </PageFrame>
  );
}
