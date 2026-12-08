import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { prisma } from '@/lib/db';
import { SYSTEM_ACTOR, userActor } from '@/lib/audit';
import { resetEnvCache } from '@/lib/env';
import { invalidateSettingsCache, saveSettingsSection, getSettings } from '@/lib/settings';
import { createApiKey } from '@/lib/public-api/keys';
import { handleReadApi, resetReadApiLimits } from '@/lib/public-api/http';
import { POST as fakeAi } from '@/app/api/test/fake-ai/chat/completions/route';
import { createImport, importView, runRead } from '@/lib/contact-import/store';
import { applyImport } from '@/lib/contact-import/apply';
import { verdictWords, mayEdit, type ImportRow } from '@/lib/contact-import/types';
import { PendingCalls } from '@/components/calls/post-call-form';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { readyContact } from './helpers/sandbox';

/**
 * Owner, 8 Dec 2026, after the first import shipped: someone in the CRM or Do not contact is never
 * added and the window says which; one import adds at most the cap Settings > Cold outreach holds
 * (300); a rep must clearly see every call form waiting; and the dialpad can ask Cadence before it
 * dials, so a rep with forms waiting cannot call around Cadence.
 */

const fetchImpl = ((url: string, init: RequestInit) => fakeAi(new Request(String(url), init))) as unknown as typeof fetch;
let b: Basics;
const rep = (u: Basics['users']['alisa']) => ({ id: u.id, name: u.name, role: 'SENIOR_FO' as const, podIds: [b.pods.Alisa.id] });
const asSent = (rows: ImportRow[]) => rows.map((r) => ({ key: r.key, include: r.include, firstName: r.firstName, lastName: r.lastName, email: r.email }));

function setModel(on: boolean) {
  if (on) { process.env.CADENCE_AI_URL = 'http://models.local/v1'; process.env.CADENCE_AI_MODEL = 'test-model'; }
  else { delete process.env.CADENCE_AI_URL; delete process.env.CADENCE_AI_MODEL; }
  resetEnvCache();
}

async function readyImport(userId: string, rows: string[][]) {
  const id = await createImport({ userId, fileName: 'list.csv', decoded: { kind: 'table', rows, note: null }, podId: null, forCampaign: false });
  await runRead(id, { fetchImpl });
  return (await importView(id, userId))!;
}

describe('Import a file: the CRM, Do not contact and the cap (owner, 8 Dec 2026)', () => {
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
    setModel(true);
  });
  afterAll(() => setModel(false));

  it('says who is in the CRM and who is Do not contact, never adds them, and lets nobody edit them in', async () => {
    const crm = await prisma.personCache.findFirstOrThrow({ where: { email: { not: null }, deletedAt: null } });
    await readyContact(b.users.karson.id, b.pods.Alisa.id, { firstName: 'Opal', lastName: 'Out', email: 'opal@out-wealth.com', optedOutAt: new Date(), status: 'OPTED_OUT' });
    const v = await readyImport(b.users.alisa.id, [
      ['First Name', 'Last Name', 'Email', 'Firm'],
      [crm.firstName || 'Crm', crm.lastName || 'Person', crm.email!, 'Some Firm'],
      ['Opal', 'Out', 'opal@out-wealth.com', 'Out Wealth'],
      ['Nell', 'New', 'nell@new-capital.com', 'New Capital'],
    ]);
    const [inCrm, dnc, fresh] = v.rows;
    expect(inCrm.verdict).toMatchObject({ kind: 'refused', why: 'crm' });
    expect(verdictWords(inCrm.verdict)).toMatch(/^In the CRM: not added/);
    expect(dnc.verdict).toMatchObject({ kind: 'refused', why: 'dnc' });
    expect(verdictWords(dnc.verdict)).toMatch(/^Do not contact: not added/);
    expect([inCrm.include, dnc.include, fresh.include]).toEqual([false, false, true]);
    expect([mayEdit(inCrm.verdict), mayEdit(dnc.verdict), mayEdit(fresh.verdict)]).toEqual([false, false, true]);

    // A window that ticks them and changes their email anyway adds neither.
    const sent = v.rows.map((r) => ({ key: r.key, include: true, firstName: r.firstName, lastName: r.lastName, email: r.key === fresh.key ? r.email : `changed-${r.key}@elsewhere.com` }));
    const alisa = rep(b.users.alisa);
    const r = await applyImport(v.id, alisa, { rows: sent, plan: { mode: 'me', podId: b.pods.Alisa.id } }, userActor(alisa));
    expect(r).toMatchObject({ ok: true, result: { added: 1 } });
    expect(await prisma.sandboxContact.count({ where: { email: { startsWith: 'changed-' } } })).toBe(0);
    expect(await prisma.sandboxContact.count({ where: { source: 'CSV' } })).toBe(1);
  });

  it('adds at most the cap Settings > Cold outreach holds: 300 unless an admin changes it', async () => {
    expect((await getSettings()).sandbox.importCap).toBe(300);
    await saveSettingsSection('sandbox', { ...(await getSettings()).sandbox, importCap: 2 });
    invalidateSettingsCache();
    const v = await readyImport(b.users.alisa.id, [['First Name', 'Last Name', 'Email'], ['A', 'One', 'a@one.com'], ['B', 'Two', 'b@two.com'], ['C', 'Three', 'c@three.com']]);
    const alisa = rep(b.users.alisa);
    const r = await applyImport(v.id, alisa, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, userActor(alisa));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/At most 2 people/) });
  });
});

