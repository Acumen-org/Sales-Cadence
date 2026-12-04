import { prisma } from './db';
import { directoryRules, externalWhereFrom } from './internal-organizations';
import { dialRows, heldRows, replyRows, sentRows } from './outreach/metrics';
import { productRank, type Channel } from './report-keys';

/**
 * Reports' two tier tabs (owner, 4 Dec 2026): are the best contacts being worked, and who moved
 * between tiers. Both read CRM contacts only (cold contacts have no tier) and leave out contacts
 * with no tier ("No tier is not something we care for").
 *
 * A contact belongs to the pod in its CRM pod field and to the FO who owns it in the CRM: the pod
 * and FO filters mean whose contacts they are, whoever did the work. Contacted means at least one
 * piece of outreach went out to the contact in the period, whoever did it: a step or next step done,
 * a call out, an email or message seen going out, or the CRM's own last email or call stamp.
 */

export const TIERS = ['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4'] as const;
export type Tier = (typeof TIERS)[number];
export const isTier = (v: string | null | undefined): v is Tier => (TIERS as readonly string[]).includes(v ?? '');
/** LEVEL_1 is Tier 1; a lower number is a better tier. */
export const tierNumber = (t: Tier) => Number(t.slice(-1));
export const parseTier = (v: string | undefined): Tier => (v && /^[1-4]$/.test(v) ? (`LEVEL_${v}` as Tier) : 'LEVEL_1');

type Window = { from: Date; to: Date };
type Scope = { podId: string | null; foUserId: string | null };
const between = (w: Window) => ({ gte: w.from, lt: w.to });
const inside = (at: Date | null | undefined, w: Window) => Boolean(at && at >= w.from && at < w.to);

/** Whose contacts: the pods by their CRM value, and the FOs by their CRM member id. */
async function owners() {
  const [pods, users] = await Promise.all([
    prisma.pod.findMany({ where: { archived: false }, select: { id: true, name: true, podOwnerValue: true }, orderBy: { name: 'asc' } }),
    prisma.user.findMany({ where: { twentyMemberId: { not: null } }, select: { id: true, name: true, active: true, twentyMemberId: true } }),
  ]);
  const podByValue = new Map(pods.map((p) => [p.podOwnerValue, p]));
  const userByMember = new Map(users.map((u) => [u.twentyMemberId!, u]));
  return {
    pods,
    podOf: (value: string | null) => (value ? podByValue.get(value) ?? null : null),
    foOf: (member: string | null) => (member ? userByMember.get(member) ?? null : null),
    userName: (u: { name: string; active: boolean }) => (u.active ? u.name : `${u.name} (removed)`),
  };
}

type Contact = { id: string; name: string; company: string | null; tier: Tier; podId: string | null; podName: string | null; foId: string | null; foName: string | null; lastEmailAt: Date | null; lastCallAt: Date | null };

/** Every CRM contact with a tier, in the prospect directory, with its pod and FO. */
async function tieredContacts(scope: Scope): Promise<Contact[]> {
  const [o, rules] = await Promise.all([owners(), directoryRules()]);
  const rows = await prisma.personCache.findMany({
    where: { AND: [{ deletedAt: null, tier: { in: [...TIERS] } }, externalWhereFrom(rules)] },
    select: { id: true, firstName: true, lastName: true, companyName: true, tier: true, podOwner: true, ownerMemberId: true, lastEmailAt: true, lastCallAt: true },
  });
  return rows.flatMap((p) => {
    const pod = o.podOf(p.podOwner);
    const fo = o.foOf(p.ownerMemberId);
    if (scope.podId && pod?.id !== scope.podId) return [];
    if (scope.foUserId && fo?.id !== scope.foUserId) return [];
    return [{ id: p.id, name: `${p.firstName} ${p.lastName}`.trim() || 'No name', company: p.companyName, tier: p.tier as Tier, podId: pod?.id ?? null, podName: pod?.name ?? null, foId: fo?.id ?? null, foName: fo ? o.userName(fo) : null, lastEmailAt: p.lastEmailAt, lastCallAt: p.lastCallAt }];
  });
}

/**
 * When each contact was last contacted, before `before` when given: the latest outreach of any kind
 * Cadence or the CRM knows of. One read per source, whatever the number of contacts.
 */
