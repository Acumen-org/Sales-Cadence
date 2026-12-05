import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { prisma } from '@/lib/db';
import { reportingRange } from '@/lib/reports-query';
import { productInterest, tierActivity, tierChanges, lastContacts } from '@/lib/reports-tiers';
import { productsDiscussed } from '@/lib/calls/analytics';
import { parseMove } from '@/lib/report-keys';
import { overdueByPerson } from '@/lib/overdue-by-person';
import { REPORT_EXPORT_STYLES } from '@/lib/report-export-styles';
import { CampaignsView, ProductsView, TierActivityView, TierChangesView } from '@/components/reports/report-views';
import { buildReports } from '@/lib/reports-query';
import { resetDb, seedBasics, type Basics } from './helpers/db';

/**
 * Reports > Tier activity and Tier changes (owner, 4 Dec 2026): "what contacts got their tier
 * changed from what to what in the past 2 weeks, 1 month, 3 months", and "the activity of tier 1",
 * pod level and FO level.
 */

const TODAY = '2026-11-20';
const NOW = new Date('2026-11-20T18:00:00Z');
const CURRENT = reportingRange('2026-11-07', '2026-11-20', TODAY);
const BEFORE = reportingRange('2026-10-24', '2026-11-06', TODAY);
const win = (r: typeof CURRENT) => ({ from: r.fromInstant, to: r.toInstant });
const params = { tab: 'tiers' as const, from: CURRENT.from, to: CURRENT.to, custom: false, pod: '', fo: '', audience: 'all' as const, tier: '1', kind: 'all', move: '', more: false, rank: 'rate' };

