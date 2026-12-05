import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { bookedRows, heldRows, replyRows, REPLY_WINDOW_DAYS, type Period } from '@/lib/outreach/metrics';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { readyContact } from './helpers/sandbox';
import { ANSWERED_CALL_PREFIX } from '@/lib/reply-credit';

/**
 * Reports' replies and meetings booked (owner, 5 Dec 2026). Replies are answers to our outreach: the
 * first message back after a piece of outreach, one per piece, credited to it. Meetings booked are the
 * meetings that count, on the day they take place, as the Meetings scoreboard counts them.
 */
const PERIOD: Period = { from: new Date('2026-11-10T00:00:00Z'), to: new Date('2026-11-20T00:00:00Z') };
const at = (iso: string) => new Date(iso);
let n = 0;

describe('Replies answer our outreach', () => {
  let b: Basics;
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
  });
  const call = (personId: string | null, when: string, extra: { sandboxContactId?: string; campaignId?: string } = {}) =>
    prisma.callLog.create({ data: { source: 'MANUAL', direction: 'OUTBOUND', status: 'NO_ANSWER', userId: b.users.alisa.id, podId: b.pods.Alisa.id, personId, startedAt: at(when), audience: personId ? 'CRM' : 'SANDBOX', ...extra } });
  const message = (who: { personId?: string; sandboxContactId?: string }, when: string, channel: 'EMAIL' | 'LINKEDIN' | 'CALL' = 'EMAIL', summary = 'Reply') =>
    prisma.touch.create({ data: { ...who, channel, direction: 'INBOUND', occurredAt: at(when), summary, externalId: `in-${(n += 1)}`, audience: who.personId ? 'CRM' : 'SANDBOX' } });

  it('an email nobody prompted is not a reply', async () => {
    await message({ personId: 'person-01' }, '2026-11-12T10:00:00Z');
    expect(await replyRows('all', PERIOD)).toEqual([]);
  });

  it('counts the first message back after a piece of outreach, once, for whoever sent it', async () => {
    await call('person-01', '2026-11-11T09:00:00Z');
    await message({ personId: 'person-01' }, '2026-11-12T10:00:00Z');
    await message({ personId: 'person-01' }, '2026-11-12T11:00:00Z');
    await message({ personId: 'person-01' }, '2026-11-13T09:00:00Z', 'LINKEDIN');
    const rows = await replyRows('all', PERIOD);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ rep: b.users.alisa.id, pod: b.pods.Alisa.id, channel: 'EMAIL', personId: 'person-01' }));
    // A second piece of outreach can be answered again.
    await call('person-01', '2026-11-14T09:00:00Z');
    await message({ personId: 'person-01' }, '2026-11-15T09:00:00Z');
    expect(await replyRows('all', PERIOD)).toHaveLength(2);
  });

  it('a message later than the window answers nothing', async () => {
    await call('person-01', '2026-10-01T09:00:00Z');
    await message({ personId: 'person-01' }, '2026-11-12T10:00:00Z');
    expect(REPLY_WINDOW_DAYS).toBe(30);
    expect(await replyRows('all', PERIOD)).toEqual([]);
  });

  it('reads back before the period: outreach then is answered in it, and a conversation answered then is not counted again', async () => {
    await call('person-01', '2026-11-05T09:00:00Z');
    await message({ personId: 'person-01' }, '2026-11-11T10:00:00Z');
    expect(await replyRows('all', PERIOD)).toHaveLength(1);
    await call('person-02', '2026-11-05T09:00:00Z');
    await message({ personId: 'person-02' }, '2026-11-06T10:00:00Z');
    await message({ personId: 'person-02' }, '2026-11-11T10:00:00Z');
    expect((await replyRows('all', PERIOD)).filter((r) => r.personId === 'person-02')).toEqual([]);
  });

  it('a message while one of our campaigns runs for them counts once, for that campaign, though no step was marked done yet', async () => {
    const running = await prisma.enrollment.create({ data: { personId: 'person-06', foUserId: b.users.karson.id, podId: b.pods.Alisa.id, sequenceId: b.sequence.id, startDate: '2026-11-08', audience: 'CRM', currentStep: 0 } });
    await prisma.enrollment.create({ data: { personId: 'person-07', foUserId: b.users.karson.id, podId: b.pods.Alisa.id, sequenceId: b.sequence.id, startDate: '2026-09-01', audience: 'CRM', currentStep: 8, status: 'COMPLETED', completedAt: at('2026-10-01T00:00:00Z') } });
    await message({ personId: 'person-06' }, '2026-11-12T10:00:00Z');
    await message({ personId: 'person-06' }, '2026-11-13T10:00:00Z');
    // A campaign that ended before the message came is not running.
    await message({ personId: 'person-07' }, '2026-11-12T10:00:00Z');
    const rows = await replyRows('all', PERIOD);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ personId: 'person-06', rep: b.users.karson.id, pod: b.pods.Alisa.id, campaignId: running.campaignId }));
  });

  it('a cold contact and its CRM twin are one person', async () => {
    const c = await readyContact(b.users.alisa.id, b.pods.Alisa.id);
    await call(null, '2026-11-11T09:00:00Z', { sandboxContactId: c.id });
    await prisma.sandboxContact.update({ where: { id: c.id }, data: { twentyPersonId: 'person-03' } });
    await message({ personId: 'person-03' }, '2026-11-12T10:00:00Z');
    expect(await replyRows('all', PERIOD)).toHaveLength(1);
  });

  it('a step marked done just after the answer came is still what it answers; a call they picked up is its own answer', async () => {
    await message({ personId: 'person-04' }, '2026-11-12T10:00:00Z');
    await call('person-04', '2026-11-12T10:30:00Z');
    expect(await replyRows('all', PERIOD)).toHaveLength(1);
    const picked = await prisma.callLog.create({ data: { source: 'MANUAL', direction: 'OUTBOUND', status: 'COMPLETED', talkSec: 300, userId: b.users.karson.id, podId: b.pods.Alisa.id, personId: 'person-05', startedAt: at('2026-11-14T09:00:00Z'), audience: 'CRM' } });
    const answered = await prisma.touch.create({ data: { personId: 'person-05', channel: 'CALL', direction: 'OUTBOUND', occurredAt: at('2026-11-14T09:05:00Z'), summary: `${ANSWERED_CALL_PREFIX} 5 min`, externalId: 'answered-1', actorUserId: b.users.karson.id, audience: 'CRM' } });
    await prisma.callLog.update({ where: { id: picked.id }, data: { touchId: answered.id } });
    await message({ personId: 'person-05' }, '2026-11-14T12:00:00Z');
    const karson = (await replyRows('all', PERIOD)).filter((r) => r.rep === b.users.karson.id);
    expect(karson).toHaveLength(1);
    expect(karson[0].channel).toBe('CALL');
  });
});

