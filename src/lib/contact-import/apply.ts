import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { addNote, createContact } from '../sandbox/contacts';
import { cleanRow, contactInputOf, judgeRow } from './judge';
import { importRefusal, resolveOwners, type Importer } from './owners';
import { KEEP_ALIVE_MS, LEASE_MS } from './store';
import { getSettings } from '../settings';
import { IMPORT_FIELDS, makesContact, mayEdit, mayInclude, verdictWords, type ImportProgress, type ImportResult, type ImportRow, type OwnerPlan } from './types';

/**
 * Confirm an import (owner, 8 Dec 2026: "only applies once they confirm everything"). Nothing reached
 * Cold outreach before this. Two halves, like the read:
 *
 *  - startApply answers at once: the person may import, the import is theirs and ready, at most the cap are
 *    ticked, and the owners they chose can own (so a wrong choice is said in the window, not later). It
 *    takes the import for this confirm only (a double click, a second tab), and keeps the rows as
 *    corrected and the owners chosen.
 *  - finishApply runs after the answer, holding a lease it keeps fresh, and says how far it has got:
 *    every ticked person is judged again, since minutes may have passed; new ones are made one at a
 *    time, each in its own short transaction under the same lock as a Bellwether push (so 500 never
 *    hold the lock at once), owned as the plan says. In a campaign, people already in Cold outreach join
 *    it as they are. 500 contacts take a while on a small server; the window waits with a count.
 *
 * Adding that fails or dies part way leaves those added in Cold outreach and the import ready to confirm
 * again: they are then "already here" and are not made twice.
 */

export type ApplyInput = { rows: Partial<ImportRow>[]; plan: OwnerPlan };
type Result = { ok: true; result: ImportResult } | { ok: false; error: string };

/** The window's edits applied to the rows Cadence read: only the fields a person can type, on rows it knows. */
function mergeEdits(stored: ImportRow[], edited: Partial<ImportRow>[]): ImportRow[] | string {
  const byKey = new Map(edited.filter((r) => r && typeof r.key === 'string').map((r) => [r.key!, r]));
  if (byKey.size !== edited.length) return 'The window sent rows Cadence did not read. Close it and import again.';
  for (const k of byKey.keys()) if (!stored.some((r) => r.key === k)) return 'The window sent rows Cadence did not read. Close it and import again.';
  return stored.map((r) => {
    const e = byKey.get(r.key);
    if (!e) return { ...r, include: false };
    // Someone in the CRM, Do not contact or already here is never changed from the window (owner, 8 Dec 2026).
    if (!mayEdit(r.verdict)) return { ...r, include: e.include === true && mayInclude(r.verdict, true) && r.verdict.kind === 'in_cold' };
    const fields = Object.fromEntries(IMPORT_FIELDS.filter((f) => typeof e[f] === 'string').map((f) => [f, e[f]]));
    return { ...cleanRow({ ...r, ...fields, key: r.key, from: r.from, warnings: r.warnings }), verdict: r.verdict, include: e.include === true };
  });
}

export async function startApply(id: string, user: Importer & { name: string }, input: ApplyInput): Promise<{ ok: true } | { ok: false; error: string }> {
  const refused = importRefusal(user);
  if (refused) return { ok: false, error: refused };
  const imp = await prisma.contactImport.findUnique({ where: { id } });
  if (!imp || imp.createdById !== user.id) return { ok: false, error: 'This import is no longer here. Import the file again.' };
  if (imp.status === 'APPLIED') return { ok: false, error: 'This import was added already.' };
  if (imp.status === 'APPLYING') return { ok: false, error: 'This import is being added already.' };
  if (imp.status !== 'READY') return { ok: false, error: 'This import is not ready to add.' };
  const merged = mergeEdits((imp.rows as unknown as ImportRow[] | null) ?? [], input.rows ?? []);
  if (typeof merged === 'string') return { ok: false, error: merged };
  const ticked = merged.filter((r) => r.include);
  if (!ticked.length) return { ok: false, error: 'Tick at least one person to add.' };
  const cap = (await getSettings()).sandbox.importCap;
  if (ticked.length > cap) return { ok: false, error: `At most ${cap} people can be added at once; ${ticked.length} are ticked. Untick some, or split the file.` };
  const toMake = ticked.filter((r) => makesContact(r.verdict));
  if (toMake.length) {
    const plan = await resolveOwners(user, input.plan, toMake, imp.forCampaign ? imp.podId : null);
    if (!plan.ok) return plan;
  }
  // Taken by this confirm only (a second click, a second tab).
  const taken = await prisma.contactImport.updateMany({ where: { id, status: 'READY' }, data: { status: 'APPLYING', error: null, rows: merged as unknown as Prisma.InputJsonValue, plan: input.plan as unknown as Prisma.InputJsonValue, leaseUntil: new Date(Date.now() + LEASE_MS), progress: { step: 'Adding', done: 0, total: ticked.length } } });
  if (!taken.count) return { ok: false, error: 'This import is being added already.' };
  return { ok: true };
}