export async function lastContacts(personIds: string[], before?: Date): Promise<Map<string, Date>> {
  const last = new Map<string, Date>();
  if (!personIds.length) return last;
  const keep = (id: string | null, at: Date | null | undefined) => {
    if (!id || !at || (before && at >= before)) return;
    const seen = last.get(id);
    if (!seen || at > seen) last.set(id, at);
  };
  const upTo = before ? { lt: before } : undefined;
  for (let i = 0; i < personIds.length; i += 5000) {
    const ids = personIds.slice(i, i + 5000);
    const [touches, calls, steps, nexts, stamps] = await Promise.all([
      prisma.touch.groupBy({ by: ['personId'], where: { personId: { in: ids }, direction: 'OUTBOUND', copyOfTouchId: null, ...(upTo ? { occurredAt: upTo } : {}) }, _max: { occurredAt: true } }),
      prisma.callLog.groupBy({ by: ['personId'], where: { personId: { in: ids }, direction: 'OUTBOUND', discardedAt: null, ...(upTo ? { startedAt: upTo } : {}) }, _max: { startedAt: true } }),
      prisma.enrollment.findMany({ where: { personId: { in: ids }, tasks: { some: { state: 'DONE', ...(upTo ? { completedAt: upTo } : {}) } } }, select: { personId: true, tasks: { where: { state: 'DONE', ...(upTo ? { completedAt: upTo } : {}) }, select: { completedAt: true }, orderBy: { completedAt: 'desc' }, take: 1 } } }),
      prisma.nextAction.groupBy({ by: ['personId'], where: { personId: { in: ids }, kind: 'ACTION', lastDoneAt: upTo ?? { not: null } }, _max: { lastDoneAt: true } }),
      prisma.personCache.findMany({ where: { id: { in: ids } }, select: { id: true, lastEmailAt: true, lastCallAt: true } }),
    ]);
    for (const t of touches) keep(t.personId, t._max.occurredAt);
    for (const c of calls) keep(c.personId, c._max.startedAt);
    for (const e of steps) keep(e.personId, e.tasks[0]?.completedAt);
    for (const n of nexts) keep(n.personId, n._max.lastDoneAt);
    for (const p of stamps) { keep(p.id, p.lastEmailAt); keep(p.id, p.lastCallAt); }
  }
  return last;
}

/** The contacts reached in each window, and what went out and came back in the first. */
async function contactEvidence(current: Window, previous: Window, now: Date) {
  const span: Window = { from: previous.from < current.from ? previous.from : current.from, to: current.to > previous.to ? current.to : previous.to };
  const [sent, dials, touches, replies, held] = await Promise.all([
    sentRows('all', span, { pods: false }),
    dialRows('all', span, { pods: false }),
    prisma.touch.findMany({ where: { personId: { not: null }, direction: 'OUTBOUND', copyOfTouchId: null, occurredAt: between(span) }, select: { personId: true, occurredAt: true } }),
    replyRows('all', current, { pods: false }),
    heldRows('all', current, now),
  ]);
  const now_ = new Set<string>();
  const before = new Set<string>();
  const mark = (id: string | null, at: Date) => {
    if (!id) return;
    if (inside(at, current)) now_.add(id);
    if (inside(at, previous)) before.add(id);
  };
  for (const r of sent) mark(r.personId, r.at);
  for (const r of dials) mark(r.personId, r.at);
  for (const t of touches) mark(t.personId, t.occurredAt);
  const channels = new Map<string, Record<Channel, number>>();
  for (const r of sent) {
    if (!r.personId || !inside(r.at, current)) continue;
    const c = channels.get(r.personId) ?? { EMAIL: 0, CALL: 0, LINKEDIN: 0 };
    c[r.channel] += 1;
    channels.set(r.personId, c);
  }
  const count = (rows: Array<{ personId: string | null }>) => {
    const m = new Map<string, number>();
    for (const r of rows) if (r.personId) m.set(r.personId, (m.get(r.personId) ?? 0) + 1);
    return m;
  };
  return { contacted: now_, contactedBefore: before, channels, replies: count(replies), meetings: count(held) };
}

export type TierFigures = { contacts: number; contacted: number; contactedBefore: number; emails: number; calls: number; linkedin: number; replies: number; meetings: number };
const emptyFigures = (): TierFigures => ({ contacts: 0, contacted: 0, contactedBefore: 0, emails: 0, calls: 0, linkedin: 0, replies: 0, meetings: 0 });
export type TierGroupRow = TierFigures & { key: string; label: string; kind: 'pod' | 'fo' | 'total'; foId: string | null };
export type NotContacted = { id: string; name: string; company: string | null; podName: string | null; foName: string | null; lastContactedAt: Date | null };

