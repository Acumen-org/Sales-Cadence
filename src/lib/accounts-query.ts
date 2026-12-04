import { sortDirection, type SortDirection } from './sorting';
import type { Prisma } from '@prisma/client';
import { companySearchWhere } from './search-terms';
import { directoryRules, externalWhereFrom, type DirectoryRules } from './internal-organizations';
import { foPeopleWhere, peopleScopeWhere } from './people-scope';
import { meetingReadWhere } from './meetings-query';
import { prisma } from './db';
import { REPLY_TOUCH_WHERE } from './reply-credit';
import { COUNTED_TOUCH } from './outreach/metrics';
import { liveCampaignMemberIds } from './campaign-membership';
import type { SessionUser } from './auth/current-user';
import { visiblePodIds, canSeeAllPods, isAdmin, needsPod } from './auth/rbac';
import { cachedPersonName } from './person-cache';
import { auditDetailText, describeAudit } from './audit-format';

/**
 * Accounts are Twenty companies. Cadence adds no fields of its own: what it contributes is the
 * engagement around them - the campaigns, tasks, touches and meetings its own people generated -
 * merged into one timeline. The hierarchy shown is derived from the job titles Twenty holds, not
 * from a chart anybody maintained here.
 */

export type AccountListRow = {
  id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  city: string | null;
  ownerMemberId: string | null;
  ownerName: string | null;
  pods: string[];
  fos: string[];
  products: string[];
  people: number;
  /** People at the account in a running sequence or an upcoming campaign. */
  inSequence: number;
  replied: number;
  meetings: number;
  lastTouchAt: Date | null;
  /** True when the signed-in user owns the account or works anyone in it. */
  mine: boolean;
};

/**
 * Accounts the user may see: admins everything, everyone else the companies of their pods' people,
 * of the contacts they own in Twenty, of anyone they are the FO for - and the accounts Twenty says
 * they own, which otherwise would not appear until somebody worked a contact there.
 */
export async function accountScopeCompanyIds(user: SessionUser): Promise<string[] | null> {
  if (canSeeAllPods(user)) return null;
  const pods = visiblePodIds(user) ?? [];
  const podValues = pods.length ? (await prisma.pod.findMany({ where: { id: { in: pods } }, select: { podOwnerValue: true } })).map((p) => p.podOwnerValue) : [];
  const owned = user.twentyMemberId
    ? (await prisma.companyCache.findMany({ where: { deletedAt: null, ownerMemberId: user.twentyMemberId }, select: { id: true } })).map((c) => c.id)
    : [];
  const rows = await prisma.personCache.findMany({
    where: {
      deletedAt: null,
      companyId: { not: null },
      OR: [
        ...(podValues.length ? [{ podOwner: { in: podValues } }] : []),
        { ownerMemberId: user.twentyMemberId ?? '__none__' },
        { enrollments: { some: { foUserId: user.id } } },
      ],
    },
    select: { companyId: true },
    distinct: ['companyId'],
  });
  return [...new Set([...owned, ...rows.map((r) => r.companyId!).filter(Boolean)])];
}

export type AccountSort = 'name' | 'people' | 'inSequence' | 'lastTouch' | 'replied';
export const ACCOUNT_SORTS: AccountSort[] = ['name', 'people', 'inSequence', 'lastTouch', 'replied'];
/** Accounts with people first: a workspace holds thousands of companies Twenty created from an email domain, with nobody in them. */
export const DEFAULT_ACCOUNT_SORT: AccountSort = 'people';
/** Fifty a page (4 Dec 2026): a hundred took the slow server 1.4 s to send; accounts are found by search and filters, not by paging. */
export const ACCOUNTS_PAGE_SIZE = 50;

export type AccountFilters = {
  q?: string;
  scope?: 'all' | 'mine';
  /** Twenty podOwner value: accounts with a person in that pod. */
  pod?: string | null;
  /** Accounts with a person this FO owns in Twenty or works in a sequence, or that they own. */
  foUserId?: string | null;
  /** Accounts with a person interested in this product. */
  product?: string | null;
  /** Whether anyone at the account is in a campaign: someone, everyone, or nobody. */
  campaign?: 'any' | 'all' | 'none' | null;
  sort?: AccountSort;
  dir?: SortDirection;
  /** 1-based page of ACCOUNTS_PAGE_SIZE rows. Omit for every row (the Home tiles and counts). */
  page?: number;
  /** R17: the people a pod or FO filter means; `peopleInFilter` counts them at the accounts in view. */
  peopleWhere?: Prisma.PersonCacheWhereInput[];
};

export type AccountList = { rows: AccountListRow[]; total: number; mine: number; people: number; inSequence: number; /** Accounts with at least one person in a campaign. */ inCampaign: number; engaged: number; /** R17: with `peopleWhere`, those people at the accounts in view. */ peopleInFilter?: number };