describe('call forms waiting: seen, and asked by the dialpad (owner, 8 Dec 2026)', () => {
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
    await resetReadApiLimits();
  });

  it('the notice offers every waiting call, not five and a count', () => {
    const calls = Array.from({ length: 31 }, (_, i) => ({ id: `c${i}`, name: `Call ${i}`, at: 'today 10:00 CT', incoming: false }));
    const html = renderToStaticMarkup(createElement(PendingCalls, { calls, total: 31, calling: null }));
    expect(html).toContain('31 calls need their form before you can call again.');
    expect(html).toContain('See all 31');
    expect(renderToStaticMarkup(createElement(PendingCalls, { calls: calls.slice(0, 3), total: 3, calling: null }))).not.toContain('See all');
  });

  it('GET /api/v1/call-gate tells the dialpad a rep with a form waiting may not call, and why', async () => {
    const made = await createApiKey({ name: 'h00ks dialpad', scopes: ['call-gate'], expiresInDays: 90, allowedIps: [] }, { id: b.users.ria.id, name: 'Ria' }, SYSTEM_ACTOR);
    if (!made.ok) throw new Error(made.error);
    const ask = async (q: string) => { const res = await handleReadApi(new Request(`http://cadence.test/api/v1/call-gate?${q}`, { headers: { authorization: `Bearer ${made.key}` } })); return { status: res.status, body: await res.json() }; };

    expect((await ask(`email=${encodeURIComponent(b.users.alisa.email)}`)).body.data).toMatchObject({ known: true, mayCall: true, formsWaiting: 0, message: null });
    for (const at of [new Date(Date.now() - 86_400_000), new Date(Date.now() - 3600_000)]) {
      await prisma.callLog.create({ data: { source: 'TWILIO_IMPORT', direction: 'OUTBOUND', toNumber: '+18472342280', status: 'COMPLETED', statusRank: 5, startedAt: at, userId: b.users.alisa.id, formDueAt: at } });
    }
    const byEmail = await ask(`email=${encodeURIComponent(b.users.alisa.email.toUpperCase())}`);
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.data).toMatchObject({ known: true, name: b.users.alisa.name, mayCall: false, formsWaiting: 2, oldest: { with: '+18472342280' } });
    expect(byEmail.body.data.message).toMatch(/^2 calls need their form in Cadence before you can call again\. Fill in the form for your call with \+18472342280/);
    expect(byEmail.body.data.fillUrl).toMatch(/\/home$/);
    // The dialpad's own name for the rep works too (aliases: tw_alisa).
    expect((await ask('identity=client:TW_ALISA')).body.data).toMatchObject({ known: true, mayCall: false });
    // Someone Cadence does not know may call: it is not Cadence's to stop.
    expect((await ask('email=stranger@example.com')).body.data).toEqual({ known: false, mayCall: true });
    expect((await ask('')).status).toBe(422);

    const other = await createApiKey({ name: 'Reports only', scopes: ['reports'], expiresInDays: 90, allowedIps: [] }, { id: b.users.ria.id, name: 'Ria' }, SYSTEM_ACTOR);
    if (!other.ok) throw new Error(other.error);
    const refused = await handleReadApi(new Request(`http://cadence.test/api/v1/call-gate?email=x@y.com`, { headers: { authorization: `Bearer ${other.key}` } }));
    expect(refused.status).toBe(403);
  });
});