export async function finishApply(id: string, user: Importer & { name: string }, actor: AuditActor): Promise<Result> {
  const imp = await prisma.contactImport.findUnique({ where: { id } });
  if (!imp || imp.status !== 'APPLYING') return { ok: false, error: 'This import is not being added.' };
  const mine = { id, status: 'APPLYING' };
  const backToReady = async (error: string) => { await prisma.contactImport.updateMany({ where: mine, data: { status: 'READY', error, leaseUntil: null, progress: Prisma.DbNull } }); return { ok: false as const, error }; };
  const progress = (p: ImportProgress) => prisma.contactImport.updateMany({ where: mine, data: { progress: p, leaseUntil: new Date(Date.now() + LEASE_MS) } });
  const keepAlive = setInterval(() => { void prisma.contactImport.updateMany({ where: mine, data: { leaseUntil: new Date(Date.now() + LEASE_MS) } }).catch(() => null); }, KEEP_ALIVE_MS);
  try {
    const merged = (imp.rows as unknown as ImportRow[] | null) ?? [];
    const ticked = merged.filter((r) => r.include);
    const total = ticked.length;
    // Judged again: someone may have added one of these people since the file was read.
    const judged: ImportRow[] = [];
    for (const [i, r] of ticked.entries()) {
      if (i % 25 === 0) await progress({ step: 'Checking each person again', done: i, total });
      const verdict = await judgeRow(r);
      judged.push({ ...r, verdict: r.verdict.kind === 'maybe_same' && verdict.kind === 'maybe_same' ? r.verdict : verdict });
    }
    const leftOut: ImportResult['leftOut'] = [];
    const name = (r: ImportRow) => `${r.firstName} ${r.lastName}`.trim() || r.from;
    const toMake = judged.filter((r) => makesContact(r.verdict));
    const toJoin = imp.forCampaign ? judged.filter((r) => r.verdict.kind === 'in_cold' && r.verdict.active) : [];
    for (const r of judged) if (!mayInclude(r.verdict, imp.forCampaign)) leftOut.push({ name: name(r), reason: verdictWords(r.verdict, merged) });

    let owners = new Map<string, string>();
    let podId = imp.podId;
    if (toMake.length) {
      // Fewer may be new now than when the numbers were typed; the numbers then are the most each gets.
      const plan = await resolveOwners(user, imp.plan as unknown as OwnerPlan, toMake, imp.forCampaign ? imp.podId : null, { fewerOk: true });
      if (!plan.ok) return backToReady(plan.error);
      owners = plan.owners;
      podId = plan.podId;
    }

    const made: { id: string; ownerId: string }[] = [];
    const sourceNote = `Imported from ${imp.fileName} by ${user.name}`.slice(0, 300);
    for (const [i, r] of toMake.entries()) {
      if (i % 10 === 0) await progress({ step: 'Adding', done: i, total: toMake.length });
      const ownerId = owners.get(r.key)!;
      const created = await createContact(contactInputOf(r), { id: ownerId, podIds: [podId!], ownsContacts: true }, actor, podId, { source: 'CSV', addAnyway: r.verdict.kind === 'maybe_same', createdById: user.id, extra: { companyPhone: r.companyPhone || null, sourceNote }, importId: id });
      if (!created.ok) { leftOut.push({ name: name(r), reason: created.error }); continue; }
      made.push({ id: created.id, ownerId });
      if (r.notes) await addNote(created.id, `From the import: ${r.notes}`, { id: user.id, name: user.name }, actor).catch(() => null);
    }
    const ownerNames = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(made.map((m) => m.ownerId))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    const byOwner = [...new Set(made.map((m) => m.ownerId))].map((oid) => ({ name: ownerNames.get(oid) ?? 'Someone', count: made.filter((m) => m.ownerId === oid).length }));
    const joined = toJoin.map((r) => (r.verdict as { contactId: string }).contactId);
    const joinedOwners = joined.length ? (await prisma.sandboxContact.findMany({ where: { id: { in: joined } }, select: { ownerId: true } })).flatMap((c) => (c.ownerId ? [c.ownerId] : [])) : [];
    const result: ImportResult = {
      added: made.length,
      contactIds: [...made.map((m) => m.id), ...joined],
      byOwner,
      ownerIds: [...new Set([...made.map((m) => m.ownerId), ...joinedOwners])],
      alreadyHere: joined.length,
      leftOut,
    };
    await prisma.contactImport.updateMany({ where: mine, data: { status: 'APPLIED', appliedAt: new Date(), result: result as unknown as Prisma.InputJsonValue, rows: [], leaseUntil: null, progress: Prisma.DbNull } });
    await logAudit({ entityType: 'contact_import', entityId: id, action: 'applied', actor, details: { fileName: imp.fileName, added: made.length, alreadyHere: joined.length, leftOut: leftOut.length, podId, forCampaign: imp.forCampaign } });
    return { ok: true, result };
  } catch (err) {
    console.warn('[contact-import] apply failed', err);
    return backToReady('Cadence could not finish adding these contacts. Those already added are in Cold outreach; confirm again to add the rest.');
  } finally {
    clearInterval(keepAlive);
  }
}

/** Both halves at once: for tests and scripts, where nothing waits on an answer. */
export async function applyImport(id: string, user: Importer & { name: string }, input: ApplyInput, actor: AuditActor): Promise<Result> {
  const started = await startApply(id, user, input);
  if (!started.ok) return started;
  return finishApply(id, user, actor);
}
