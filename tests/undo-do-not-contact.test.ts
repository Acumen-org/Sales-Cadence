import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { userActor } from '@/lib/audit';
import type { SessionUser } from '@/lib/auth/current-user';
import { undoDoNotContactAction } from '@/lib/actions/tickets';
import { retryFailedWrites } from '@/lib/engine/sync-retry';
import { pushNextAction, syncNextActions } from '@/lib/next-actions';
import { optOutContact, optOutPerson, type OptOutSource } from '@/lib/outreach/transitions';
import { undoEffects, undoOptOut } from '@/lib/outreach/undo-opt-out';
import { optOutIfSuppressed } from '@/lib/person-cache';
import { handleSuppress } from '@/lib/sandbox/bellwether-http';
import { eraseContact } from '@/lib/sandbox/contacts';
import { suppressValue } from '@/lib/sandbox/opt-out';
import { suppressionHash } from '@/lib/sandbox/suppression';
import { coldRef, personRef, type SubjectRef } from '@/lib/subject';
import { getMockTwentyClient } from '@/lib/twenty/mock-client';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { disableBellwether, enableBellwether, KEY, readyContact, status } from './helpers/sandbox';

/**
 * Owner, 31 December 2026, after an automation's list in Bellwether opted out 1,099 CRM people: a Do not
 * contact set in Bellwether stays there, and an admin can undo any Do not contact in Cadence fully.
 */

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/lib/auth/current-user', () => ({ requireUser: auth.requireUser, requireAdmin: auth.requireUser, toActor: (u: SessionUser) => ({ id: u.id, role: u.role, podIds: u.podIds }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

let b: Basics;
const mock = () => getMockTwentyClient();
const crm = (id: string) => mock().people.find((p) => p.id === id)!;
const person = (id: string) => prisma.personCache.findUniqueOrThrow({ where: { id } });
const cold = (id: string) => prisma.sandboxContact.findUniqueOrThrow({ where: { id } });
const onList = (email: string) => prisma.suppression.count({ where: { valueHash: suppressionHash('email', email.toLowerCase()) } });
const day = (d: Date) => d.toISOString().slice(0, 10);
const by = () => userActor(b.users.alisa);
const undo = (ref: SubjectRef, role: 'ADMIN' | 'BIZ_OPS' | 'SENIOR_FO' = 'ADMIN') => undoOptOut(ref, { actor: userActor(b.users.ria), guard: { id: b.users.ria.id, role, podIds: [] } });
const act = (fields: Record<string, string>) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.set(k, v); return undoDoNotContactAction(fd); };
const session = (u: { id: string; name: string; email: string; role: SessionUser['role'] }): SessionUser => ({ ...(u as unknown as SessionUser), podIds: [], pods: [] });

type Step = { nextAction: string | null; nextActionDueDate: string | null };
/** Someone in the CRM with nothing on them yet. */
async function clean(id: string, next: Step = { nextAction: null, nextActionDueDate: null }, more: Record<string, unknown> = {}) {
  await prisma.personCache.update({ where: { id }, data: { dnd: false, dndReason: null, optedOut: false, ...next, ...more } });
  Object.assign(crm(id), { dnd: false, dndReason: null, ...next, ...more });
  return person(id);
}

beforeEach(async () => {
  await resetDb();
  b = await seedBasics();
  enableBellwether();
});
afterAll(() => disableBellwether());

describe('a Do not contact set in Bellwether stays in Bellwether', () => {
  const send = (key: string | null, email: string) => handleSuppress(new Request('http://localhost/api/integrations/bellwether/v1/contacts/suppress', { method: 'POST', headers: { 'content-type': 'application/json', 'x-cadence-contract': '1.1', ...(key ? { 'x-cadence-api-key': key } : {}) }, body: JSON.stringify({ contacts: [{ bellwetherContactId: 'bw:1', emails: [email], phones: [], individualCrd: null }], reason: 'do_not_email', note: null, actor: { email: 'api:SEO Pod n8n', name: null } }) }));

  it('the old way in answers 410 and marks nobody, in Cadence or the CRM', async () => {
    const p = await clean('person-02', { nextAction: 'Send the deck', nextActionDueDate: '2027-01-11' });
    const c = await readyContact(b.users.alisa.id, b.pods.Alisa.id);
    for (const email of [p.email!, c.email!]) {
      const res = await send(KEY, email);
      expect([res.status, (await res.json()).error.code]).toEqual([410, 'gone']);
    }
    expect((await send(null, p.email!)).status).toBe(401);
    expect(await person(p.id)).toEqual(expect.objectContaining({ optedOut: false, dnd: false, nextAction: 'Send the deck' }));
    expect(crm(p.id)).toEqual(expect.objectContaining({ dnd: false, nextAction: 'Send the deck' }));
    expect((await cold(c.id)).status).toBe('ACTIVE');
    expect([await prisma.suppression.count(), await prisma.twentyWrite.count(), await prisma.bellwetherRefusal.count()]).toEqual([0, 0, 0]);
  });

  it('nothing in the code opts anyone out on Bellwether\'s word', () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
    const writes = files(path.join(process.cwd(), 'src')).filter((f) => /source: 'bellwether'/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(process.cwd(), f));
    expect(writes).toEqual([]);
  });
});

