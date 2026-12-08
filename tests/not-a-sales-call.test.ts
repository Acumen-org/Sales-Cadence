import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@prisma/client';
import { prisma } from '@/lib/db';
import { userActor } from '@/lib/audit';
import type { SessionUser } from '@/lib/auth/current-user';
import { pendingForms } from '@/lib/calls/form';
import { callFormContext } from '@/lib/calls/form-context';
import { closeFormWithoutForm } from '@/lib/calls/form-tools';
import { pendingFormBlock } from '@/lib/calls/gate';
import { lineFirms, partyName } from '@/lib/calls/party';
import { markNotSalesCall, notSalesRefusal } from '@/lib/calls/not-sales';
import { FORM_FIRST } from '@/lib/calls/words';
import { markNotSalesCallAction } from '@/lib/actions/call-forms';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { readyContact } from './helpers/sandbox';

/**
 * "Not a sales call" and the firm's name on a shared line (owner, 8 Dec 2026). Alyssa rang a restaurant
 * to book a client lunch six times; each call's form asked who the prospect was, and the first of them
 * blocked every call after it for two weeks. Her Dahring Cusmano call read as a bare number.
 */

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/lib/auth/current-user', () => ({ requireUser: auth.requireUser, requireAdmin: auth.requireUser, toActor: (u: SessionUser) => ({ id: u.id, role: u.role, podIds: u.podIds }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RESTAURANT = '+18472342280';
const FIRM_LINE = '+12483480100';
const TWO_WEEKS_AGO = new Date(Date.now() - 14 * 86_400_000);

let b: Basics;
const session = (u: Basics['users']['alisa'], podIds: string[] = []): SessionUser => ({ ...u, podIds, pods: podIds.map((id) => ({ id, name: id })) });
const as = (u: Basics['users']['alisa'], role: Role, podIds: string[]) => ({ id: u.id, name: u.name, timezone: 'Europe/London', role, podIds });

/** A call of Alisa's whose form waits, to `to`, made `at`; unmatched unless a contact is given. */
async function waitingCall(to: string, at: Date, over: Record<string, unknown> = {}) {
  return prisma.callLog.create({ data: { source: 'TWILIO_IMPORT', direction: 'OUTBOUND', fromNumber: '+13125550100', toNumber: to, status: 'COMPLETED', statusRank: 5, startedAt: at, endedAt: new Date(at.getTime() + 90_000), talkSec: 90, userId: b.users.alisa.id, podId: b.pods.Alisa.id, formDueAt: at, matchedBy: 'none', ...over } });
}