/** Company ids reached through their people, for one filter. */
async function companiesThroughPeople(where: Prisma.PersonCacheWhereInput): Promise<string[]> {
  const rows = await prisma.personCache.findMany({ where: { ...where, deletedAt: null, companyId: { not: null } }, select: { companyId: true }, distinct: ['companyId'] });
  return rows.map((r) => r.companyId!);
}

type AccountAggregates = {
  peopleBy: Map<string, number>;
  /** People in a live campaign, plus people picked for one that has not started (R18). */
  inCampaignBy: Map<string, number>;
  repliesBy: Map<string, number>;
  lastBy: Map<string, Date>;
  meetingsBy: Map<string, number>;
};
const keptAggregates = globalThis as unknown as { __cadenceAccountAggregates?: { key: string; until: number; value: Promise<AccountAggregates> } };

/**
 * Every account's figures, worked out once and shared (4 Dec 2026). On production the list's reads
 * took 0.5 to 1.3 s, most of it counting each account's people and touches, and those counts are
 * the same whoever reads them. They are kept until something they count changes: the newest touch,
 * enrollment, meeting or campaign, the newest change or deletion of a person in the CRM (not
 * `syncedAt`, which every sync pass moves; each of these is the end of an index, so the check
 * costs a few milliseconds where counting the people table cost 0.1 to 0.4 s on production), or
 * the directory's rules; and never longer than a minute, for a write that stamps nothing (a call's
 * outcome written onto its touch). Tests read them fresh every time.
 */
async function accountAggregates(rules: DirectoryRules, probe: AccountsProbe): Promise<AccountAggregates> {
  const compute = () => computeAccountAggregates(rules, probe);
  if (process.env.NODE_ENV === 'test') return compute();
  const [stamp] = await probe('what changed', () => prisma.$queryRaw<Array<{ v: string }>>`
    SELECT concat_ws('|',
      coalesce((SELECT max("createdAt") FROM "Touch")::text, '-'),
      coalesce((SELECT max("updatedAt") FROM "Enrollment")::text, '-'),
      (SELECT count(*)::text || ':' || coalesce(max("updatedAt")::text, '-') FROM "Meeting"),
      (SELECT count(*)::text || ':' || coalesce(max("updatedAt")::text, '-') FROM "Campaign"),
      coalesce((SELECT max("twentyUpdatedAt") FROM "PersonCache")::text, '-'),
      coalesce((SELECT max("deletedAt") FROM "PersonCache")::text, '-')) AS v`);
  const key = JSON.stringify([stamp?.v ?? '', [...rules.team].sort(), [...rules.kinds.internal].sort(), [...rules.blocked].sort()]);
  const hit = keptAggregates.__cadenceAccountAggregates;
  if (hit && hit.key === key && hit.until > Date.now()) return probe('kept figures used', () => hit.value);
  const value = compute();
  keptAggregates.__cadenceAccountAggregates = { key, until: Date.now() + 60_000, value };
  value.catch(() => { if (keptAggregates.__cadenceAccountAggregates?.value === value) keptAggregates.__cadenceAccountAggregates = undefined; });
  return value;
}

