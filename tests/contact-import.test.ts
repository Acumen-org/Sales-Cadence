import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '@prisma/client';
import { prisma } from '@/lib/db';
import { userActor } from '@/lib/audit';
import { resetEnvCache } from '@/lib/env';
import { getSettings, invalidateSettingsCache, saveSettingsSection } from '@/lib/settings';
import { AI_NOT_SET_UP } from '@/lib/ai/connection';
import { POST as fakeAi } from '@/app/api/test/fake-ai/chat/completions/route';
import { ADD_STOPPED, createImport, importView, READ_STOPPED, runRead } from '@/lib/contact-import/store';
import { applyImport, finishApply, startApply } from '@/lib/contact-import/apply';
import { ownerChoices } from '@/lib/contact-import/owners';
import type { ImportRow, OwnerPlan } from '@/lib/contact-import/types';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { readyContact } from './helpers/sandbox';

/**
 * Import contacts with Cadence AI (owner, 8 Dec 2026), against the database: a file read by a model
 * server (the stand-in the browser tests use), each person judged by Cadence, owners chosen, and nothing
 * in Cold outreach until the confirm. At most the cap (Settings > Cold outreach, 300) at once; a model failure is one ticket for Biz Ops.
 */

const fetchImpl = ((url: string, init: RequestInit) => fakeAi(new Request(String(url), init))) as unknown as typeof fetch;
const failing = (async () => new Response('upstream error', { status: 503 })) as unknown as typeof fetch;

let b: Basics;
const rep = (u: Basics['users']['alisa'], role: Role, podIds: string[]) => ({ id: u.id, name: u.name, role, podIds });
const actorOf = (u: { id: string; name: string }) => userActor(u);

function setModel(on: boolean) {
  if (on) { process.env.CADENCE_AI_URL = 'http://models.local/v1'; process.env.CADENCE_AI_MODEL = 'test-model'; process.env.CADENCE_AI_PICTURE_MODEL = 'test-vision'; }
  else { delete process.env.CADENCE_AI_URL; delete process.env.CADENCE_AI_MODEL; delete process.env.CADENCE_AI_PICTURE_MODEL; }
  resetEnvCache();
}

const TABLE = [
  ['First Name', 'Last Name', 'Email', 'Firm', 'Title', 'AUM'],
  ['Nora', 'Quinn', 'nora@quinn-wealth.com', 'Quinn Wealth', 'Partner', '$300M'],
  ['Omar', 'Reyes', 'omar@reyes-capital.com', 'Reyes Capital', 'CIO', ''],
  ['Nora', 'Quinn', 'nora@quinn-wealth.com', 'Quinn Wealth', 'Partner', ''],
  ['Ana', 'Ours', 'ana@acumen-strategy.com', 'Acumen Strategy', 'Analyst', ''],
];

async function readyImport(userId: string, rows: string[][] = TABLE, opts: { podId?: string | null; forCampaign?: boolean } = {}) {
  const id = await createImport({ userId, fileName: 'list.xlsx', decoded: { kind: 'table', rows, note: null }, podId: opts.podId ?? null, forCampaign: opts.forCampaign ?? false });
  await runRead(id, { fetchImpl });
  return id;
}
const view = async (id: string, userId: string) => (await importView(id, userId))!;
const asSent = (rows: ImportRow[]) => rows.map((r) => ({ key: r.key, include: r.include, firstName: r.firstName, lastName: r.lastName, email: r.email }));

