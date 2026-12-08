import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { addNote, createContact } from '../sandbox/contacts';
import { cleanRow, contactInputOf, judgeRow } from './judge';
import { importRefusal, resolveOwners, type Importer } from './owners';
import { IMPORT_CAP, IMPORT_FIELDS, makesContact, mayInclude, verdictWords, type ImportResult, type ImportRow, type OwnerPlan } from './types';

/**
 * Confirm an import (owner, 8 Dec 2026: "only applies once they confirm everything"). Nothing reached
 * Cold outreach before this. Every ticked person is judged again now, since minutes may have passed;
 * new ones are made one at a time, each in its own short transaction under the same lock as a Bellwether
 * push (so 500 contacts never hold the lock at once), owned as the plan says. In a campaign, people
 * already in Cold outreach join it as they are. At most 500 at a time, checked here as well as in the
 * window. A double click cannot apply twice: the import is taken by one confirm only.
 */

export type ApplyInput = { rows: Partial<ImportRow>[]; plan: OwnerPlan };

/** The window's edits applied to the rows Cadence read: only the fields a person can type, on rows it knows. */
function mergeEdits(stored: ImportRow[], edited: Partial<ImportRow>[]): ImportRow[] | string {
  const byKey = new Map(edited.filter((r) => r && typeof r.key === 'string').map((r) => [r.key!, r]));
  if (byKey.size !== edited.length) return 'The window sent rows Cadence did not read. Close it and import again.';
  for (const k of byKey.keys()) if (!stored.some((r) => r.key === k)) return 'The window sent rows Cadence did not read. Close it and import again.';
  return stored.map((r) => {
    const e = byKey.get(r.key);
    if (!e) return { ...r, include: false };
    const fields = Object.fromEntries(IMPORT_FIELDS.filter((f) => typeof e[f] === 'string').map((f) => [f, e[f]]));
    return { ...cleanRow({ ...r, ...fields, key: r.key, from: r.from, warnings: r.warnings }), verdict: r.verdict, include: e.include === true };
  });
}

export async function applyImport(id: string, user: Importer & { name: string }, input: ApplyInput, actor: AuditActor): Promise<{ ok: true; result: ImportResult } | { ok: false; error: string }> {
  const refused = importRefusal(user);
  if (refused) return { ok: false, error: refused };
  const imp = await prisma.contactImport.findUnique({ where: { id } });
  if (!imp || imp.createdById !== user.id) return { ok: false, error: 'This import is no longer here. Import the file again.' };
  if (imp.status === 'APPLIED') return { ok: false, error: 'This import was added already.' };
  if (imp.status !== 'READY') return { ok: false, error: 'This import is not ready to add.' };
  const merged = mergeEdits((imp.rows as unknown as ImportRow[] | null) ?? [], input.rows ?? []);
  if (typeof merged === 'string') return { ok: false, error: merged };
  const ticked = merged.filter((r) => r.include);
  if (!ticked.length) return { ok: false, error: 'Tick at least one person to add.' };
  if (ticked.length > IMPORT_CAP) return { ok: false, error: `At most ${IMPORT_CAP} people can be added at once; ${ticked.length} are ticked. Untick some, or split the file.` };

  // Taken by this confirm only (a second click, a second tab).
  const taken = await prisma.contactImport.updateMany({ where: { id, status: 'READY' }, data: { status: 'APPLYING' } });
  if (!taken.count) return { ok: false, error: 'This import is being added already.' };
  try {
    // Judged again: someone may have added one of these people since the file was read.
    const judged: ImportRow[] = [];
    for (const r of ticked) {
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
      const plan = await resolveOwners(user, input.plan, toMake, imp.forCampaign ? imp.podId : null);
      if (!plan.ok) { await prisma.contactImport.update({ where: { id }, data: { status: 'READY' } }); return plan; }
      owners = plan.owners;
      podId = plan.podId;
    }

    const made: { id: string; ownerId: string }[] = [];
    const sourceNote = `Imported from ${imp.fileName} by ${user.name}`.slice(0, 300);
    for (const r of toMake) {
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
    await prisma.contactImport.update({ where: { id }, data: { status: 'APPLIED', appliedAt: new Date(), result: result as unknown as Prisma.InputJsonValue, rows: [] } });
    await logAudit({ entityType: 'contact_import', entityId: id, action: 'applied', actor, details: { fileName: imp.fileName, added: made.length, alreadyHere: joined.length, leftOut: leftOut.length, podId, forCampaign: imp.forCampaign } });
    return { ok: true, result };
  } catch (err) {
    // Whatever was made stays (each in its own transaction); the window says so and can be confirmed again for the rest.
    await prisma.contactImport.updateMany({ where: { id, status: 'APPLYING' }, data: { status: 'READY' } });
    console.warn('[contact-import] apply failed', err);
    return { ok: false, error: 'Cadence could not finish adding these contacts. Some may have been added: check Cold outreach before trying again.' };
  }
}