describe('tier history', () => {
  let b: Basics;
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
  });

  it('the database records a change of tier, from what to what, and never a first sync or an unchanged save', async () => {
    expect(await prisma.tierChange.count()).toBe(0);
    const p = await prisma.personCache.findFirstOrThrow({ where: { tier: 'LEVEL_3' }, orderBy: { id: 'asc' } });
    await prisma.personCache.update({ where: { id: p.id }, data: { tier: 'LEVEL_3', firstName: 'Same' } });
    expect(await prisma.tierChange.count()).toBe(0);
    await prisma.personCache.update({ where: { id: p.id }, data: { tier: 'LEVEL_1', twentyUpdatedAt: new Date('2026-11-10T15:00:00Z') } });
    const [c] = await prisma.tierChange.findMany();
    expect(c).toEqual(expect.objectContaining({ personId: p.id, fromTier: 'LEVEL_3', toTier: 'LEVEL_1', source: 'sync', changedAt: new Date('2026-11-10T15:00:00Z') }));
    // updateMany, as the CRM sync writes, is caught the same way.
    await prisma.personCache.updateMany({ where: { id: p.id }, data: { tier: null } });
    expect((await prisma.tierChange.findMany({ orderBy: { createdAt: 'asc' } })).map((x) => [x.fromTier, x.toTier])).toEqual([['LEVEL_3', 'LEVEL_1'], ['LEVEL_1', null]]);
  });

  it('Tier changes lists moves between tiers in the period, with whether the contact was contacted since, by pod and by FO', async () => {
    const people = await prisma.personCache.findMany({ where: { tier: { in: ['LEVEL_2', 'LEVEL_3'] }, podOwner: 'ALISA' }, orderBy: { id: 'asc' }, take: 3 });
    expect(people.length).toBe(3);
    const [up, down, earlier] = people;
    await prisma.personCache.update({ where: { id: up.id }, data: { tier: 'LEVEL_1', twentyUpdatedAt: new Date('2026-11-10T15:00:00Z') } });
    await prisma.personCache.update({ where: { id: down.id }, data: { tier: 'LEVEL_4', twentyUpdatedAt: new Date('2026-11-12T15:00:00Z') } });
    await prisma.personCache.update({ where: { id: earlier.id }, data: { tier: 'LEVEL_1', twentyUpdatedAt: new Date('2026-10-28T15:00:00Z') } });
    // A contact given its first tier is not listed.
    const untiered = await prisma.personCache.findFirstOrThrow({ where: { podOwner: 'ALISA', id: { notIn: people.map((p) => p.id) } } });
    await prisma.personCache.update({ where: { id: untiered.id }, data: { tier: null } });
    await prisma.personCache.update({ where: { id: untiered.id }, data: { tier: 'LEVEL_2', twentyUpdatedAt: new Date('2026-11-11T15:00:00Z') } });
    // Contacted after the move.
    await prisma.touch.create({ data: { personId: up.id, channel: 'EMAIL', direction: 'OUTBOUND', occurredAt: new Date('2026-11-14T15:00:00Z'), summary: 'Email', externalId: 'touch:up' } });
    await prisma.setting.upsert({ where: { key: 'tierHistorySince' }, create: { key: 'tierHistorySince', value: '2026-10-01T00:00:00Z' }, update: { value: '2026-10-01T00:00:00Z' } });

    const all = await tierChanges({ scope: { podId: null, foUserId: null }, current: win(CURRENT), previous: win(BEFORE) });
    expect(all.changes.map((c) => [c.personId, c.from, c.to, c.move])).toEqual([[down.id, down.tier, 'LEVEL_4', 'down'], [up.id, up.tier, 'LEVEL_1', 'up']]);
    expect(all.changes.find((c) => c.personId === up.id)?.contactedSince).toEqual(new Date('2026-11-14T15:00:00Z'));
    expect(all.changes.find((c) => c.personId === down.id)?.contactedSince).toBeNull();
    expect(all.counts).toEqual({ up: 1, down: 1, intoTier1: 1, outOfTier1: 0 });
    // The period before is on record, so the figures say how they moved.
    expect(all.previousCounts).toEqual({ up: 1, down: 0, intoTier1: 1, outOfTier1: 0 });
    expect(all.groups.find((g) => g.key === b.pods.Alisa.id)).toEqual(expect.objectContaining({ up: 1, down: 1 }));
    expect(all.groups.at(-1)).toEqual(expect.objectContaining({ key: 'total', label: 'Everyone', up: 1, down: 1 }));
    // Pod level: the pod's FOs; another pod: nothing.
    const pod = await tierChanges({ scope: { podId: b.pods.Alisa.id, foUserId: null }, current: win(CURRENT), previous: win(BEFORE) });
    expect(pod.groupKind).toBe('fo');
    expect(pod.changes).toHaveLength(2);
    expect((await tierChanges({ scope: { podId: b.pods.Andrew.id, foUserId: null }, current: win(CURRENT), previous: win(BEFORE) })).changes).toHaveLength(0);

    const html = renderToStaticMarkup(createElement(TierChangesView, { data: all, params: { ...params, tab: 'tier-changes' }, podName: null, nav: null }));
    expect(html).toContain('Tier changes are recorded since');
    expect(html).toContain('Not yet');
    expect(html).not.toMatch(/No tier|LEVEL_/);
  });

  it('a contact that ended where it started is not a change; several moves are one, from the first tier to the last; the share of contacts changed', async () => {
    const [back, twice, once] = await prisma.personCache.findMany({ where: { tier: 'LEVEL_2', podOwner: 'ALISA' }, orderBy: { id: 'asc' }, take: 3 });
    expect(once).toBeDefined();
    const set = (id: string, tier: string, at: string) => prisma.personCache.update({ where: { id }, data: { tier, twentyUpdatedAt: new Date(at) } });
    // Down on the 30th, back on the 1st: no change at all.
    await set(back.id, 'LEVEL_3', '2026-11-10T15:00:00Z');
    await set(back.id, 'LEVEL_2', '2026-11-11T15:00:00Z');
    // Tier 2 to 3, then 3 to 4: one move, Tier 2 to Tier 4, dated by the last.
    await set(twice.id, 'LEVEL_3', '2026-11-10T15:00:00Z');
    await set(twice.id, 'LEVEL_4', '2026-11-12T15:00:00Z');
    await set(once.id, 'LEVEL_1', '2026-11-13T15:00:00Z');
    // In the period before, the same contact went down and came back: nothing there either.
    await prisma.tierChange.createMany({ data: [
      { id: 'b1', personId: once.id, fromTier: 'LEVEL_2', toTier: 'LEVEL_3', changedAt: new Date('2026-10-28T15:00:00Z'), source: 'crm_history' },
      { id: 'b2', personId: once.id, fromTier: 'LEVEL_3', toTier: 'LEVEL_2', changedAt: new Date('2026-10-29T15:00:00Z'), source: 'crm_history' },
      { id: 'b3', personId: twice.id, fromTier: 'LEVEL_1', toTier: 'LEVEL_2', changedAt: new Date('2026-10-30T15:00:00Z'), source: 'crm_history' },
    ] });
    await prisma.setting.upsert({ where: { key: 'tierHistorySince' }, create: { key: 'tierHistorySince', value: '2026-10-01T00:00:00Z' }, update: { value: '2026-10-01T00:00:00Z' } });

    const all = await tierChanges({ scope: { podId: null, foUserId: null }, current: win(CURRENT), previous: win(BEFORE) });
    expect(all.changes.map((c) => [c.personId, c.from, c.to, c.move, c.at])).toEqual([
      [once.id, 'LEVEL_2', 'LEVEL_1', 'up', new Date('2026-11-13T15:00:00Z')],
      [twice.id, 'LEVEL_2', 'LEVEL_4', 'down', new Date('2026-11-12T15:00:00Z')],
    ]);
    expect(all.counts).toEqual({ up: 1, down: 1, intoTier1: 1, outOfTier1: 0 });
    expect(all.previousCounts).toEqual({ up: 0, down: 1, intoTier1: 0, outOfTier1: 1 });
    expect(all.tiers.find((t) => t.tier === 'LEVEL_3')).toEqual(expect.objectContaining({ cameIn: 0, wentOut: 0 }));
    const tiered = await prisma.personCache.count({ where: { deletedAt: null, tier: { in: ['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4'] } } });
    expect(all.share).toEqual({ changed: 2, contacts: all.groups.at(-1)!.contacts, changedBefore: 1 });
    expect(all.share.contacts).toBeLessThanOrEqual(tiered);
    const alisa = all.groups.find((g) => g.key === b.pods.Alisa.id)!;
    expect(alisa).toEqual(expect.objectContaining({ changed: 2 }));
    expect(alisa.contacts).toBeGreaterThanOrEqual(3);
    expect(all.groups.reduce((n, g) => n + (g.kind === 'total' ? 0 : g.contacts), 0)).toBe(all.share.contacts);
    // Each FO of the pod has their share.
    const pod = await tierChanges({ scope: { podId: b.pods.Alisa.id, foUserId: null }, current: win(CURRENT), previous: win(BEFORE) });
    expect(pod.groups.filter((g) => g.kind === 'fo').reduce((n, g) => n + g.changed, 0)).toBe(2);

    const html = renderToStaticMarkup(createElement(TierChangesView, { data: all, params: { ...params, tab: 'tier-changes' }, podName: null, nav: null }));
    expect(html).toContain('Tiers changed');
    expect(html).toMatch(/Tiers changed<\/div><div class="rx-v">[\d.]+%/);
  });

  it('Tier activity: of each tier, how many were contacted in the period and who was not, longest wait first', async () => {
    const tier1 = await prisma.personCache.findMany({ where: { tier: 'LEVEL_1', deletedAt: null }, orderBy: { id: 'asc' } });
    expect(tier1.length).toBeGreaterThan(2);
    const [reached, before, never] = tier1;
    await prisma.touch.create({ data: { personId: reached.id, channel: 'EMAIL', direction: 'OUTBOUND', occurredAt: new Date('2026-11-12T15:00:00Z'), summary: 'Email', externalId: 'touch:a' } });
    await prisma.touch.create({ data: { personId: before.id, channel: 'CALL', direction: 'OUTBOUND', occurredAt: new Date('2026-10-30T15:00:00Z'), summary: 'Call', externalId: 'touch:b' } });
    // An email that came in is not contact.
    await prisma.touch.create({ data: { personId: never.id, channel: 'EMAIL', direction: 'INBOUND', occurredAt: new Date('2026-11-12T15:00:00Z'), summary: 'Reply', externalId: 'touch:c' } });
    const a = await tierActivity({ scope: { podId: null, foUserId: null }, tier: 'LEVEL_1', current: win(CURRENT), previous: win(BEFORE), listLimit: 500, now: NOW });
    const t1 = a.byTier[0];
    expect(t1).toEqual(expect.objectContaining({ tier: 'LEVEL_1', contacts: tier1.length, contacted: 1, contactedBefore: 1 }));
    expect(a.notContactedTotal).toBe(tier1.length - 1);
    expect(a.notContacted.map((c) => c.id)).not.toContain(reached.id);
    // The one contacted before the period waited least, so it comes last; its last contact is known.
    expect(a.notContacted.at(-1)).toEqual(expect.objectContaining({ id: before.id, lastContactedAt: new Date('2026-10-30T15:00:00Z') }));
    // Pod level, then FO level.
    expect(a.groupKind).toBe('pod');
    expect(a.groups.at(-1)).toEqual(expect.objectContaining({ key: 'total', contacts: tier1.length, contacted: 1 }));
    const pod = await tierActivity({ scope: { podId: b.pods.Alisa.id, foUserId: null }, tier: 'LEVEL_1', current: win(CURRENT), previous: win(BEFORE), listLimit: 8, now: NOW });
    expect(pod.groupKind).toBe('fo');
    expect(pod.byTier[0].contacts).toBe(tier1.filter((p) => p.podOwner === 'ALISA').length);
    const fo = await tierActivity({ scope: { podId: null, foUserId: b.users.alisa.id }, tier: 'LEVEL_1', current: win(CURRENT), previous: win(BEFORE), listLimit: 8, now: NOW });
    expect(fo.groupKind).toBeNull();
    expect(fo.byTier[0].contacts).toBe(tier1.filter((p) => p.ownerMemberId === 'wm-alisa').length);

    const html = renderToStaticMarkup(createElement(TierActivityView, { data: a, params, podName: null, foName: null, periodWords: 'last 2 weeks', nav: null }));
    expect(html).toContain('not contacted');
    expect(html).toContain('Share contacted');
    expect(html).not.toMatch(/No tier|LEVEL_/);
  });

  it('last contact reads every kind of outreach, and only what came before when asked', async () => {
    const p = await prisma.personCache.findFirstOrThrow({ orderBy: { id: 'asc' } });
    await prisma.personCache.update({ where: { id: p.id }, data: { lastEmailAt: new Date('2026-11-01T10:00:00Z') } });
    await prisma.touch.create({ data: { personId: p.id, channel: 'LINKEDIN', direction: 'OUTBOUND', occurredAt: new Date('2026-11-15T10:00:00Z'), summary: 'Message', externalId: 'touch:li' } });
    expect((await lastContacts([p.id])).get(p.id)).toEqual(new Date('2026-11-15T10:00:00Z'));
    expect((await lastContacts([p.id], new Date('2026-11-10T00:00:00Z'))).get(p.id)).toEqual(new Date('2026-11-01T10:00:00Z'));
  });
});