describe('Import contacts with Cadence AI (owner, 8 Dec 2026)', () => {
  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
    setModel(true);
  });
  afterAll(() => setModel(false));

  it('reads a table by its columns, and Cadence judges every person: new, already here, a repeat, one of ours', async () => {
    const here = await readyContact(b.users.karson.id, b.pods.Alisa.id, { firstName: 'Omar', lastName: 'Reyes', email: 'omar@reyes-capital.com' });
    const id = await readyImport(b.users.alisa.id);
    const v = await view(id, b.users.alisa.id);
    expect(v.status).toBe('READY');
    expect(v.rows.map((r) => [r.firstName, r.verdict.kind, r.include])).toEqual([['Nora', 'new', true], ['Omar', 'in_cold', false], ['Nora', 'repeat', false], ['Ana', 'refused', false]]);
    expect(v.rows[0].notes).toBe('AUM: $300M');
    expect(v.rows[1].verdict).toMatchObject({ contactId: here.id, owner: b.users.karson.name });
    // Nothing is in Cold outreach yet, and what was uploaded is gone.
    expect(await prisma.sandboxContact.count({ where: { source: 'CSV' } })).toBe(0);
    expect((await prisma.contactImport.findUniqueOrThrow({ where: { id } })).source).toBeNull();
    // Only its maker sees it.
    expect(await importView(id, b.users.karson.id)).toBeNull();
  });

  it('reads pasted text person by person', async () => {
    const id = await createImport({ userId: b.users.alisa.id, fileName: 'Pasted text', decoded: { kind: 'text', text: 'Met at the CFA dinner:\nPia Stone, Wealth Advisor, Stone Partners, pia@stonepartners.com, (312) 555-0144\nThanks, see you soon', note: null }, podId: null, forCampaign: false });
    await runRead(id, { fetchImpl });
    const v = await view(id, b.users.alisa.id);
    expect(v.rows).toHaveLength(1);
    expect(v.rows[0]).toMatchObject({ firstName: 'Pia', lastName: 'Stone', email: 'pia@stonepartners.com', phone: '+13125550144', companyName: 'Stone Partners' });
  });

  it('adds nothing until confirmed; confirmed by a rep for themselves, the new contacts are theirs, imported, and it cannot be added twice', async () => {
    const id = await readyImport(b.users.alisa.id);
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    const r = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, actorOf(alisa));
    // Nora and Omar are new; the repeat of Nora and our own Ana are left out.
    expect(r).toMatchObject({ ok: true, result: { added: 2, byOwner: [{ name: b.users.alisa.name, count: 2 }] } });
    // Those were never ticked; "left out" names only someone ticked whom Cadence refused at the moment of adding.
    expect(r.ok && r.result.leftOut).toEqual([]);
    const made = await prisma.sandboxContact.findFirstOrThrow({ where: { email: 'nora@quinn-wealth.com' } });
    expect(made).toMatchObject({ source: 'CSV', ownerId: alisa.id, podId: b.pods.Alisa.id, createdById: alisa.id });
    expect(made.sourceNote).toContain('list.xlsx');
    // What the file said about her beyond the fields is a note on the contact.
    expect((await prisma.sandboxNote.findFirstOrThrow({ where: { sandboxContactId: made.id } })).body).toBe('From the import: AUM: $300M');
    const again = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, actorOf(alisa));
    expect(again).toMatchObject({ ok: false, error: 'This import was added already.' });
  });

  it('never lets an admin own contacts, and shares them evenly among FOs of the pod instead', async () => {
    const rows = [TABLE[0], ...Array.from({ length: 6 }, (_, i) => [`Person${i}`, `Last${i}`, `p${i}@firm${i}.com`, `Firm ${i}`, 'Advisor', ''])];
    const ria = rep(b.users.ria, 'ADMIN', []);
    const id = await readyImport(ria.id, rows);
    const choices = await ownerChoices(ria, null);
    expect(choices.meRefusal).toMatch(/Admins do not own/);
    const v = await view(id, ria.id);
    const me = await applyImport(id, ria, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, actorOf(ria));
    expect(me).toMatchObject({ ok: false });
    const plan: OwnerPlan = { mode: 'share', podId: b.pods.Alisa.id, foIds: [b.users.alisa.id, b.users.karson.id], method: 'even', keepFirms: true };
    const r = await applyImport(id, ria, { rows: asSent(v.rows), plan }, actorOf(ria));
    expect(r.ok).toBe(true);
    const owners = await prisma.sandboxContact.groupBy({ by: ['ownerId'], where: { source: 'CSV' }, _count: { _all: true } });
    expect(owners.map((o) => o._count._all).sort()).toEqual([3, 3]);
  });

  it('refuses an owner who is not an FO of the pod, and numbers that do not add up', async () => {
    const id = await readyImport(b.users.alisa.id);
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    const leigh = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'share', podId: b.pods.Alisa.id, foIds: [b.users.leigh.id], method: 'even', keepFirms: true } }, actorOf(alisa));
    expect(leigh).toMatchObject({ ok: false, error: expect.stringMatching(/no longer an active FO of this pod/) });
    const wrong = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'share', podId: b.pods.Alisa.id, foIds: [b.users.karson.id], method: 'numbers', numbers: { [b.users.karson.id]: 5 }, keepFirms: true } }, actorOf(alisa));
    expect(wrong).toMatchObject({ ok: false, error: expect.stringMatching(/add up to 5, but 2/) });
    // Refused, the import is still there to put right.
    expect((await prisma.contactImport.findUniqueOrThrow({ where: { id } })).status).toBe('READY');
  });

  it('adds at most the cap at once (300 unless an admin changes it), checked on the server', async () => {
    const rows = [TABLE[0], ...Array.from({ length: 301 }, (_, i) => [`P${i}`, `L${i}`, `p${i}@f${i}.com`, `F${i}`, '', ''])];
    const id = await readyImport(b.users.alisa.id, rows);
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    expect(v.rows.filter((r) => r.include)).toHaveLength(301);
    const r = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, actorOf(alisa));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/At most 300/) });
  });

  it('for a campaign: people already in Cold outreach join it as they are, beside the new ones', async () => {
    const here = await readyContact(b.users.karson.id, b.pods.Alisa.id, { firstName: 'Omar', lastName: 'Reyes', email: 'omar@reyes-capital.com' });
    const id = await readyImport(b.users.alisa.id, TABLE, { podId: b.pods.Alisa.id, forCampaign: true });
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    expect(v.rows.find((r) => r.firstName === 'Omar')!.include).toBe(true);
    const r = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, actorOf(alisa));
    expect(r.ok && r.result.contactIds).toContain(here.id);
    expect(r.ok && r.result.ownerIds.sort()).toEqual([alisa.id, b.users.karson.id].sort());
    // A campaign's import goes to the campaign's pod only.
    const id2 = await readyImport(b.users.ria.id, [TABLE[0], ['Lena', 'Ford', 'lena@ford-advisors.com', 'Ford Advisors', 'Partner', '']], { podId: b.pods.Alisa.id, forCampaign: true });
    const v2 = await view(id2, b.users.ria.id);
    const other = await applyImport(id2, rep(b.users.ria, 'ADMIN', []), { rows: asSent(v2.rows), plan: { mode: 'share', podId: b.pods.Leigh.id, foIds: [b.users.leigh.id], method: 'even', keepFirms: true } }, actorOf(b.users.ria));
    expect(other).toMatchObject({ ok: false, error: expect.stringMatching(/campaign's pod/) });
  });

  it('a model server that fails is one ticket for Biz Ops, kept up to date, closed by the next read that works', async () => {
    const first = await createImport({ userId: b.users.alisa.id, fileName: 'a.csv', decoded: { kind: 'table', rows: TABLE, note: null }, podId: null, forCampaign: false });
    await runRead(first, { fetchImpl: failing });
    const v = await view(first, b.users.alisa.id);
    expect(v.status).toBe('FAILED');
    expect(v.error).toMatch(/Biz Ops have a ticket/);
    const second = await createImport({ userId: b.users.alisa.id, fileName: 'b.csv', decoded: { kind: 'table', rows: TABLE, note: null }, podId: null, forCampaign: false });
    await runRead(second, { fetchImpl: failing });
    const tickets = await prisma.ticket.findMany({ where: { kind: 'AI_IMPORT' } });
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ open: true, details: expect.objectContaining({ failures: 2, lastFile: 'b.csv' }) });
    await readyImport(b.users.alisa.id);
    expect(await prisma.ticket.count({ where: { kind: 'AI_IMPORT', open: true } })).toBe(0);
  });

  it('with no model connected says so to the importer, and raises no ticket', async () => {
    setModel(false);
    const id = await createImport({ userId: b.users.alisa.id, fileName: 'a.csv', decoded: { kind: 'table', rows: TABLE, note: null }, podId: null, forCampaign: false });
    await runRead(id, { fetchImpl });
    expect((await view(id, b.users.alisa.id)).error).toBe(AI_NOT_SET_UP);
    expect(await prisma.ticket.count({ where: { kind: 'AI_IMPORT' } })).toBe(0);
  });

  it('a read that died (a restart) fails and says to import again, instead of reading for ever', async () => {
    const id = await createImport({ userId: b.users.alisa.id, fileName: 'a.csv', decoded: { kind: 'table', rows: TABLE, note: null }, podId: null, forCampaign: false });
    await prisma.contactImport.update({ where: { id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    const v = await view(id, b.users.alisa.id);
    expect(v).toMatchObject({ status: 'FAILED', error: READ_STOPPED });
  });

  it('a read that finishes after the import was discarded does not bring it back', async () => {
    const id = await createImport({ userId: b.users.alisa.id, fileName: 'a.csv', decoded: { kind: 'table', rows: TABLE, note: null }, podId: null, forCampaign: false });
    const slow = (async (url: string, init: RequestInit) => {
      // The person discards while the model is still answering.
      await prisma.contactImport.update({ where: { id }, data: { status: 'DISCARDED' } });
      return fetchImpl(url, init);
    }) as unknown as typeof fetch;
    await runRead(id, { fetchImpl: slow });
    expect((await prisma.contactImport.findUniqueOrThrow({ where: { id } })).status).toBe('DISCARDED');
  });

  it('adds 500 people in one confirm, each owned as shared, and says how far it got', async () => {
    // 500 is the most the cap can be set to.
    await saveSettingsSection('sandbox', { ...(await getSettings()).sandbox, importCap: 500 });
    invalidateSettingsCache();
    const rows = [TABLE[0], ...Array.from({ length: 500 }, (_, i) => [`P${i}`, `L${i}`, `p${i}@f${i}.com`, `Firm ${i % 40}`, 'Advisor', ''])];
    const id = await readyImport(b.users.alisa.id, rows);
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    const t0 = Date.now();
    const r = await applyImport(id, alisa, { rows: asSent(v.rows), plan: { mode: 'share', podId: b.pods.Alisa.id, foIds: [alisa.id, b.users.karson.id], method: 'even', keepFirms: true } }, actorOf(alisa));
    const ms = Date.now() - t0;
    console.log(`[contact-import] 500 people confirmed in ${ms} ms`);
    expect(r).toMatchObject({ ok: true, result: { added: 500 } });
    expect(await prisma.sandboxContact.count({ where: { source: 'CSV' } })).toBe(500);
    const owners = await prisma.sandboxContact.groupBy({ by: ['ownerId'], where: { source: 'CSV' }, _count: { _all: true } });
    // 40 firms of 12 or 13 people, kept together: evenly is 250 each.
    expect(owners.map((o) => o._count._all)).toEqual([250, 250]);
  }, 300_000);

  it('adding that died part way can be confirmed again: those already added are not made twice', async () => {
    const id = await readyImport(b.users.alisa.id);
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    expect(await startApply(id, alisa, { rows: asSent(v.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } })).toEqual({ ok: true });
    // One of the two was added before the restart.
    await readyContact(alisa.id, b.pods.Alisa.id, { firstName: 'Nora', lastName: 'Quinn', email: 'nora@quinn-wealth.com', source: 'CSV' });
    await prisma.contactImport.update({ where: { id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    const stopped = await view(id, alisa.id);
    expect(stopped).toMatchObject({ status: 'READY', error: ADD_STOPPED });
    const again = await applyImport(id, alisa, { rows: asSent(stopped.rows), plan: { mode: 'me', podId: b.pods.Alisa.id } }, actorOf(alisa));
    expect(again).toMatchObject({ ok: true, result: { added: 1, leftOut: [{ name: 'Nora Quinn', reason: expect.stringMatching(/Already in Cold outreach/) }] } });
    expect(await prisma.sandboxContact.count({ where: { email: 'nora@quinn-wealth.com' } })).toBe(1);
  });

  it('numbers typed for each FO still work when fewer turn out new at the moment of adding', async () => {
    const id = await readyImport(b.users.alisa.id);
    const alisa = rep(b.users.alisa, 'SENIOR_FO', [b.pods.Alisa.id]);
    const v = await view(id, alisa.id);
    const plan: OwnerPlan = { mode: 'share', podId: b.pods.Alisa.id, foIds: [alisa.id, b.users.karson.id], method: 'numbers', numbers: { [alisa.id]: 1, [b.users.karson.id]: 1 }, keepFirms: true };
    expect(await startApply(id, alisa, { rows: asSent(v.rows), plan })).toEqual({ ok: true });
    await readyContact(b.users.karson.id, b.pods.Alisa.id, { firstName: 'Omar', lastName: 'Reyes', email: 'omar@reyes-capital.com' });
    const r = await finishApply(id, alisa, actorOf(alisa));
    expect(r).toMatchObject({ ok: true, result: { added: 1 } });
  });

  it('reads a picture with the picture model, and says to check what it read', async () => {
    const id = await createImport({ userId: b.users.alisa.id, fileName: 'card.jpg', decoded: { kind: 'picture', mediaType: 'image/jpeg', base64: 'AAAA' }, podId: null, forCampaign: false });
    await runRead(id, { fetchImpl });
    const v = await view(id, b.users.alisa.id);
    expect(v.rows[0]).toMatchObject({ firstName: 'Pat', lastName: 'Picture', warnings: ['Read from a picture: check the details.'] });
  });
});