async function computeAccountAggregates(rules: DirectoryRules, probe: AccountsProbe): Promise<AccountAggregates> {
  const notTeam = externalWhereFrom(rules);
  const live = { status: { in: ['ACTIVE' as const, 'PAUSED' as const] } };
  const upcoming = await probe('upcoming campaigns', () => prisma.campaign.findMany({ where: { status: { in: ['DRAFT', 'PENDING_APPROVAL', 'SCHEDULED'] } }, select: { personIds: true } }));
  const upcomingIds = [...new Set(upcoming.flatMap((c) => c.personIds))];
  const [peopleRows, enrollRows, touchRows, meetingRows, upcomingRows] = await Promise.all([
    // People at an account are the directory's people: a colleague filed under a prospect's company in
    // Twenty is not one of its prospects, and this is what lets "with an account" and "without" add up.
    probe('people per account', () => prisma.personCache.groupBy({ by: ['companyId'], where: { AND: [notTeam, { companyId: { not: null }, deletedAt: null }] }, _count: { _all: true } })),
    // R18: "in a campaign" counts the same people as the People column (external, not deleted), each once.
    probe('in a campaign per account', () => prisma.personCache.groupBy({ by: ['companyId'], where: { AND: [notTeam, { companyId: { not: null }, deletedAt: null, enrollments: { some: live } }] }, _count: { _all: true } })),
    // Last touch and replies in one pass over the touches. Replies: what came back from the account's
    // people - inbound emails, calls and messages Twenty holds - with machine answers left out, and
    // not from a deleted person. Not the state of a sequence.
    probe('touches per account', () => prisma.$queryRaw<Array<{ companyId: string; last: Date; n: bigint }>>`
      SELECT p."companyId" AS "companyId", MAX(t."occurredAt") AS last,
        COUNT(*) FILTER (WHERE p."deletedAt" IS NULL AND ((t.direction = 'INBOUND' AND t.channel IN ('EMAIL', 'CALL', 'LINKEDIN') AND t.summary NOT LIKE 'Auto-reply:%') OR (t.channel = 'CALL' AND t.summary LIKE 'Answered call:%'))) AS n
      FROM "Touch" t JOIN "PersonCache" p ON p.id = t."personId"
      WHERE p."companyId" IS NOT NULL GROUP BY p."companyId"`),
    probe('meetings per account', () => prisma.meeting.groupBy({ by: ['companyId'], where: { companyId: { not: null }, review: 'APPROVED' }, _count: { _all: true } })),
    // Picked for a campaign that has not started, and in no live one: they count as in a campaign too.
    upcomingIds.length ? probe('upcoming people', () => prisma.personCache.findMany({ where: { AND: [notTeam], id: { in: upcomingIds }, companyId: { not: null }, deletedAt: null, enrollments: { none: live } }, select: { companyId: true } })) : Promise.resolve([]),
  ]);
  const inCampaignBy = new Map<string, number>();
  for (const r of enrollRows) if (r.companyId) inCampaignBy.set(r.companyId, r._count._all);
  for (const r of upcomingRows) if (r.companyId) inCampaignBy.set(r.companyId, (inCampaignBy.get(r.companyId) ?? 0) + 1);
  return {
    peopleBy: new Map(peopleRows.flatMap((r) => (r.companyId ? [[r.companyId, r._count._all] as const] : []))),
    inCampaignBy,
    repliesBy: new Map(touchRows.flatMap((r) => (Number(r.n) ? [[r.companyId, Number(r.n)] as const] : []))),
    lastBy: new Map(touchRows.map((r) => [r.companyId, r.last])),
    meetingsBy: new Map(meetingRows.flatMap((r) => (r.companyId ? [[r.companyId, r._count._all] as const] : []))),
  };
}

/** Times one read of the list, for /api/health/timings; the page itself passes nothing. */
export type AccountsProbe = <T>(name: string, run: () => Promise<T>) => Promise<T>;