export type TierActivity = {
  tier: Tier;
  byTier: Array<TierFigures & { tier: Tier }>;
  /** The chosen tier one level down from the filters: pods, a pod's FOs, or nothing for one FO. */
  groups: TierGroupRow[];
  groupKind: 'pod' | 'fo' | null;
  notContacted: NotContacted[];
  notContactedTotal: number;
};

/** Tier activity: of each tier's contacts, how many were contacted in the period, and who was not. */
export async function tierActivity(opts: { scope: Scope; tier: Tier; current: Window; previous: Window; listLimit: number; now?: Date }): Promise<TierActivity> {
  const now = opts.now ?? new Date();
  const [contacts, evidence] = await Promise.all([tieredContacts(opts.scope), contactEvidence(opts.current, opts.previous, now)]);
  const add = (f: TierFigures, c: Contact) => {
    f.contacts += 1;
    if (evidence.contacted.has(c.id)) f.contacted += 1;
    if (evidence.contactedBefore.has(c.id)) f.contactedBefore += 1;
    const ch = evidence.channels.get(c.id);
    if (ch) { f.emails += ch.EMAIL; f.calls += ch.CALL; f.linkedin += ch.LINKEDIN; }
    f.replies += evidence.replies.get(c.id) ?? 0;
    f.meetings += evidence.meetings.get(c.id) ?? 0;
  };
  const byTier = TIERS.map((tier) => ({ tier, ...emptyFigures() }));
  for (const c of contacts) add(byTier[tierNumber(c.tier) - 1], c);

  const chosen = contacts.filter((c) => c.tier === opts.tier);
  const groupKind: TierActivity['groupKind'] = opts.scope.foUserId ? null : opts.scope.podId ? 'fo' : 'pod';
  const groups: TierGroupRow[] = [];
  if (groupKind) {
    const rows = new Map<string, TierGroupRow>();
    for (const c of chosen) {
      const key = groupKind === 'pod' ? c.podId ?? 'none' : c.foId ?? 'none';
      const label = groupKind === 'pod' ? c.podName ?? 'No pod' : c.foName ?? 'No owner';
      let row = rows.get(key);
      if (!row) { row = { key, label, kind: groupKind, foId: groupKind === 'fo' ? c.foId : null, ...emptyFigures() }; rows.set(key, row); }
      add(row, c);
    }
    // Every pod is listed, even one with none of this tier, so a missing row never reads as a missing pod.
    if (groupKind === 'pod') for (const p of (await owners()).pods) if (!rows.has(p.id)) rows.set(p.id, { key: p.id, label: p.name, kind: 'pod', foId: null, ...emptyFigures() });
    groups.push(...[...rows.values()].sort((a, b) => (a.key === 'none' ? 1 : 0) - (b.key === 'none' ? 1 : 0) || a.label.localeCompare(b.label)));
    const total: TierGroupRow = { key: 'total', label: groupKind === 'pod' ? 'Everyone' : 'Whole pod', kind: 'total', foId: null, ...emptyFigures() };
    for (const c of chosen) add(total, c);
    groups.push(total);
  }

  const waiting = chosen.filter((c) => !evidence.contacted.has(c.id));
  const last = await lastContacts(waiting.map((c) => c.id), opts.current.from);
  // Longest wait first: never contacted, then the oldest last contact.
  const notContacted = waiting
    .map((c) => ({ id: c.id, name: c.name, company: c.company, podName: c.podName, foName: c.foName, lastContactedAt: last.get(c.id) ?? null }))
    .sort((a, b) => (a.lastContactedAt?.getTime() ?? 0) - (b.lastContactedAt?.getTime() ?? 0) || a.name.localeCompare(b.name));
  return { tier: opts.tier, byTier, groups, groupKind, notContacted: notContacted.slice(0, opts.listLimit), notContactedTotal: notContacted.length };
}

export type ProductInterestRow = { product: string; interested: number; tier1: number; contacted: number; contactedBefore: number };

/**
 * Reports > Products (owner, 4 Dec 2026): of the CRM contacts whose product interest names each
 * product (today's interest, the pod and FO that own them), how many there are, how many are Tier 1,
 * and how many were contacted in the period and in the one before, as Tier activity counts contact.
 */