describe('Meetings booked count as the scoreboard counts', () => {
  let b: Basics;
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
  });
  const meeting = (day: string, over: Record<string, unknown> = {}) =>
    prisma.meeting.create({ data: { title: `Meeting ${(n += 1)}`, sourceUrl: 'https://example.com/r', occurredAt: at(`${day}T12:00:00Z`), bookedById: b.users.alisa.id, products: ['PHH'], ...over } });

  it('a meeting that counts is booked on its day, for whoever booked it; one waiting for approval is neither booked nor held yet', async () => {
    await meeting('2026-11-12');
    await meeting('2026-11-13', { approval: 'WAITING', notRecorded: true, sourceUrl: '' });
    await meeting('2026-11-14', { review: 'DISMISSED' });
    await meeting('2026-11-02');
    const now = at('2026-11-25T12:00:00Z');
    const booked = await bookedRows('all', PERIOD);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toEqual(expect.objectContaining({ rep: b.users.alisa.id, audience: 'CRM', products: ['PHH'] }));
    expect(await heldRows('all', PERIOD, now)).toHaveLength(1);
    expect(await bookedRows('cold', PERIOD)).toEqual([]);
  });

  it('a meeting later in the period is booked but not yet held', async () => {
    await meeting('2026-11-18');
    const now = at('2026-11-15T12:00:00Z');
    expect(await bookedRows('all', PERIOD)).toHaveLength(1);
    expect(await heldRows('all', PERIOD, now)).toHaveLength(0);
  });
});