export async function listAccounts(user: SessionUser, opts: AccountFilters = {}, probe: AccountsProbe = (_name, run) => run()): Promise<AccountList> {
  const visibleIds = await probe('scope', () => accountScopeCompanyIds(user));
  // The team's own companies are not accounts. Twenty holds them because colleagues are people
  // there; an address at one of the workspace's domains still counts as an inbound reply on the
  // person it reached, so nothing is lost by leaving them out of this list.
  const where: Prisma.CompanyCacheWhereInput = {
    deletedAt: null,
  };
  const narrowings: string[][] = [];
  if (visibleIds !== null) narrowings.push(visibleIds);
  if (opts.pod) narrowings.push(await probe('narrow: pod', () => companiesThroughPeople({ podOwner: opts.pod })));
  if (opts.foUserId) {
    const fo = await prisma.user.findUnique({ where: { id: opts.foUserId }, select: { twentyMemberId: true } });
    const owned = fo?.twentyMemberId ? (await prisma.companyCache.findMany({ where: { deletedAt: null, ownerMemberId: fo.twentyMemberId }, select: { id: true } })).map((c) => c.id) : [];
    const worked = await companiesThroughPeople({ AND: [externalWhereFrom(await directoryRules()), foPeopleWhere(opts.foUserId, fo?.twentyMemberId)] });
    narrowings.push([...new Set([...owned, ...worked])]);
  }
  if (opts.product) narrowings.push(await companiesThroughPeople({ productInterest: { has: opts.product } }));
  if (narrowings.length) {
    const [first, ...rest] = narrowings;
    where.id = { in: first.filter((id) => rest.every((set) => set.includes(id))) };
  }
  const search = companySearchWhere(opts.q ?? '');
  if (search) where.AND = [search];

  // Every matching company, ordered with the nameless last, then aggregated in a handful of
  // grouped queries so a sort by people or replies can rank the whole set before paging. A few
  // thousand rows of a few columns is a small result; the 500-row cap this replaced hid every
  // named company behind the nameless ones that sorted first.
  // Which companies are ours or not accounts is worked out once for every query of the request.
  const rules = await probe('directory rules', () => directoryRules());
  const { kinds } = rules;
  const blocked = new Set(rules.blocked);
  const notTeam = externalWhereFrom(rules);
  // Only the columns the list reads: the cached Twenty record (`raw`) is the widest column on the
  // table and nothing here needs it.
  const companies = (await probe('companies', () => prisma.companyCache.findMany({ where, select: { id: true, name: true, sortName: true, domain: true, industry: true, city: true, ownerMemberId: true }, orderBy: [{ sortName: { sort: 'asc', nulls: 'last' } }, { domain: { sort: 'asc', nulls: 'last' } }] }))).filter((company) => !kinds.internal.has(company.id) && !blocked.has(company.id) && !kinds.notAccount.has(company.id));
  const ids = companies.map((c) => c.id);
  if (!ids.length) return { rows: [], total: 0, mine: 0, people: 0, inSequence: 0, inCampaign: 0, engaged: 0, ...(opts.peopleWhere?.length ? { peopleInFilter: 0 } : {}) };

  const [aggregates, members] = await Promise.all([
    accountAggregates(rules, probe),
    probe('members', () => prisma.user.findMany({ where: { twentyMemberId: { not: null } }, select: { name: true, twentyMemberId: true, role: true } })),
  ]);
  const { peopleBy, inCampaignBy, repliesBy, lastBy, meetingsBy } = aggregates;
  const memberName = new Map(members.map((m) => [m.twentyMemberId!, m.name]));

  // "Mine": I own the account in Twenty, or I work someone in it.
  const myPeople = await probe('my accounts', () => prisma.personCache.findMany({
    // Every account of mine, not only this list's: no list of thousands of ids for the database to plan around.
    where: { companyId: { not: null }, OR: [{ ownerMemberId: user.twentyMemberId ?? '__none__' }, { enrollments: { some: { foUserId: user.id } } }] },
    select: { companyId: true },
    distinct: ['companyId'],
  }));
  const mineIds = new Set(myPeople.map((p) => p.companyId!));

  const rows: AccountListRow[] = companies.map((c) => ({
    id: c.id,
    // A company Twenty created from an email domain has the domain and no name.
    name: c.name.trim() || c.domain || '(no name)',
    domain: c.domain,
    industry: c.industry,
    city: c.city,
    ownerMemberId: c.ownerMemberId,
    ownerName: c.ownerMemberId ? memberName.get(c.ownerMemberId) ?? null : null,
    pods: [], fos: [], products: [],
    people: peopleBy.get(c.id) ?? 0,
    inSequence: inCampaignBy.get(c.id) ?? 0,
    replied: repliesBy.get(c.id) ?? 0,
    meetings: meetingsBy.get(c.id) ?? 0,
    lastTouchAt: lastBy.get(c.id) ?? null,
    mine: (user.twentyMemberId && c.ownerMemberId === user.twentyMemberId) || mineIds.has(c.id),
  }));
  const sort = opts.sort ?? DEFAULT_ACCOUNT_SORT;
  const direction = sortDirection(opts.dir, sort === 'name' ? 'asc' : 'desc');
  const desc = (a: number, b: number) => direction === 'desc' ? b - a : a - b;
  if (sort === 'name') {
    const names = new Map(companies.map(company => [company.id, company.sortName]));
    rows.sort((a, b) => {
      const left = names.get(a.id), right = names.get(b.id);
      if (!left || !right) return left ? -1 : right ? 1 : (direction === 'asc' ? 1 : -1) * a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      return (direction === 'asc' ? 1 : -1) * left.localeCompare(right) || a.id.localeCompare(b.id);
    });
  }
  // `rows` is already in name order with the nameless last, so every other sort only needs its
  // own key; ties keep that order.
  if (sort !== 'name') {
    rows.sort((a, b) =>
      sort === 'people' ? desc(a.people, b.people)
      : sort === 'inSequence' ? desc(a.inSequence, b.inSequence)
      : sort === 'replied' ? desc(a.replied, b.replied)
      : !a.lastTouchAt || !b.lastTouchAt ? a.lastTouchAt ? -1 : b.lastTouchAt ? 1 : 0 : desc(a.lastTouchAt.getTime(), b.lastTouchAt.getTime()),
    );
  }
  const byCampaign = opts.campaign === 'any' ? rows.filter((r) => r.inSequence > 0) : opts.campaign === 'all' ? rows.filter((r) => r.people > 0 && r.inSequence >= r.people) : opts.campaign === 'none' ? rows.filter((r) => r.inSequence === 0) : rows;
  const scoped = opts.scope === 'mine' ? byCampaign.filter((r) => r.mine) : byCampaign;
  const peopleInFilter = opts.peopleWhere?.length ? await prisma.personCache.count({ where: { AND: [notTeam, { companyId: { in: scoped.map((r) => r.id) }, deletedAt: null }, ...opts.peopleWhere] } }) : undefined;
  const summary = { total: scoped.length, mine: rows.filter((r) => r.mine).length, people: scoped.reduce((n, a) => n + a.people, 0), inSequence: scoped.reduce((n, a) => n + a.inSequence, 0), inCampaign: scoped.filter((a) => a.inSequence > 0).length, engaged: scoped.filter((a) => a.replied > 0 || a.meetings > 0).length, ...(peopleInFilter === undefined ? {} : { peopleInFilter }) };
  const start = (Math.max(1, opts.page ?? 1) - 1) * ACCOUNTS_PAGE_SIZE;
  const pageRows = opts.page ? scoped.slice(start, start + ACCOUNTS_PAGE_SIZE) : scoped;
  const [associations, pods] = await Promise.all([
    probe('the page: pods, FOs, products', () => prisma.personCache.findMany({ where: { deletedAt: null, companyId: { in: pageRows.map(row => row.id) } }, select: { companyId: true, podOwner: true, ownerMemberId: true, productInterest: true, enrollments: { where: { status: { in: ['ACTIVE', 'PAUSED'] } }, select: { fo: { select: { name: true } } } } } })),
    prisma.pod.findMany({ select: { podOwnerValue: true, name: true } }),
  ]);
  const salesMembers = new Set(members.filter(member => needsPod(member.role)).map(member => member.twentyMemberId));
  const podNames = new Map(pods.map(pod => [pod.podOwnerValue, pod.name]));
  const byId = new Map(pageRows.map(row => [row.id, row]));
  for (const person of associations) {
    const row = byId.get(person.companyId!);
    if (!row) continue;
    if (person.podOwner) row.pods.push(podNames.get(person.podOwner) ?? person.podOwner);
    const owner = person.ownerMemberId ? memberName.get(person.ownerMemberId) : null;
    if (owner && salesMembers.has(person.ownerMemberId)) row.fos.push(owner);
    row.fos.push(...person.enrollments.map(enrollment => enrollment.fo.name));
    row.products.push(...person.productInterest);
  }
  for (const row of pageRows) {
    if (row.ownerName && salesMembers.has(row.ownerMemberId)) row.fos.push(row.ownerName);
    row.pods = [...new Set(row.pods)].sort();
    row.fos = [...new Set(row.fos)].sort();
    row.products = [...new Set(row.products)].sort();
  }
  return { rows: pageRows, ...summary };
}

