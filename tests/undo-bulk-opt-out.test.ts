import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getMockTwentyClient } from '@/lib/twenty/mock-client';
import { handleSuppress } from '@/lib/sandbox/bellwether-http';
import { personKeys, suppressionHash } from '@/lib/sandbox/suppression';
import { optOutIfSuppressed } from '@/lib/person-cache';
import { bulkOptOuts, clearedCrmNextAction, undoBulkOptOuts, type BulkScope } from '@/lib/outreach/undo-bulk-opt-out';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { disableBellwether, enableBellwether, KEY, status } from './helpers/sandbox';

const who = vi.hoisted(() => ({ user: null as null | { id: string; name: string; email: string; role: string; podIds: string[] } }));
vi.mock('@/lib/auth/current-user', async (original) => ({ ...(await original<object>()), getCurrentUser: async () => who.user }));

/** 30 December 2026: one automation marked 1,099 CRM people Do not contact by mistake; this takes it back. */
const SENDER = 'api:SEO Pod n8n';
const ACTOR = { type: 'USER' as const, id: 'admin', label: 'Admin' };

async function mark(person: { email: string | null }, opts: { id?: string; crd?: string; by?: string; phones?: string[]; emails?: string[] } = {}) {
  const body = { contacts: [{ bellwetherContactId: opts.id ?? `email:${person.email}`, emails: opts.emails ?? [person.email], phones: opts.phones ?? [], individualCrd: opts.crd ?? null }], reason: 'do_not_email', note: null, actor: { email: opts.by ?? SENDER, name: null } };
  const res = await handleSuppress(new Request('http://localhost/api/integrations/bellwether/v1/contacts/suppress', { method: 'POST', headers: { 'content-type': 'application/json', 'x-cadence-contract': '1.1', 'x-cadence-api-key': KEY }, body: JSON.stringify(body) }));
  expect(res.status).toBe(200);
}