describe('Tier changes: From and To', () => {
  it('reads a move with either side left at any tier', () => {
    expect(parseMove('1-3')).toEqual({ from: 1, to: 3 });
    expect(parseMove('2-')).toEqual({ from: 2, to: null });
    expect(parseMove('-4')).toEqual({ from: null, to: 4 });
    expect(parseMove('')).toEqual({ from: null, to: null });
  });

  const row = (id: string, from: 'LEVEL_1' | 'LEVEL_2' | 'LEVEL_3' | 'LEVEL_4', to: 'LEVEL_1' | 'LEVEL_2' | 'LEVEL_3' | 'LEVEL_4') => ({ id, personId: id, name: `Person ${id}`, company: null, from, to, move: (Number(to.slice(-1)) < Number(from.slice(-1)) ? 'up' : 'down') as 'up' | 'down', at: new Date('2026-11-10T12:00:00Z'), podName: null, foName: null, contactedSince: null });
  const data = { recordedSince: new Date('2026-10-01T00:00:00Z'), changes: [row('a', 'LEVEL_2', 'LEVEL_1'), row('b', 'LEVEL_2', 'LEVEL_3'), row('c', 'LEVEL_3', 'LEVEL_4')], counts: { up: 1, down: 2, intoTier1: 1, outOfTier1: 0 }, previousCounts: null, share: { changed: 3, contacts: 10, changedBefore: null }, tiers: [], groups: [], groupKind: null };
  const nav = { href: () => '/reports', tasks: () => '/tasks', Link: ({ href, children }: { href: string; children: React.ReactNode }) => createElement('a', { href }, children) };
  const list = (move: string, kind = 'all') => renderToStaticMarkup(createElement(TierChangesView, { data, params: { ...params, tab: 'tier-changes', move, kind }, podName: null, nav }));

  it('lists only the contacts that moved from one tier to the other, and says so when there are none', () => {
    const from2 = list('2-');
    expect(from2).toContain('Person a');
    expect(from2).toContain('Person b');
    expect(from2).not.toContain('Person c');
    expect(list('2-3')).not.toContain('Person a');
    expect(list('-4')).toContain('Person c');
    expect(list('4-1')).toContain('No contacts moved from Tier 4 to Tier 1 in this period.');
    expect(list('2-', 'down')).not.toContain('Person a');
    expect(list('3-', 'up')).toContain('No contacts moved up from Tier 3 in this period.');
    expect(list('2-2')).toContain('From and To are the same tier');
  });
});