/**
 * How many accounts and relationships the signed-in user owns (Home tiles).
 * An account counts as mine when I own it in Twenty or I work anyone in it.
 */
/**
 * What this user owns, plus how much of it is live. The live counts exist so the Home tiles can
 * say something that changes rather than carry a fixed sentence describing what the tile means.
 */
export async function myOwnershipCounts(user: SessionUser, probe: <T>(name: string, run: () => Promise<T>) => Promise<T> = (_name, run) => run()): Promise<{ accounts: number; relationships: number; inSequence: number; activeAccounts: number }> {
  // The same rule the People and Accounts FO filters apply, so the tile and the list it opens agree.
  const rules = await probe('ownership: directory rules', () => directoryRules());
  const { kinds } = rules;
  // "My people" is who I own in the CRM or work in a live campaign (foPeopleWhere). Asked as one
  // condition, the count tested every person for an enrollment (130 to 400 ms on production,
  // 3 Dec 2026); the two sets are found by their own indexes first and the rest is asked by id.
  const [scope, ownedPeople, enrolledPeople] = await probe('ownership: my people rule', () => Promise.all([
    peopleScopeWhere(user, rules),
    user.twentyMemberId ? prisma.personCache.findMany({ where: { ownerMemberId: user.twentyMemberId }, select: { id: true } }) : [],
    prisma.enrollment.findMany({ where: { foUserId: user.id, status: { in: ['ACTIVE', 'PAUSED'] }, personId: { not: null } }, select: { personId: true }, distinct: ['personId'] }),
  ]));
  const enrolledIds = new Set(enrolledPeople.map((e) => e.personId!));
  const candidateIds = [...new Set([...ownedPeople.map((p) => p.id), ...enrolledIds])];
  // One read gives all four people figures: who is mine inside the directory, and their companies.
  const [owned, mine] = await Promise.all([
    probe('ownership: companies I own', () => prisma.companyCache.findMany({ where: { deletedAt: null, ownerMemberId: user.twentyMemberId ?? '__none__' }, select: { id: true } })),
    candidateIds.length ? probe('ownership: my people', () => prisma.personCache.findMany({ where: { AND: [scope, { id: { in: candidateIds } }] }, select: { id: true, companyId: true } })) : [],
  ]);
  const live = mine.filter((p) => enrolledIds.has(p.id));
  const relationships = mine.length;
  const inSequence = live.length;
  const companiesOf = (people: { companyId: string | null }[]) => people.flatMap((p) => (p.companyId ? [p.companyId] : []));
  // Only accounts the Accounts list itself would show: cached, not deleted, not one of ours, not
  // blocked. A person can point at a company the cache has never seen; that is not an account here.
  const excluded = new Set(rules.blocked);
  // Both figures from one read: which of these companies the cache holds, live.
  const mineIds = [...new Set([...owned.map((o) => o.id), ...companiesOf(mine)])];
  const liveIds = [...new Set(companiesOf(live))];
  const wanted = [...new Set([...mineIds, ...liveIds])];
  const cached = wanted.length ? await probe('ownership: which are accounts', () => prisma.companyCache.findMany({ where: { id: { in: wanted }, deletedAt: null }, select: { id: true } })) : [];
  const shown = new Set(cached.flatMap((c) => (!kinds.internal.has(c.id) && !excluded.has(c.id) && !kinds.notAccount.has(c.id) ? [c.id] : [])));
  const listable = (ids: string[]) => ids.filter((id) => shown.has(id)).length;
  const accounts = listable(mineIds);
  const activeAccounts = listable(liveIds);
  return { accounts, relationships, inSequence, activeAccounts };
}