describe('an admin undoes a Do not contact', () => {
  const old = { nextAction: 'Call about the fund', nextActionDueDate: '2027-01-08' };

  it.each<OptOutSource | 'bellwether'>(['call_form', 'contact_page', 'suppression_list', 'skip_reason', 'person_page', 'email_reply', 'bellwether'])('from %s: the flag, the list, the CRM and what Bellwether reads are as before', async (source) => {
    const p = await clean('person-02', old);
    await prisma.bellwetherRefusal.create({ data: { bellwetherContactId: 'bw:1', status: 'already_in_crm', crmPersonId: p.id, matchedOn: 'email' } });
    await optOutPerson(p.id, { source: source as OptOutSource, actor: by() });
    expect([(await person(p.id)).optedOut, crm(p.id).dnd, crm(p.id).nextAction, await onList(p.email!)]).toEqual([true, true, null, 1]);
    expect((await status({ bellwetherContactIds: ['bw:1'] })).body.results[0].status).toBe('opted_out');

    expect(await undo(personRef(p.id))).toEqual(expect.objectContaining({ ok: true, nextStep: expect.stringContaining('Call about the fund, due'), nextStepLost: false }));
    expect(await person(p.id)).toEqual(expect.objectContaining({ optedOut: false, optedOutAt: null, optOutSource: null, dnd: false, ...old }));
    expect(crm(p.id)).toEqual(expect.objectContaining({ dnd: false, ...old }));
    expect(await prisma.suppression.count()).toBe(0);
    expect((await status({ bellwetherContactIds: ['bw:1'] })).body.results[0].status).toBe('already_in_crm');
    expect(await prisma.auditLog.findFirst({ where: { entityId: p.id, action: 'opt_out_lifted' } })).toEqual(expect.objectContaining({ actorId: b.users.ria.id, details: expect.objectContaining({ undo: true, source }) }));
    // The next refresh from the CRM finds nothing to block them for.
    expect(await optOutIfSuppressed(await person(p.id))).toBe(false);
    expect(await undo(personRef(p.id))).toEqual(expect.objectContaining({ ok: false, code: 'not_liftable' }));
  });

  it('reopens the next step Cadence had, in the CRM too', async () => {
    const p = await clean('person-02', { nextAction: 'Send the deck', nextActionDueDate: '2027-01-11' });
    const na = await prisma.nextAction.create({ data: { personId: p.id, foUserId: b.users.alisa.id, label: 'Send the deck', dueDate: '2027-01-11', audience: 'CRM', crmPending: false } });
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    expect((await prisma.nextAction.findUniqueOrThrow({ where: { id: na.id } })).state).toBe('CANCELLED');
    expect((await undo(personRef(p.id))).ok).toBe(true);
    expect(await prisma.nextAction.findUniqueOrThrow({ where: { id: na.id } })).toEqual(expect.objectContaining({ state: 'OPEN', closedAt: null }));
    expect(crm(p.id)).toEqual(expect.objectContaining({ nextAction: 'Send the deck', nextActionDueDate: '2027-01-11' }));
  });

  it('never writes over a next step set in the CRM since', async () => {
    const p = await clean('person-02', old);
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    Object.assign(crm(p.id), { nextAction: 'New', nextActionDueDate: '2027-02-01' });
    expect((await undo(personRef(p.id))).ok).toBe(true);
    expect(crm(p.id).nextAction).toBe('New');
    expect((await person(p.id)).nextAction).toBe('New');
  });

  it('a newer next step Cadence already knows of stays, and the words say so', async () => {
    const p = await clean('person-02', old);
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    const now = { nextAction: 'New', nextActionDueDate: '2027-02-01' };
    Object.assign(crm(p.id), now);
    await prisma.personCache.update({ where: { id: p.id }, data: now });
    expect(await undoEffects(personRef(p.id), day)).toContain('Their next step now stays as it is.');
    auth.requireUser.mockResolvedValue(session(b.users.ria));
    expect(await act({ personId: p.id })).toEqual({ ok: true, message: 'They can be contacted again. The next step they have now stays. Campaigns do not restart.' });
    expect([crm(p.id).nextAction, (await person(p.id)).nextAction]).toEqual(['New', 'New']);
  });

  it('one from before 31 December, with nothing kept: the CRM\'s own history says what the step was, or the answer says it is lost', async () => {
    const [p, q] = [await clean('person-02', old), await clean('person-03', old)];
    for (const x of [p, q]) {
      await optOutPerson(x.id, { source: 'person_page', actor: by() });
      const row = await prisma.auditLog.findFirstOrThrow({ where: { entityId: x.id, action: 'opted_out' } });
      await prisma.auditLog.update({ where: { id: row.id }, data: { details: { source: 'person_page', reason: null, nextActionsCancelled: 0 } } });
    }
    mock().clearedNextActions.set(p.id, old);
    expect(await undo(personRef(p.id))).toEqual(expect.objectContaining({ ok: true, nextStepLost: false }));
    expect(crm(p.id)).toEqual(expect.objectContaining({ dnd: false, ...old }));
    expect(await undo(personRef(q.id))).toEqual(expect.objectContaining({ ok: true, nextStep: null, nextStepLost: true }));
    expect(crm(q.id)).toEqual(expect.objectContaining({ dnd: false, nextAction: null }));
  });

  it('keeps a Do Not Disturb the CRM had before', async () => {
    const p = await clean('person-02');
    await prisma.personCache.update({ where: { id: p.id }, data: { dnd: true, dndReason: 'DO_NOT_DISTURB' } });
    Object.assign(crm(p.id), { dnd: true, dndReason: 'DO_NOT_DISTURB' });
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    expect(await undoEffects(personRef(p.id), day)).toContain('The CRM had its own Do Not Disturb before this. That stays.');
    expect((await undo(personRef(p.id))).ok).toBe(true);
    expect([crm(p.id).dnd, (await person(p.id)).dnd, (await person(p.id)).optedOut]).toEqual([true, true, false]);
  });

  it('a cold contact is active again with their next step; their campaign does not restart', async () => {
    const c = await readyContact(b.users.alisa.id, b.pods.Alisa.id);
    const na = await prisma.nextAction.create({ data: { sandboxContactId: c.id, foUserId: b.users.alisa.id, label: 'Call back', action: 'CALL', dueDate: '2099-01-05', crmPending: false, audience: 'SANDBOX' } });
    await optOutContact(c.id, { source: 'contact_page', actor: by() });
    expect(await undo(coldRef(c.id))).toEqual(expect.objectContaining({ ok: true, ids: { people: [], contacts: [c.id] }, nextStep: expect.stringContaining('Call back, due') }));
    expect(await cold(c.id)).toEqual(expect.objectContaining({ status: 'ACTIVE', optedOutAt: null, optOutLiftedAt: expect.any(Date) }));
    expect(await prisma.nextAction.findUniqueOrThrow({ where: { id: na.id } })).toEqual(expect.objectContaining({ state: 'OPEN', crmPending: false }));
    expect(await prisma.suppression.count()).toBe(0);
  });

  it('every record of the same person comes back together, so none blocks the others again', async () => {
    const link = 'https://www.linkedin.com/in/the-same-person';
    const [p, q] = [await clean('person-02', old, { linkedinUrl: link }), await clean('person-03', undefined, { linkedinUrl: link })];
    const c = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { email: p.email!.toLowerCase() });
    const stranger = await clean('person-04');
    await prisma.nextAction.create({ data: { sandboxContactId: c.id, foUserId: b.users.alisa.id, label: 'Call back', action: 'CALL', dueDate: '2099-01-05', crmPending: false, audience: 'SANDBOX' } });
    for (const id of [p.id, q.id, stranger.id]) await optOutPerson(id, { source: 'person_page', actor: by() });
    await optOutContact(c.id, { source: 'contact_page', actor: by() });
    expect(await undoEffects(personRef(p.id), day)).toEqual(expect.arrayContaining([expect.stringMatching(/is the same person, also Do not contact \(from the person page\)\. Both are undone together\.$/), expect.stringMatching(/^Sam Rivera\d+ at Rivera Wealth Partners is the same person/), expect.stringMatching(/^Their next step comes back: Call about the fund, due /), expect.stringMatching(/^Sam Rivera\d+ at Rivera Wealth Partners: the next step comes back: Call back, due /)]));

    const r = await undo(coldRef(c.id));
    // The answer names the step of the record it was asked on; both are back.
    expect(r.ok && [r.ids.people.sort(), r.ids.contacts, r.nextStep]).toEqual([[p.id, q.id], [c.id], expect.stringContaining('Call back, due')]);
    expect([crm(p.id).nextAction, await prisma.nextAction.count({ where: { sandboxContactId: c.id, state: 'OPEN' } })]).toEqual(['Call about the fund', 1]);
    for (const id of [p.id, q.id]) { expect(await optOutIfSuppressed(await person(id))).toBe(false); expect(crm(id).dnd).toBe(false); }
    expect((await cold(c.id)).status).toBe('ACTIVE');
    expect([(await person(stranger.id)).optedOut, crm(stranger.id).dnd, await onList(stranger.email!)]).toEqual([true, true, 1]);
  });

  it('an entry an admin typed goes too, and the confirm says so', async () => {
    const p = await clean('person-02');
    await suppressValue({ kind: 'email', value: p.email!.toLowerCase() }, { actor: userActor(b.users.ria), createdById: b.users.ria.id });
    expect((await person(p.id)).optOutSource).toBe('suppression_list');
    expect(await undoEffects(personRef(p.id), day)).toContain('An admin put their details on the suppression list by hand. That entry goes too.');
    expect((await undo(personRef(p.id))).ok).toBe(true);
    expect(await prisma.suppression.count()).toBe(0);
  });

  it('an erasure is never undone, and a detail an erased person holds keeps the others blocked: nothing changes', async () => {
    const p = await clean('person-02');
    const c = await readyContact(b.users.alisa.id, b.pods.Alisa.id, { email: p.email!.toLowerCase() });
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    expect((await eraseContact(c.id, userActor(b.users.ria))).ok).toBe(true);
    expect(await undo(coldRef(c.id))).toEqual(expect.objectContaining({ ok: false, reason: 'Their details were erased. That stays for good.' }));
    expect((await cold(c.id)).status).toBe('OPTED_OUT');
    expect(await undoEffects(coldRef(c.id), day)).toBeNull();
    const before = await prisma.suppression.count();
    expect(await undo(personRef(p.id))).toEqual(expect.objectContaining({ ok: false, reason: expect.stringContaining('erased on request') }));
    expect([(await person(p.id)).optedOut, crm(p.id).dnd, await prisma.suppression.count()]).toEqual([true, true, before]);
  });

  it('only an admin, from the page as well', async () => {
    const p = await clean('person-02');
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    for (const [role, code] of [['BIZ_OPS', 'read_only'], ['SENIOR_FO', 'admins_only']] as const) expect(await undo(personRef(p.id), role)).toEqual(expect.objectContaining({ ok: false, code }));
    auth.requireUser.mockResolvedValue(session(b.users.alisa));
    expect(await act({ personId: p.id })).toEqual({ ok: false, error: 'Only an admin can undo a Do not contact.' });
    expect((await person(p.id)).optedOut).toBe(true);
    auth.requireUser.mockResolvedValue(session(b.users.ria));
    expect(await act({ personId: p.id })).toEqual({ ok: true, message: 'They can be contacted again. They had no next step. Campaigns do not restart.' });
    expect((await person(p.id)).optedOut).toBe(false);
  });

  it('CRM writes still waiting from the opt-out are dropped once it is undone, and the undo\'s own go through', async () => {
    const p = await clean('person-02', old);
    mock().failNext = new Error('CRM is down');
    await optOutPerson(p.id, { source: 'person_page', actor: by() });
    // The Do not contact failed and waits; the clear went through.
    expect([crm(p.id).dnd, crm(p.id).nextAction]).toEqual([false, null]);
    expect(await prisma.twentyWrite.count({ where: { status: 'FAILED', operation: 'setPersonDnd' } })).toBe(1);
    expect((await undo(personRef(p.id))).ok).toBe(true);
    await retryFailedWrites({ now: new Date(Date.now() + 86_400_000), ignoreBackoff: true });
    expect(crm(p.id)).toEqual(expect.objectContaining({ dnd: false, ...old }));
    expect(await prisma.twentyWrite.count({ where: { status: { not: 'OK' } } })).toBe(0);
  });

  it('an everyday next step the CRM refuses is still sent later, set or cleared: the check above never sees it', async () => {
    const p = await clean('person-02');
    const na = await prisma.nextAction.create({ data: { personId: p.id, foUserId: b.users.alisa.id, label: 'Send the deck', dueDate: '2027-01-11', audience: 'CRM', crmPending: true } });
    const later = () => prisma.nextAction.update({ where: { id: na.id }, data: { crmRetryAt: null } });
    mock().failNext = new Error('CRM is down');
    expect(await pushNextAction(na.id)).toBe(false);
    expect(await prisma.twentyWrite.count({ where: { status: 'FAILED' } })).toBe(0);
    await later(); await syncNextActions();
    expect(crm(p.id).nextAction).toBe('Send the deck');
    await prisma.nextAction.update({ where: { id: na.id }, data: { state: 'DONE', closedAt: new Date(), crmPending: true } });
    mock().failNext = new Error('CRM is down');
    expect(await pushNextAction(na.id)).toBe(false);
    expect(await prisma.twentyWrite.count({ where: { status: 'FAILED' } })).toBe(0);
    await later(); await syncNextActions();
    expect(crm(p.id).nextAction).toBeNull();
  });

  it('an undo the CRM refuses waits and is made later, unless they were blocked again', async () => {
    const [p, q] = [await clean('person-02'), await clean('person-03')];
    for (const x of [p, q]) {
      await optOutPerson(x.id, { source: 'person_page', actor: by() });
      mock().failNext = new Error('CRM is down');
      expect((await undo(personRef(x.id))).ok).toBe(true);
      expect(crm(x.id).dnd).toBe(true);
    }
    await optOutPerson(q.id, { source: 'call_form', actor: by() });
    await retryFailedWrites({ now: new Date(Date.now() + 86_400_000), ignoreBackoff: true });
    expect([crm(p.id).dnd, crm(q.id).dnd]).toEqual([false, true]);
  });
});