describe('Reports: Products and every campaign', () => {
  let b: Basics;
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
  });

  it('counts the interest in each product, the Tier 1 among it, who was contacted, and the calls that discussed it', async () => {
    await prisma.personCache.updateMany({ data: { productInterest: [] } });
    const [p1, p2, p3] = await prisma.personCache.findMany({ where: { podOwner: 'ALISA', deletedAt: null }, orderBy: { id: 'asc' }, take: 3 });
    await prisma.personCache.update({ where: { id: p1.id }, data: { productInterest: ['PHH', 'GLYNAC'], tier: 'LEVEL_1' } });
    await prisma.personCache.update({ where: { id: p2.id }, data: { productInterest: ['PHH', 'TOLLBOOTH'], tier: 'LEVEL_3' } });
    await prisma.personCache.update({ where: { id: p3.id }, data: { productInterest: ['PHH'], deletedAt: new Date() } });
    await prisma.touch.create({ data: { personId: p1.id, channel: 'EMAIL', direction: 'OUTBOUND', occurredAt: new Date('2026-11-12T15:00:00Z'), summary: 'Email', externalId: 'touch:p1' } });
    const all = await productInterest({ scope: { podId: null, foUserId: null }, current: win(CURRENT), previous: win(BEFORE), now: NOW });
    expect(all.find((r) => r.product === 'PHH')).toEqual({ product: 'PHH', interested: 2, tier1: 1, contacted: 1, contactedBefore: 0 });
    expect(all.find((r) => r.product === 'GLYNAC')).toEqual({ product: 'GLYNAC', interested: 1, tier1: 1, contacted: 1, contactedBefore: 0 });
    // Another pod's contacts are not this pod's interest.
    expect(await productInterest({ scope: { podId: b.pods.Andrew.id, foUserId: null }, current: win(CURRENT), previous: win(BEFORE), now: NOW })).toEqual([]);

    const call = await prisma.callLog.create({ data: { source: 'MANUAL', direction: 'OUTBOUND', status: 'COMPLETED', userId: b.users.alisa.id, personId: p1.id, startedAt: new Date('2026-11-12T16:00:00Z'), formDoneAt: new Date('2026-11-12T16:10:00Z') } });
    await prisma.callForm.create({ data: { callId: call.id, userId: b.users.alisa.id, outcome: 'connected', nextStep: 'none', productsDiscussed: ['PHH', 'ACUBOOTH'], audience: 'CRM', submittedAt: new Date('2026-11-12T16:10:00Z') } });
    const discussed = await productsDiscussed({ from: CURRENT.fromInstant, to: CURRENT.toInstant, audience: 'all' });
    expect([...discussed.entries()].sort()).toEqual([['ACUBOOTH', 1], ['PHH', 1]]);
    expect((await productsDiscussed({ from: CURRENT.fromInstant, to: CURRENT.toInstant, audience: 'cold' })).size).toBe(0);
    expect((await productsDiscussed({ from: BEFORE.fromInstant, to: BEFORE.toInstant, audience: 'all' })).size).toBe(0);

    const admin = await prisma.user.findUniqueOrThrow({ where: { id: b.users.ria.id } });
    const user = { id: admin.id, email: admin.email, name: admin.name, role: admin.role, timezone: admin.timezone, twentyMemberId: admin.twentyMemberId, dailyCap: admin.dailyCap, podIds: [], pods: [] };
    // A meeting booked counts for the products it is tagged with, as the scoreboard counts it (owner, 5 Dec 2026),
    // though no campaign reached its contact; a post-call form's "Meeting booked" on a CRM call is not a second booking.
    const booking = await prisma.callLog.create({ data: { source: 'MANUAL', direction: 'OUTBOUND', status: 'COMPLETED', userId: b.users.alisa.id, personId: p2.id, startedAt: new Date('2026-11-13T16:00:00Z'), formDoneAt: new Date('2026-11-13T16:10:00Z') } });
    await prisma.callForm.create({ data: { callId: booking.id, userId: b.users.alisa.id, outcome: 'meeting_booked', nextStep: 'none', productsDiscussed: ['GLYNAC'], audience: 'CRM', submittedAt: new Date('2026-11-13T16:10:00Z') } });
    await prisma.meeting.create({ data: { title: 'Glynac intro', sourceUrl: 'https://example.com/r', occurredAt: new Date('2026-11-16T12:00:00Z'), bookedById: b.users.alisa.id, products: ['GLYNAC'] } });
    const reports = await buildReports(user, TODAY, { range: CURRENT });
    expect(reports.byProduct.find((r) => r.key === 'GLYNAC')?.booked).toBe(1);
    const html = renderToStaticMarkup(createElement(ProductsView, { data: { reports, previous: reports, interest: all, discussed } }));
    const [resultsCard, interestCard] = html.split('Interest in each product');
    // Tollbooth is known only from a contact's interest: a row in the interest card, not in Results.
    expect(resultsCard).not.toContain('>Tollbooth<');
    expect(interestCard).toContain('<td class="rx-name">Tollbooth</td>');
    // The three products the team sells always have a row in Results, with Glynac's booking.
    for (const name of ['PHH', 'Acubooth', 'Glynac']) expect(resultsCard).toContain(`<td class="rx-name">${name}</td>`);
    expect(interestCard).toContain('Interested contacts');
    expect(html).not.toContain('No product');
  });

  it('All campaigns lists every running campaign, even one with nothing in the period', async () => {
    const admin = await prisma.user.findUniqueOrThrow({ where: { id: b.users.ria.id } });
    const user = { id: admin.id, email: admin.email, name: admin.name, role: admin.role, timezone: admin.timezone, twentyMemberId: admin.twentyMemberId, dailyCap: admin.dailyCap, podIds: [], pods: [] };
    const reports = await buildReports(user, TODAY, { range: CURRENT });
    const running = [{ id: 'quiet', name: 'Quiet campaign', podName: 'Pod A', products: [], cold: false, paused: false, endDate: null, done: 0, planned: 4, replied: 0, meetings: 0, pace: null }];
    const html = renderToStaticMarkup(createElement(CampaignsView, { data: { reports, running }, params: { ...params, tab: 'campaigns' }, nav: null }));
    expect(html).toContain('All campaigns');
    expect(html).not.toContain('Which campaigns work');
    expect(html.match(/Quiet campaign/g)?.length).toBe(2); // running now, and in the list
  });
});