/**
 * People the Accounts list counts under no account: no company at all, or a company that is not
 * an account here - one of ours, blocked, a free-mail host, or one the cache has never seen. The
 * Accounts tile and the People list it opens both read this, so "with an account" plus "without"
 * is everyone.
 */
export async function peopleWithoutAccountWhere(): Promise<Prisma.PersonCacheWhereInput> {
  const [{ kinds, blocked }, companies] = await Promise.all([directoryRules(), prisma.companyCache.findMany({ where: { deletedAt: null }, select: { id: true } })]);
  const excluded = new Set(blocked);
  const listable = companies.filter((c) => !kinds.internal.has(c.id) && !excluded.has(c.id) && !kinds.notAccount.has(c.id)).map((c) => c.id);
  return { OR: [{ companyId: null }, { companyId: { notIn: listable } }] };
}

/**
 * How many of these people are under no account: the same people `peopleWithoutAccountWhere` picks,
 * counted without it (4 Dec 2026). That filter names every listable company, 4,700 ids, as "not in",
 * and counting with it took 0.5 to 1.1 s on production: most of what was left of the Accounts page.
 * Here the people are counted per company in one grouped read and the sorting is done in memory.
 */
export async function countPeopleWithoutAccount(and: Prisma.PersonCacheWhereInput[]): Promise<number> {
  const [{ kinds, blocked }, companies, groups] = await Promise.all([
    directoryRules(),
    prisma.companyCache.findMany({ where: { deletedAt: null }, select: { id: true } }),
    prisma.personCache.groupBy({ by: ['companyId'], where: { AND: and }, _count: { _all: true } }),
  ]);
  const excluded = new Set(blocked);
  const listable = new Set(companies.filter((c) => !kinds.internal.has(c.id) && !excluded.has(c.id) && !kinds.notAccount.has(c.id)).map((c) => c.id));
  return groups.reduce((n, g) => (g.companyId && listable.has(g.companyId) ? n : n + g._count._all), 0);
}

// ---------------------------------------------------------------------------
// Account detail
// ---------------------------------------------------------------------------

export type AccountPerson = {
  id: string;
  name: string;
  jobTitle: string | null;
  email: string | null;
  dnd: boolean;
  optedOut: boolean;
  podOwner: string | null;
  ownerName: string | null;
  /** What Twenty says about them, so the account page and the CRM agree. */
  tier: string | null;
  contactType: string[];
  listCategory: string | null;
  nextAction: string | null;
  nextActionDueDate: string | null;
  enrollment: { status: string; exitReason: string | null; campaignName: string | null; foName: string; foUserId: string; stepIndex: number; steps: number } | null;
  lastTouchAt: Date | null;
  touches: number;
};

export type AccountTimelineItem = {
  at: Date;
  kind: 'touch' | 'meeting' | 'task' | 'state' | 'note';
  title: string;
  detail: string | null;
  /** Labelled values for the row; `detail` is the same content on one line. */
  fields: { label: string; value: string }[];
  personId: string | null;
  personName: string | null;
  href: string | null;
  tone: 'in' | 'out' | 'neutral';
  icon: string;
};

export type AccountDetail = NonNullable<Awaited<ReturnType<typeof accountDetail>>>;