export async function productInterest(opts: { scope: Scope; current: Window; previous: Window; now?: Date }): Promise<ProductInterestRow[]> {
  const [o, rules] = await Promise.all([owners(), directoryRules()]);
  const [rows, evidence] = await Promise.all([
    prisma.personCache.findMany({
      where: { AND: [{ deletedAt: null, productInterest: { isEmpty: false } }, externalWhereFrom(rules)] },
      select: { id: true, productInterest: true, tier: true, podOwner: true, ownerMemberId: true },
    }),
    contactEvidence(opts.current, opts.previous, opts.now ?? new Date()),
  ]);
  const by = new Map<string, ProductInterestRow>();
  for (const p of rows) {
    if (opts.scope.podId && o.podOf(p.podOwner)?.id !== opts.scope.podId) continue;
    if (opts.scope.foUserId && o.foOf(p.ownerMemberId)?.id !== opts.scope.foUserId) continue;
    for (const product of new Set(p.productInterest)) {
      const r = by.get(product) ?? { product, interested: 0, tier1: 0, contacted: 0, contactedBefore: 0 };
      r.interested += 1;
      if (p.tier === 'LEVEL_1') r.tier1 += 1;
      if (evidence.contacted.has(p.id)) r.contacted += 1;
      if (evidence.contactedBefore.has(p.id)) r.contactedBefore += 1;
      by.set(product, r);
    }
  }
  return [...by.values()].sort((a, b) => productRank(a.product) - productRank(b.product) || a.product.localeCompare(b.product));
}

/** Since when tier changes are on record (migration 20261204120000_tier_history). */
export async function tierHistorySince(): Promise<Date> {
  const row = await prisma.setting.findUnique({ where: { key: 'tierHistorySince' } });
  const at = typeof row?.value === 'string' ? new Date(row.value) : null;
  return at && !Number.isNaN(at.getTime()) ? at : new Date();
}

export type TierMove = 'up' | 'down';
export type TierChangeRow = { id: string; personId: string; name: string; company: string | null; from: Tier; to: Tier; move: TierMove; at: Date; podName: string | null; foName: string | null; contactedSince: Date | null };
export type TierChangeCounts = { up: number; down: number; intoTier1: number; outOfTier1: number };
export type TierChanges = {
  recordedSince: Date;
  changes: TierChangeRow[];
  counts: TierChangeCounts;
  /** The same counts for the period before, when the record reaches back that far. */
  previousCounts: TierChangeCounts | null;
  /** Each tier now, and what the period moved in and out of it. */
  tiers: Array<{ tier: Tier; contacts: number; cameIn: number; wentOut: number }>;
  /** Of the contacts with a tier now, how many changed tier in the period (and in the period before, when on record). */
  share: { changed: number; contacts: number; changedBefore: number | null };
  groups: Array<TierChangeCounts & { key: string; label: string; kind: 'pod' | 'fo' | 'total'; foId: string | null; changed: number; contacts: number }>;
  groupKind: 'pod' | 'fo' | null;
};

const countsOf = (rows: Array<{ from: Tier; to: Tier }>): TierChangeCounts => ({
  up: rows.filter((r) => tierNumber(r.to) < tierNumber(r.from)).length,
  down: rows.filter((r) => tierNumber(r.to) > tierNumber(r.from)).length,
  intoTier1: rows.filter((r) => r.to === 'LEVEL_1').length,
  outOfTier1: rows.filter((r) => r.from === 'LEVEL_1').length,
});

/**
 * One move per contact in the period: from the tier it had before its first change to the tier after
 * its last, dated by the last. A contact that ended where it started is left out (owner, 4 Dec 2026):
 * a tier changed and changed back is not a change. Rows come newest first and stay so.
 */
export function netMoves<R extends { personId: string; from: Tier; to: Tier; move: TierMove }>(rows: R[]): R[] {
  const first = new Map<string, Tier>();
  for (const r of rows) first.set(r.personId, r.from); // the oldest row is seen last
  const seen = new Set<string>();
  const out: R[] = [];
  for (const r of rows) {
    if (seen.has(r.personId)) continue;
    seen.add(r.personId);
    const from = first.get(r.personId)!;
    if (from === r.to) continue;
    out.push({ ...r, from, move: tierNumber(r.to) < tierNumber(from) ? 'up' : 'down' });
  }
  return out;
}

/**
 * Tier changes in the period: each contact's move between Tier 1 and Tier 4, newest first, with
 * whether the contact has been contacted since. A contact getting its first tier or losing its tier
 * is left out, and so is one that ended the period on the tier it started with.
 */