describe('Not a sales call (owner, 8 Dec 2026)', () => {
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
    auth.requireUser.mockResolvedValue(session(b.users.alisa, [b.pods.Alisa.id]));
  });

  it('takes a two-week-old waiting call out of every count and out of the queue, so the rep can call again', async () => {
    const call = await waitingCall(RESTAURANT, TWO_WEEKS_AGO);
    expect(await pendingFormBlock(b.users.alisa.id, 'Europe/London')).toContain(RESTAURANT);
    const r = await markNotSalesCall(call.id, 'Booking lunch at The Brasserie', as(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]), userActor({ id: b.users.alisa.id, name: b.users.alisa.name }));
    expect(r).toMatchObject({ ok: true, marked: 1 });
    const after = await prisma.callLog.findUniqueOrThrow({ where: { id: call.id } });
    expect(after.notSalesCall).toBe(true);
    expect(after.discardedAt).not.toBeNull();
    expect(after.discardReason).toBe('Not a sales call: Booking lunch at The Brasserie');
    expect(await pendingForms(b.users.alisa.id)).toHaveLength(0);
    expect(await pendingFormBlock(b.users.alisa.id, 'Europe/London')).toBeNull();
    expect(await prisma.auditLog.count({ where: { entityType: 'call', entityId: call.id, action: 'call_not_sales' } })).toBe(1);
  });

  it('asks what the call was', async () => {
    const call = await waitingCall(RESTAURANT, TWO_WEEKS_AGO);
    const r = await markNotSalesCall(call.id, '   ', as(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]), userActor({ id: b.users.alisa.id, name: b.users.alisa.name }));
    expect(r.ok).toBe(false);
  });

  it('takes the rep\'s other waiting calls to the same number with it, never a matched call or someone else\'s', async () => {
    const first = await waitingCall(RESTAURANT, TWO_WEEKS_AGO);
    await waitingCall(RESTAURANT, new Date(Date.now() - 6 * 86_400_000));
    await waitingCall(RESTAURANT, new Date(Date.now() - 1 * 86_400_000));
    const contact = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { phone: RESTAURANT });
    const matched = await waitingCall(RESTAURANT, new Date(Date.now() - 2 * 86_400_000), { sandboxContactId: contact.id, matchedBy: 'number' });
    const karsons = await waitingCall(RESTAURANT, new Date(Date.now() - 3 * 86_400_000), { userId: b.users.karson.id });
    const ctx = await callFormContext(first.id, as(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]));
    expect(ctx.ok && ctx.context.notSales).toEqual({ sameNumber: 2 });

    auth.requireUser.mockResolvedValue(session(b.users.alisa, [b.pods.Alisa.id]));
    const fd = new FormData(); fd.set('callId', first.id); fd.set('what', 'Restaurant booking'); fd.set('sameNumber', '1');
    const r = await markNotSalesCallAction(fd);
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.message).toContain('2 more calls');
    expect(await prisma.callLog.count({ where: { notSalesCall: true } })).toBe(3);
    expect((await prisma.callLog.findUniqueOrThrow({ where: { id: matched.id } })).notSalesCall).toBe(false);
    expect((await prisma.callLog.findUniqueOrThrow({ where: { id: karsons.id } })).notSalesCall).toBe(false);
  });

  it('keeps a call whose form is in, and refuses another rep', async () => {
    const call = await waitingCall(RESTAURANT, TWO_WEEKS_AGO);
    const karson = as(b.users.karson, 'JUNIOR_FO', [b.pods.Alisa.id]);
    expect(notSalesRefusal(call, false, karson)).toMatch(/Only the rep/);
    expect(notSalesRefusal(call, true, as(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]))).toMatch(/form is in/);
  });

  it('lets an admin mark a call that was closed without a form, so it leaves the counts too', async () => {
    const call = await waitingCall(RESTAURANT, TWO_WEEKS_AGO);
    const ria = as(b.users.ria, 'ADMIN', []);
    expect(await closeFormWithoutForm(call.id, 'Restaurant', ria, userActor({ id: ria.id, name: ria.name }))).toMatchObject({ ok: true });
    const closed = await prisma.callLog.findUniqueOrThrow({ where: { id: call.id } });
    // The rep cannot any more: the form is closed. An admin can.
    expect(notSalesRefusal(closed, false, as(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]))).toMatch(/leader/);
    expect(await markNotSalesCall(call.id, 'Restaurant booking', ria, userActor({ id: ria.id, name: ria.name }))).toMatchObject({ ok: true, marked: 1 });
    expect((await prisma.callLog.findUniqueOrThrow({ where: { id: call.id } })).notSalesCall).toBe(true);
  });
});

describe('the firm\'s name on a shared line (owner, 8 Dec 2026)', () => {
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
  });

  it('names the firm when everyone the line rings works there, in the notice, the Call button\'s block and the form', async () => {
    const firm = 'Dahring | Cusmano and Associates';
    const ann = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { firstName: 'Ann', companyName: firm, companyPhone: FIRM_LINE });
    const sam = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { firstName: 'Sam', companyName: 'DAHRING | CUSMANO AND ASSOCIATES', companyPhone: FIRM_LINE });
    const call = await waitingCall(FIRM_LINE, TWO_WEEKS_AGO, { matchedBy: 'ambiguous', candidates: [{ kind: 'sandbox', id: ann.id, name: 'Ann' }, { kind: 'sandbox', id: sam.id, name: 'Sam' }] });
    const pending = await pendingForms(b.users.alisa.id);
    const firms = await lineFirms(pending);
    expect(partyName(pending[0], firms)).toBe(`${firm} (firm line)`);
    const block = await pendingFormBlock(b.users.alisa.id, 'Europe/London');
    expect(block?.startsWith(FORM_FIRST)).toBe(true);
    expect(block).toContain(firm);
    const ctx = await callFormContext(call.id, as(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]));
    expect(ctx.ok && ctx.context.firm).toBe(firm);
  });

  it('keeps the number when the line rings people at different firms, and reads nothing for matched calls', async () => {
    const a = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { companyName: 'North Wealth' });
    const c = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { companyName: 'South Capital' });
    await waitingCall(FIRM_LINE, TWO_WEEKS_AGO, { matchedBy: 'ambiguous', candidates: [{ kind: 'sandbox', id: a.id, name: 'A' }, { kind: 'sandbox', id: c.id, name: 'C' }] });
    const pending = await pendingForms(b.users.alisa.id);
    expect(partyName(pending[0], await lineFirms(pending))).toBe(FIRM_LINE);
    expect((await lineFirms([{ id: 'x', direction: 'OUTBOUND', toNumber: FIRM_LINE, fromNumber: null, person: { firstName: 'Jo', lastName: 'Lee' } }])).size).toBe(0);
  });
});