export async function accountDetail(companyId: string, user: SessionUser) {
  // The same scope the list uses. Without it the record page was reachable from any person's
  // company link, which handed a junior every contact, timeline and open task in another pod.
  const scope = await accountScopeCompanyIds(user);
  if (scope !== null && !scope.includes(companyId)) return null;
  const company = await prisma.companyCache.findUnique({ where: { id: companyId } });
  if (!company) return null;
  // A blocked account stays reachable for the admin who can unblock it, and for nobody else.
  const blocked = await prisma.blockedAccount.findUnique({ where: { companyId }, include: { blockedBy: { select: { name: true } } } });
  if (blocked && !isAdmin(user)) return null;

  const [people, members, meetings, campaignRows] = await Promise.all([
    prisma.personCache.findMany({
      where: { companyId, deletedAt: null },
      orderBy: [{ lastName: 'asc' }],
      include: {
        enrollments: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { fo: { select: { name: true } }, campaign: { select: { name: true } }, sequence: { select: { steps: true } } },
        },
        touches: { orderBy: { occurredAt: 'desc' }, take: 1, select: { occurredAt: true } },
        _count: { select: { touches: true } },
      },
    }),
    prisma.user.findMany({ where: { twentyMemberId: { not: null } }, select: { name: true, twentyMemberId: true } }),
    prisma.meeting.findMany({ where: { AND: [{ companyId }, await meetingReadWhere(user)] }, orderBy: { occurredAt: 'desc' }, include: { attendees: { select: { external: true } } } }),
    prisma.enrollment.findMany({
      where: { companyId },
      select: { campaignId: true, status: true, campaign: { select: { id: true, name: true, status: true, sequence: { select: { name: true } } } } },
    }),
  ]);

  const memberName = new Map(members.map((m) => [m.twentyMemberId!, m.name]));
  const accountPeople: AccountPerson[] = people.map((p) => {
    const e = p.enrollments[0];
    let steps = 0;
    if (e?.sequence?.steps) {
      const parsed = e.sequence.steps as unknown;
      steps = Array.isArray(parsed) ? parsed.length : 0;
    }
    return {
      id: p.id,
      name: cachedPersonName(p),
      jobTitle: p.jobTitle,
      email: p.email,
      dnd: p.dnd,
      optedOut: p.optedOut,
      podOwner: p.podOwner,
      ownerName: p.ownerMemberId ? memberName.get(p.ownerMemberId) ?? null : null,
      tier: p.tier,
      contactType: p.contactType,
      listCategory: p.listCategory,
      nextAction: p.nextAction,
      nextActionDueDate: p.nextActionDueDate,
      enrollment: e
        ? { status: e.status, exitReason: e.exitReason, campaignName: e.campaign?.name ?? null, foName: e.fo.name, foUserId: e.foUserId, stepIndex: e.currentStep, steps }
        : null,
      lastTouchAt: p.touches[0]?.occurredAt ?? null,
      touches: p._count.touches,
    };
  });

  const personIds = people.map((p) => p.id);
  const [touches, tasks, audit] = await Promise.all([
    personIds.length ? prisma.touch.findMany({ where: { personId: { in: personIds } }, orderBy: { occurredAt: 'desc' } }) : Promise.resolve([]),
    personIds.length
      ? prisma.task.findMany({
          where: { enrollment: { personId: { in: personIds } } },
          orderBy: [{ dueAt: 'desc' }],
          include: { fo: { select: { name: true } }, enrollment: { select: { personId: true, status: true, person: { select: { firstName: true, lastName: true } } } } },
        })
      : Promise.resolve([]),
    personIds.length
      ? prisma.auditLog.findMany({
          where: { entityType: 'enrollment', entityId: { in: (await prisma.enrollment.findMany({ where: { companyId }, select: { id: true } })).map((e) => e.id) } },
          orderBy: { createdAt: 'desc' },
          take: 120,
        })
      : Promise.resolve([]),
  ]);

  const nameById = new Map(accountPeople.map((p) => [p.id, p.name]));
  const enrollmentPerson = new Map<string, { id: string; name: string }>();
  for (const t of tasks) enrollmentPerson.set(t.enrollmentId, { id: t.enrollment.personId!, name: `${t.enrollment.person!.firstName} ${t.enrollment.person!.lastName}`.trim() });

  const campaigns = [...new Map(campaignRows.filter((r) => r.campaign).map((r) => [r.campaign!.id, r.campaign!])).values()].map((c) => ({
    id: c.id,
    name: c.name,
    status: c.status,
    sequenceName: c.sequence.name,
    people: campaignRows.filter((r) => r.campaignId === c.id).length,
    replied: campaignRows.filter((r) => r.campaignId === c.id && (r.status === 'REPLIED' || r.status === 'MEETING')).length,
  }));

  const timeline: AccountTimelineItem[] = [
    ...touches.map<AccountTimelineItem>((t) => ({
      at: t.occurredAt,
      kind: 'touch',
      title: t.summary,
      detail: t.actorLabel,
      fields: t.actorLabel ? [{ label: 'By', value: t.actorLabel }] : [],
      personId: t.personId,
      personName: nameById.get(t.personId!) ?? null,
      href: `/people/${t.personId}`,
      tone: t.direction === 'INBOUND' ? 'in' : 'out',
      icon: t.channel,
    })),
    ...meetings.map<AccountTimelineItem>((m) => ({
      at: m.occurredAt,
      kind: 'meeting',
      title: m.title,
      detail: (() => {
        const n = m.attendees.filter((a) => a.external).length;
        return `${n} external attendee${n === 1 ? '' : 's'}`;
      })(),
      fields: [{ label: 'External attendees', value: String(m.attendees.filter((a) => a.external).length) }],
      personId: null,
      personName: null,
      href: `/meetings/${m.id}`,
      tone: 'neutral',
      icon: 'MEETING',
    })),
    ...tasks
      .filter((t) => t.state !== 'PENDING')
      .map<AccountTimelineItem>((t) => ({
        at: t.completedAt ?? t.updatedAt,
        kind: 'task',
        title: `${t.label} ${t.state.toLowerCase()}${t.disposition ? ` · ${t.disposition}` : ''}`,
        detail: t.note ?? t.skipReason ?? t.fo.name,
        fields: [t.skipReason ? { label: 'Reason', value: t.skipReason } : null, t.note ? { label: 'Note', value: t.note } : null, { label: 'By', value: t.fo.name }].filter((f): f is { label: string; value: string } => Boolean(f)),
        personId: t.enrollment.personId,
        personName: nameById.get(t.enrollment.personId!) ?? null,
        href: `/people/${t.enrollment.personId}`,
        tone: 'out',
        icon: t.action,
      })),
    ...audit
      .filter((a) => ['enrolled', 'replied', 'meeting', 'exited', 'completed', 'paused', 'resumed', 'finished'].includes(a.action))
      .map<AccountTimelineItem>((a) => {
        const p = enrollmentPerson.get(a.entityId);
        // Same plain-language rendering as the person timeline and the activity feed. The actor
        // goes in the detail line, not the title: "Replied" is about the prospect, and saying
        // "Replied by reconcile" would credit the observer with the reply.
        const said = describeAudit(a.action, a.details as Record<string, unknown> | null, null);
        return {
          at: a.createdAt,
          kind: 'state',
          title: said.title,
          detail: auditDetailText([...said.fields, ...(a.actorLabel ? [{ label: 'By', value: a.actorLabel }] : [])]),
          fields: [...said.fields, ...(a.actorLabel ? [{ label: 'By', value: a.actorLabel }] : [])],
          personId: p?.id ?? null,
          personName: p?.name ?? null,
          href: p ? `/people/${p.id}` : null,
          tone: 'neutral',
          icon: 'STATE',
        };
      }),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());

  // Held work is not open work: a paused enrollment's touches appear in no task list, so
  // counting them here would promise the FO something they cannot open.
  const openTasks = tasks.filter((t) => t.state === 'PENDING' && t.enrollment.status !== 'PAUSED');
  const inCampaign = await liveCampaignMemberIds();
  // N004: the reply rule and the account's people together (AND): spread, the rule's own personId
  // replaced the account's list and the tile showed the whole workspace. Copies are left out (8.14).
  const inboundReplies = await prisma.touch.count({ where: { AND: [REPLY_TOUCH_WHERE, COUNTED_TOUCH, { personId: { in: accountPeople.map((p) => p.id) }, person: { deletedAt: null } }] } });
  return {
    company,
    blocked: blocked ? { reason: blocked.reason, byName: blocked.blockedBy?.name ?? null, at: blocked.createdAt } : null,
    ownerName: company.ownerMemberId ? memberName.get(company.ownerMemberId) ?? null : null,
    people: accountPeople,
    meetings,
    campaigns,
    timeline,
    openTasks: openTasks.map((t) => ({
      id: t.id,
      label: t.label,
      action: t.action,
      due: t.snoozedTo ?? t.dueDate,
      foName: t.fo.name,
      personId: t.enrollment.personId!,
      personName: nameById.get(t.enrollment.personId!) ?? '',
    })),
    stats: {
      people: accountPeople.length,
      inSequence: accountPeople.filter((p) => (p.enrollment && (p.enrollment.status === 'ACTIVE' || p.enrollment.status === 'PAUSED')) || inCampaign.has(p.id)).length,
      replied: inboundReplies,
      meetings: meetings.length,
      touches: accountPeople.reduce((sum, person) => sum + person.touches, 0),
      openTasks: openTasks.length,
    },
    mine: Boolean(user.twentyMemberId && company.ownerMemberId === user.twentyMemberId) || accountPeople.some((p) => p.enrollment?.foUserId === user.id),
  };
}