describe('overdue by person', () => {
  let b: Basics;
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
  });

  it('counts a step once on its earliest open action, as the Overdue tab does, and a paused campaign holds its steps', async () => {
    const person = await prisma.personCache.findFirstOrThrow({ orderBy: { id: 'asc' } });
    const e = await prisma.enrollment.create({ data: { personId: person.id, sequenceId: b.sequence.id, foUserId: b.users.alisa.id, podId: b.pods.Alisa.id, status: 'ACTIVE', startDate: '2026-11-01', audience: 'CRM', currentStep: 0 } });
    const task = (stepId: string, action: 'EMAIL' | 'CALL', dueDate: string, actionIndex = 0) => prisma.task.create({ data: { enrollmentId: e.id, foUserId: b.users.alisa.id, stepIndex: Number(stepId.slice(1)), stepId, stepDay: 1, actionIndex, actionId: `${stepId}-${actionIndex}`, action, label: action, dueDate, dueAt: new Date(`${dueDate}T15:00:00Z`), plannedDate: dueDate } });
    await task('s1', 'CALL', '2026-11-12');
    await task('s1', 'EMAIL', '2026-11-12', 1);
    await task('s2', 'EMAIL', '2026-11-17');
    await task('s3', 'EMAIL', TODAY);
    const o = (await overdueByPerson(TODAY)).get(b.users.alisa.id);
    expect(o).toEqual({ overdue: 2, oldest: '2026-11-12', byChannel: { CALL: 1, EMAIL: 1, LINKEDIN: 0 } });
    await prisma.enrollment.update({ where: { id: e.id }, data: { status: 'PAUSED' } });
    expect((await overdueByPerson(TODAY)).get(b.users.alisa.id)).toBeUndefined();
  });
});