describe('the entries the 30 December run left on the list', () => {
  const sql = () => fs.readFileSync(path.join(process.cwd(), 'prisma', 'migrations', '20261231120000_bellwether_marks_30dec', 'migration.sql'), 'utf8');
  const entry = (valueHash: string, createdAt: string, source = 'bellwether') => prisma.suppression.create({ data: { kind: 'email', valueHash, reason: 'do_not_contact', source, createdAt: new Date(createdAt) } });
  const request = (label: string, createdAt: string) => prisma.auditLog.create({ data: { entityType: 'bellwether', entityId: 'suppress', action: 'suppress_received', actorType: 'WEBHOOK', actorLabel: `bellwether:${label}`, createdAt: new Date(createdAt) } });

  it('go; every other entry stays, and the count is logged once', async () => {
    await entry('run-1', '2026-12-30T10:38:00Z'); await request('api:seo pod n8n', '2026-12-30T10:38:05Z');
    await entry('leigh', '2026-12-30T11:00:00Z'); await request('leigh@acumen-strategy.com', '2026-12-30T11:00:01Z');
    await entry('run-2', '2026-12-30T15:18:00Z'); await entry('typed', '2026-12-30T15:18:00Z', 'suppression_list'); await request('api:seo pod n8n', '2026-12-30T15:18:02Z');
    await entry('earlier', '2026-12-14T12:57:00Z');
    await entry('unsure', '2026-12-30T15:25:00Z');
    await prisma.$executeRawUnsafe(sql());
    expect((await prisma.suppression.findMany({ orderBy: { valueHash: 'asc' } })).map((r) => r.valueHash)).toEqual(['earlier', 'leigh', 'typed', 'unsure']);
    expect(await prisma.auditLog.findMany({ where: { action: 'suppression_cleaned' } })).toEqual([expect.objectContaining({ details: expect.objectContaining({ removed: 2 }) })]);
    await prisma.$executeRawUnsafe(sql());
    expect(await prisma.auditLog.count({ where: { action: 'suppression_cleaned' } })).toBe(1);
  });
});