export async function tierChanges(opts: { scope: Scope; current: Window; previous: Window }): Promise<TierChanges> {
  const [recordedSince, o, rules, contacts] = await Promise.all([tierHistorySince(), owners(), directoryRules(), tieredContacts(opts.scope)]);
  const read = (w: Window) => prisma.tierChange.findMany({
    where: { changedAt: between(w), fromTier: { in: [...TIERS] }, toTier: { in: [...TIERS] }, person: { AND: [{ deletedAt: null }, externalWhereFrom(rules)] } },
    select: { id: true, personId: true, fromTier: true, toTier: true, changedAt: true, person: { select: { firstName: true, lastName: true, companyName: true, podOwner: true, ownerMemberId: true } } },
    orderBy: { changedAt: 'desc' },
  });
  const reachesBack = opts.previous.from >= recordedSince;
  const [now, before] = await Promise.all([read(opts.current), reachesBack ? read(opts.previous) : Promise.resolve(null)]);
  const shape = (rows: Awaited<ReturnType<typeof read>>) => rows.flatMap((r) => {
    const pod = o.podOf(r.person.podOwner);
    const fo = o.foOf(r.person.ownerMemberId);
    if (opts.scope.podId && pod?.id !== opts.scope.podId) return [];
    if (opts.scope.foUserId && fo?.id !== opts.scope.foUserId) return [];
    const from = r.fromTier as Tier, to = r.toTier as Tier;
    return [{ id: r.id, personId: r.personId, name: `${r.person.firstName} ${r.person.lastName}`.trim() || 'No name', company: r.person.companyName, from, to, move: (tierNumber(to) < tierNumber(from) ? 'up' : 'down') as TierMove, at: r.changedAt, podId: pod?.id ?? null, podName: pod?.name ?? null, foId: fo?.id ?? null, foName: fo ? o.userName(fo) : null }];
  });
  const shapeNet = (found: Awaited<ReturnType<typeof read>>) => netMoves(shape(found));
  const rows = shapeNet(now);
  const previousRows = before ? shapeNet(before) : null;
  const last = await lastContacts([...new Set(rows.map((r) => r.personId))]);
  const changes: TierChangeRow[] = rows.map(({ podId: _p, foId: _f, ...r }) => { const l = last.get(r.personId) ?? null; return { ...r, contactedSince: l && l > r.at ? l : null }; });

  const tiers = TIERS.map((tier) => ({ tier, contacts: contacts.filter((c) => c.tier === tier).length, cameIn: rows.filter((r) => r.to === tier).length, wentOut: rows.filter((r) => r.from === tier).length }));
  const groupKind: TierChanges['groupKind'] = opts.scope.foUserId ? null : opts.scope.podId ? 'fo' : 'pod';
  const groups: TierChanges['groups'] = [];
  if (groupKind) {
    const keys = new Map<string, { label: string; foId: string | null; rows: typeof rows; contacts: number }>();
    if (groupKind === 'pod') for (const p of o.pods) keys.set(p.id, { label: p.name, foId: null, rows: [], contacts: 0 });
    const keyOf = (x: { podId: string | null; foId: string | null }) => (groupKind === 'pod' ? x.podId ?? 'none' : x.foId ?? 'none');
    for (const r of rows) {
      const key = keyOf(r);
      const g = keys.get(key) ?? { label: groupKind === 'pod' ? r.podName ?? 'No pod' : r.foName ?? 'No owner', foId: groupKind === 'fo' ? r.foId : null, rows: [], contacts: 0 };
      g.rows.push(r);
      keys.set(key, g);
    }
    // Every contact with a tier counts toward its pod's or FO's share; a pod's FOs are everyone who owns one, even with no change.
    for (const c of contacts) {
      const key = keyOf(c);
      const g = keys.get(key) ?? { label: groupKind === 'pod' ? c.podName ?? 'No pod' : c.foName ?? 'No owner', foId: groupKind === 'fo' ? c.foId : null, rows: [], contacts: 0 };
      g.contacts += 1;
      keys.set(key, g);
    }
    for (const [key, g] of [...keys.entries()].sort((a, b) => (a[0] === 'none' ? 1 : 0) - (b[0] === 'none' ? 1 : 0) || a[1].label.localeCompare(b[1].label))) groups.push({ key, label: g.label, kind: groupKind, foId: g.foId, ...countsOf(g.rows), changed: g.rows.length, contacts: g.contacts });
    groups.push({ key: 'total', label: groupKind === 'pod' ? 'Everyone' : 'Whole pod', kind: 'total', foId: null, ...countsOf(rows), changed: rows.length, contacts: contacts.length });
  }
  const share = { changed: rows.length, contacts: contacts.length, changedBefore: previousRows ? previousRows.length : null };
  return { recordedSince, changes, counts: countsOf(rows), previousCounts: previousRows ? countsOf(previousRows) : null, share, tiers, groups, groupKind };
}