describe('the report stylesheet', () => {
  it('has a rule for every class the tier tabs use', async () => {
    const empty = { tier: 'LEVEL_1' as const, byTier: (['LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4'] as const).map((tier) => ({ tier, contacts: 3, contacted: 1, contactedBefore: 2, emails: 1, calls: 1, linkedin: 0, replies: 1, meetings: 0 })), groups: [{ key: 'p', label: 'Pod A', kind: 'pod' as const, foId: null, contacts: 3, contacted: 1, contactedBefore: 0, emails: 1, calls: 0, linkedin: 0, replies: 0, meetings: 0 }, { key: 'total', label: 'Everyone', kind: 'total' as const, foId: null, contacts: 3, contacted: 1, contactedBefore: 0, emails: 1, calls: 0, linkedin: 0, replies: 0, meetings: 0 }], groupKind: 'pod' as const, notContacted: [{ id: 'x', name: 'Jo Bloggs', company: 'Firm', podName: 'Pod A', foName: 'Alisa Senior', lastContactedAt: null }], notContactedTotal: 9 };
    const html = renderToStaticMarkup(createElement(TierActivityView, { data: empty, params, podName: null, foName: null, periodWords: 'last 2 weeks', nav: null }));
    const used = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)));
    for (const c of used) expect(REPORT_EXPORT_STYLES, c).toContain(`.${c}`);
  });
});