describe('Undo of a bulk Do not contact', () => {
  let b: Basics;
  let scope: BulkScope;
  const mock = () => getMockTwentyClient();
  const crm = (id: string) => mock().people.find((p) => p.id === id)!;
  const person = (id: string) => prisma.personCache.findUniqueOrThrow({ where: { id } });
  const onList = (email: string) => prisma.suppression.count({ where: { valueHash: suppressionHash('email', email.toLowerCase()) } });
  /** Someone in the CRM with nothing on them yet. */
  async function clean(id: string, next: { nextAction: string | null; nextActionDueDate: string | null } = { nextAction: null, nextActionDueDate: null }) {
    await prisma.personCache.update({ where: { id }, data: { dnd: false, dndReason: null, optedOut: false, ...next } });
    Object.assign(crm(id), { dnd: false, dndReason: null, ...next });
    return person(id);
  }

  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
    enableBellwether();
    scope = { sender: `bellwether:${SENDER.toLowerCase()}`, from: new Date(Date.now() - 1000), to: new Date(Date.now() + 3_600_000) };
    who.user = null;
  });
  afterAll(() => disableBellwether());

  it('puts back the flag, the list, the CRM and what Bellwether reads, once', async () => {
    const p = await clean('person-02');
    await mark(p, { id: 'bw:1', crd: '4455667', phones: ['+12125550142'] });
    expect([(await person(p.id)).optedOut, crm(p.id).dnd, await onList(p.email!)]).toEqual([true, true, 1]);
    expect(await bulkOptOuts(scope)).toEqual([expect.objectContaining({ id: p.id, crmFlagIsOurs: true, cancelled: null, crmNextActionCleared: false })]);

    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([{ id: p.id, ok: true, nextAction: 'none', crmFlag: 'cleared', stillOnList: false }]);
    expect(await person(p.id)).toEqual(expect.objectContaining({ optedOut: false, optedOutAt: null, optOutSource: null, dnd: false }));
    expect(crm(p.id).dnd).toBe(false);
    // The rows with no person on them (email, CRD, Bellwether id) are gone too.
    expect(await prisma.suppression.count()).toBe(0);
    const read = (await status({ bellwetherContactIds: ['bw:1'] })).body.results[0];
    expect(read.status).toBe('already_in_crm');
    expect(await prisma.auditLog.findFirst({ where: { entityId: p.id, action: 'opt_out_lifted' } })).toEqual(expect.objectContaining({ actorLabel: 'Admin' }));

    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: false })]);
    expect(await bulkOptOuts(scope)).toEqual([]);
  });

  it('leaves everyone it was not asked about, and every other sender and time', async () => {
    const [p, q, other] = [await clean('person-02'), await clean('person-03'), await clean('person-04')];
    await mark(p); await mark(q); await mark(other, { by: 'leigh@acumen-strategy.com' });
    expect((await bulkOptOuts(scope)).map((x) => x.id).sort()).toEqual([p.id, q.id].sort());
    const r = await undoBulkOptOuts(scope, [p.id, other.id], ACTOR);
    expect(r.map((x) => x.ok)).toEqual([true, false]);
    for (const x of [q, other]) { expect((await person(x.id)).optedOut).toBe(true); expect(crm(x.id).dnd).toBe(true); expect(await onList(x.email!)).toBe(1); }
    expect(await onList(p.email!)).toBe(0);
    expect(await bulkOptOuts({ ...scope, from: new Date(Date.now() - 7_200_000), to: new Date(Date.now() - 3_600_000) })).toEqual([]);
  });

  it('keeps a Do not contact the CRM had before', async () => {
    const p = await clean('person-02');
    await prisma.personCache.update({ where: { id: p.id }, data: { dnd: true, dndReason: 'DO_NOT_DISTURB' } });
    Object.assign(crm(p.id), { dnd: true, dndReason: 'DO_NOT_DISTURB' });
    await mark(p);
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, crmFlag: 'kept' })]);
    expect(crm(p.id).dnd).toBe(true);
    expect((await person(p.id)).dnd).toBe(true);
  });

  it('refuses someone who also asked for it another way', async () => {
    const p = await clean('person-02');
    await mark(p); await mark(p, { by: 'leigh@acumen-strategy.com' });
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([{ id: p.id, ok: false, error: expect.stringContaining('Someone else') }]);
    expect((await person(p.id)).optedOut).toBe(true);
    expect(await onList(p.email!)).toBe(1);
  });

  it('keeps an older entry on the list, and says so', async () => {
    const p = await clean('person-02');
    await prisma.suppression.create({ data: { kind: 'email', valueHash: suppressionHash('email', p.email!.toLowerCase()), reason: 'opted_out', source: 'bellwether', createdAt: new Date(Date.now() - 86_400_000) } });
    await mark(p);
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, stillOnList: true })]);
    expect(await onList(p.email!)).toBe(1);
  });

  it('two people in one request: undoing one leaves the other blocked', async () => {
    const [p, q] = [await clean('person-02'), await clean('person-03')];
    await mark(p, { emails: [p.email!, q.email!] });
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, stillOnList: false })]);
    expect([await onList(p.email!), await onList(q.email!)]).toEqual([0, 1]);
    expect((await person(q.id)).optedOut).toBe(true);
    await undoBulkOptOuts(scope, [q.id], ACTOR);
    expect(await prisma.suppression.count()).toBe(0);
  });

  describe('two CRM records of one person, sharing a LinkedIn link', () => {
    const link = 'https://www.linkedin.com/in/the-same-person';
    async function twins() {
      const two = [];
      for (const id of ['person-02', 'person-03']) {
        await clean(id);
        await prisma.personCache.update({ where: { id }, data: { linkedinUrl: link } });
        Object.assign(crm(id), { linkedinUrl: link });
        two.push(await person(id));
      }
      await mark(two[0], { emails: two.map((p) => p.email!) });
      return two;
    }
    /** What a refresh from the CRM does: the list is checked, and a hit opts them out again. */
    const refresh = async (id: string) => optOutIfSuppressed(await person(id));

    it('released together, neither is blocked again', async () => {
      const [p, q] = await twins();
      expect(await undoBulkOptOuts(scope, [p.id, q.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, stillOnList: false }), expect.objectContaining({ ok: true, stillOnList: false })]);
      expect([await refresh(p.id), await refresh(q.id), await prisma.suppression.count()]).toEqual([false, false, 0]);
      expect(await bulkOptOuts(scope)).toEqual([]);
    });

    it('blocked again after a release one at a time, both are still listed and can be released', async () => {
      const [p, q] = await twins();
      expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, stillOnList: true })]);
      expect(await bulkOptOuts(scope)).toEqual(expect.arrayContaining([expect.objectContaining({ id: p.id, state: 'listed' }), expect.objectContaining({ id: q.id, state: 'held' })]));
      expect(await refresh(p.id)).toBe(true);
      expect(await undoBulkOptOuts(scope, [q.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, stillOnList: true })]);
      expect(await refresh(q.id)).toBe(true);
      expect([crm(p.id).dnd, crm(q.id).dnd]).toEqual([true, true]);

      expect((await bulkOptOuts(scope)).map((x) => [x.id, x.state, x.crmFlagIsOurs]).sort()).toEqual([[p.id, 'again', true], [q.id, 'again', true]]);
      expect(await undoBulkOptOuts(scope, [p.id, q.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, crmFlag: 'cleared', stillOnList: false }), expect.objectContaining({ ok: true, crmFlag: 'cleared', stillOnList: false })]);
      expect([await refresh(p.id), await refresh(q.id), crm(p.id).dnd, crm(q.id).dnd, await prisma.suppression.count()]).toEqual([false, false, false, false, 0]);
      expect(await bulkOptOuts(scope)).toEqual([]);
    });

    it('one who asked on their own stays blocked, and keeps the shared key on the list', async () => {
      const [p, q] = await twins();
      await mark(q, { by: 'leigh@acumen-strategy.com' });
      expect((await undoBulkOptOuts(scope, [p.id, q.id], ACTOR)).map((x) => x.ok)).toEqual([true, false]);
      const linkedin = personKeys(await person(q.id)).find((k) => k.kind === 'linkedin')!;
      expect(await prisma.suppression.count({ where: { valueHash: suppressionHash('linkedin', linkedin.value) } })).toBe(1);
      expect((await person(q.id)).optedOut).toBe(true);
    });

    it('blocked again by an older entry, they stay blocked', async () => {
      const p = await clean('person-02');
      await prisma.suppression.create({ data: { kind: 'email', valueHash: suppressionHash('email', p.email!.toLowerCase()), reason: 'opted_out', source: 'call_form', createdAt: new Date(Date.now() - 86_400_000) } });
      await mark(p);
      await undoBulkOptOuts(scope, [p.id], ACTOR);
      expect(await refresh(p.id)).toBe(true);
      expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([{ id: p.id, ok: false, error: expect.stringContaining('another reason') }]);
      expect([(await person(p.id)).optedOut, await onList(p.email!)]).toEqual([true, 1]);
    });
  });

  it('someone sent twice comes off the list for both', async () => {
    const p = await clean('person-02');
    await prisma.personCache.update({ where: { id: p.id }, data: { phoneE164: '+12125550142' } });
    await mark(p, { id: 'bw:1' });
    await prisma.suppression.deleteMany({ where: { kind: 'phone_subject' } });
    await mark(p, { id: 'bw:2', crd: '4455667', phones: ['+12125550142'] });
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, stillOnList: false })]);
    expect(await prisma.suppression.count()).toBe(0);
  });

  it('finishes someone undone earlier with an entry left behind', async () => {
    const p = await clean('person-02');
    await mark(p);
    const row = await prisma.suppression.findFirstOrThrow({ where: { kind: 'email' } });
    await undoBulkOptOuts(scope, [p.id], ACTOR);
    await prisma.suppression.create({ data: row });
    expect(await bulkOptOuts(scope)).toEqual([expect.objectContaining({ id: p.id, state: 'listed', crmFlagIsOurs: false })]);
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([{ id: p.id, ok: true, nextAction: 'none', crmFlag: 'kept', stillOnList: false }]);
    expect([await bulkOptOuts(scope), await prisma.suppression.count()]).toEqual([[], 0]);
  });

  it('reopens the next action it cancelled, in the CRM too', async () => {
    const p = await clean('person-02', { nextAction: 'Send the deck', nextActionDueDate: '2027-01-11' });
    const na = await prisma.nextAction.create({ data: { personId: p.id, foUserId: b.users.alisa.id, label: 'Send the deck', dueDate: '2027-01-11', audience: 'CRM', crmPending: false } });
    await mark(p);
    expect((await prisma.nextAction.findUniqueOrThrow({ where: { id: na.id } })).state).toBe('CANCELLED');
    expect(crm(p.id).nextAction).toBeNull();
    expect((await bulkOptOuts(scope))[0].cancelled).toEqual({ label: 'Send the deck', dueDate: '2027-01-11' });
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, nextAction: 'reopened' })]);
    expect(await prisma.nextAction.findUniqueOrThrow({ where: { id: na.id } })).toEqual(expect.objectContaining({ state: 'OPEN', closedAt: null }));
    expect(crm(p.id)).toEqual(expect.objectContaining({ nextAction: 'Send the deck', nextActionDueDate: '2027-01-11' }));
  });

  it('puts back a Next Action only the CRM had, from its timeline; without one it stops, unless told to go on', async () => {
    const old = { nextAction: 'Call about the fund', nextActionDueDate: '2027-01-08' };
    const [p, q] = [await clean('person-02', old), await clean('person-03', old)];
    await mark(p); await mark(q);
    expect(crm(p.id).nextAction).toBeNull();
    mock().clearedNextActions.set(p.id, old);
    expect(await clearedCrmNextAction(p.id, scope)).toEqual(old);
    expect(await undoBulkOptOuts(scope, [p.id, q.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, nextAction: 'put_back' }), { id: q.id, ok: false, error: expect.stringContaining('timeline') }]);
    expect(crm(p.id)).toEqual(expect.objectContaining(old));
    expect(await person(p.id)).toEqual(expect.objectContaining(old));
    expect((await person(q.id)).optedOut).toBe(true);
    expect(await undoBulkOptOuts(scope, [q.id], ACTOR, { withoutNextAction: true })).toEqual([expect.objectContaining({ ok: true, nextAction: 'not_found' })]);
  });

  it('never writes over a Next Action someone has set in the CRM since', async () => {
    const p = await clean('person-02', { nextAction: 'Old', nextActionDueDate: '2027-01-08' });
    await mark(p);
    mock().clearedNextActions.set(p.id, { nextAction: 'Old', nextActionDueDate: '2027-01-08' });
    Object.assign(crm(p.id), { nextAction: 'New', nextActionDueDate: '2027-02-01' });
    expect(await undoBulkOptOuts(scope, [p.id], ACTOR)).toEqual([expect.objectContaining({ ok: true, nextAction: 'kept_newer' })]);
    expect(crm(p.id).nextAction).toBe('New');
  });

  it('the route is for admins, shows by default, and changes only the people named', async () => {
    const { POST } = await import('@/app/api/admin/undo-bulk-opt-out/route');
    const p = await clean('person-02');
    await mark(p);
    const base = { sender: scope.sender, from: scope.from.toISOString(), to: scope.to.toISOString() };
    const ask = async (body: object, headers: Record<string, string> = {}) => { const r = await POST(new NextRequest('http://localhost/api/admin/undo-bulk-opt-out', { method: 'POST', body: JSON.stringify(body), headers })); return { status: r.status, body: await r.json() }; };
    expect((await ask(base)).status).toBe(401);
    who.user = { id: b.users.alisa.id, name: 'Alisa', email: 'a@x.y', role: 'SENIOR_FO', podIds: [] };
    expect((await ask(base)).status).toBe(403);
    who.user = { ...who.user, role: 'ADMIN' };
    expect((await ask(base, { origin: 'https://elsewhere.example' })).status).toBe(403);
    expect((await ask({ ...base, apply: true })).status).toBe(422);
    expect((await ask({ ...base, from: '2026-12-01T00:00:00Z' })).status).toBe(422);
    expect((await ask({ ...base, ids: Array.from({ length: 26 }, (_, i) => `p${i}`) })).status).toBe(422);
    expect((await ask(base)).body).toEqual(expect.objectContaining({ total: 1 }));
    expect((await ask({ ...base, ids: [p.id] })).body.people[0].id).toBe(p.id);
    expect((await person(p.id)).optedOut).toBe(true);
    expect((await ask({ ...base, ids: [p.id], apply: true })).body.results).toEqual([expect.objectContaining({ id: p.id, ok: true })]);
    expect((await person(p.id)).optedOut).toBe(false);
  });
});
