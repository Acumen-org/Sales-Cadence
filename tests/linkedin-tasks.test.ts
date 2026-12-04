import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/auth/current-user';
import { todayIn } from '@/lib/dates';
import { processPendingEvents, storeEvents } from '@/lib/linkedin/events';
import { closeOwnerlessFollowUps } from '@/lib/linkedin/follow-ups';
import { listFollowUpItems } from '@/lib/linkedin/tasks-view';
import { dueCounts } from '@/lib/tasks-query';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { sessionOf } from './helpers/cold-campaign';

const auth = vi.hoisted(() => ({ user: vi.fn() }));
vi.mock('@/lib/auth/current-user', () => ({ requireUser: auth.user, requireAdmin: auth.user, toActor: (user: SessionUser) => user }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
const { completeFollowUpAction } = await import('@/lib/actions/linkedin');

let b: Basics;
let seq = 0;
const ev = (type: string, publicId: string, data: Record<string, unknown> = {}) => ({ seq: ++seq, type, at: new Date().toISOString(), account: { id: 'acc-1', linkedinName: 'Sam Leader' }, user: { email: 'alisa@cadence.local' }, person: { publicId, profileUrl: `https://www.linkedin.com/in/${publicId}`, name: 'Nia New' }, data });
const form = (o: Record<string, string>) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) fd.set(k, v); return fd; };

/** Someone unknown Alisa reached: a cold contact in Alisa's pod that nobody owns yet. */
async function reachedStranger(publicId = 'nia-new') {
  await storeEvents([ev('invitation.sent', publicId)], 'test');
  await processPendingEvents();
  return prisma.sandboxContact.findFirstOrThrow({ where: { linkedinUrl: `linkedin.com/in/${publicId}` } });
}
async function accept(publicId = 'nia-new') {
  await storeEvents([ev('connection.accepted', publicId, { invitedByUs: true })], 'test');
  await processPendingEvents();
}

beforeEach(async () => { await resetDb(); b = await seedBasics(); seq = 0; });

describe('LinkedIn tasks on the Tasks screen', () => {
  it('nobody owns them: their acceptance opens no task, and nothing waits for an owner (owner, 4 Dec 2026)', async () => {
    const c = await reachedStranger();
    await accept();
    expect(await prisma.linkedInFollowUp.count({ where: { sandboxContactId: c.id } })).toBe(0);
    const karson = await sessionOf(b.users.karson.id);
    expect((await listFollowUpItems(karson, { tab: 'upcoming' }, new Date())).rows).toEqual([]);
  });

  it('an owned contact\'s acceptance is the owner\'s task: in their tabs, counted under LinkedIn', async () => {
    const c = await reachedStranger();
    await prisma.sandboxContact.update({ where: { id: c.id }, data: { ownerId: b.users.karson.id } });
    await accept();
    const f = await prisma.linkedInFollowUp.findFirstOrThrow({ where: { sandboxContactId: c.id } });
    expect(f.foUserId).toBe(b.users.karson.id);
    // Due 2 working days on, so in Upcoming, counted under LinkedIn, and not in a sidebar due count yet.
    const karson = await sessionOf(b.users.karson.id);
    const list = await listFollowUpItems(karson, { tab: 'upcoming', foUserId: karson.id }, new Date());
    expect(list.rows.map((x) => x.id)).toEqual([f.id]);
    expect(list.counts.upcoming).toBe(1);
    expect(list.channelCounts).toEqual({ CALL: 0, EMAIL: 0, LINKEDIN: 1 });
    expect((await listFollowUpItems(karson, { tab: 'upcoming', channel: 'EMAIL' }, new Date())).rows).toEqual([]);
    expect(await dueCounts(karson.id, 'all', todayIn(karson.timezone))).toEqual({ today: 0, overdue: 0 });
    await prisma.linkedInFollowUp.update({ where: { id: f.id }, data: { dueDate: todayIn(karson.timezone) } });
    expect(await dueCounts(karson.id, 'all', todayIn(karson.timezone))).toEqual({ today: 1, overdue: 0 });
    // Only Karson, his pod leader or an admin closes it; Daniel cannot.
    auth.user.mockResolvedValue(await sessionOf(b.users.daniel.id));
    expect(await completeFollowUpAction(form({ id: f.id }))).toMatchObject({ ok: false });
    auth.user.mockResolvedValue(karson);
    expect(await completeFollowUpAction(form({ id: f.id }))).toMatchObject({ ok: true });
  });

  it('tasks left waiting for an owner from before: given to an owner found since, else cancelled with the reason', async () => {
    const left = await reachedStranger('left-alone');
    const claimed = await reachedStranger('claimed-since');
    const waiting = (sandboxContactId: string, n: number) => prisma.linkedInFollowUp.create({ data: { kind: 'EMAIL_REPLY', trigger: 'email_reply', triggeredAt: new Date(), sourceId: `old-reply-${n}`, sandboxContactId, foUserId: null, dueDate: null, audience: 'SANDBOX' } });
    const a = await waiting(left.id, 1);
    const c = await waiting(claimed.id, 2);
    await prisma.sandboxContact.update({ where: { id: claimed.id }, data: { ownerId: b.users.karson.id } });

    expect(await closeOwnerlessFollowUps()).toBe(1);
    expect(await prisma.linkedInFollowUp.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ state: 'CANCELLED', closeReason: 'Nobody owned them, and replies waiting for an owner were removed.' });
    const given = await prisma.linkedInFollowUp.findUniqueOrThrow({ where: { id: c.id } });
    expect(given).toMatchObject({ state: 'OPEN', foUserId: b.users.karson.id });
    expect(given.dueDate).not.toBeNull();
    // Nothing is left for it the next time.
    expect(await closeOwnerlessFollowUps()).toBe(0);
  });
});
