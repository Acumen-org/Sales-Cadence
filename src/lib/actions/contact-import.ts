'use server';

import { revalidatePath } from 'next/cache';
import { prisma } from '../db';
import { requireUser } from '../auth/current-user';
import { userActor } from '../audit';
import { afterResponse } from '../engine/sync-out';
import { COLD_CONTACT_BASE } from '../subject';
import { finishApply, startApply, type ApplyInput } from '../contact-import/apply';
import { cleanRow, judgeRow } from '../contact-import/judge';
import { importRefusal, ownerChoices } from '../contact-import/owners';
import { importView, neverStarted, runRead } from '../contact-import/store';
import { mayEdit, type ImportRow, type ImportView, type OwnerChoices } from '../contact-import/types';

/**
 * The import window's server actions (owner, 8 Dec 2026). Only the person who uploaded a file sees its
 * import. The upload itself is a route (/api/cold-outreach/import): a file can be larger than a server
 * action takes.
 */

/** The import as it stands; a read the upload's follow-up never started is started now. */
export async function contactImportAction(id: string): Promise<ImportView | null> {
  const user = await requireUser();
  const imp = await prisma.contactImport.findUnique({ where: { id }, select: { createdById: true, status: true, leaseUntil: true, createdAt: true } });
  if (imp && imp.createdById === user.id && neverStarted(imp)) await afterResponse(() => runRead(id));
  return importView(id, user.id);
}

export async function importOwnerChoicesAction(id: string): Promise<OwnerChoices | { error: string }> {
  const user = await requireUser();
  const refused = importRefusal(user);
  if (refused) return { error: refused };
  const imp = await prisma.contactImport.findUnique({ where: { id }, select: { createdById: true, forCampaign: true, podId: true } });
  if (!imp || imp.createdById !== user.id) return { error: 'This import is no longer here.' };
  return ownerChoices(user, imp.forCampaign ? imp.podId : null);
}

/** One row as the person corrected it, cleaned and judged again. */
export async function checkImportRowAction(id: string, row: Partial<ImportRow> & { key: string }): Promise<ImportRow | { error: string }> {
  const user = await requireUser();
  const imp = await prisma.contactImport.findUnique({ where: { id }, select: { createdById: true, status: true, rows: true } });
  if (!imp || imp.createdById !== user.id || imp.status !== 'READY') return { error: 'This import is no longer open.' };
  const stored = ((imp.rows as unknown as ImportRow[] | null) ?? []).find((r) => r.key === row.key);
  if (!stored) return { error: 'That row is not in this import.' };
  // Someone in the CRM, Do not contact or already here is never changed from the window (owner, 8 Dec 2026).
  if (!mayEdit(stored.verdict)) return { error: 'This person cannot be added, so they cannot be changed here.' };
  const cleaned = cleanRow({ ...stored, ...row, key: stored.key, from: stored.from, warnings: [] });
  return { ...cleaned, verdict: await judgeRow(cleaned) };
}

/**
 * Confirm: checked at once (owners, the 500 cap), then the contacts are added after the answer, so 500 on a
 * small server never hang the request; the window asks how far it has got, as while reading.
 */
export async function confirmContactImportAction(id: string, input: ApplyInput): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser();
  const r = await startApply(id, user, input);
  if (!r.ok) return r;
  // The window re-reads the page itself once the contacts are in (router.refresh).
  await afterResponse(async () => { await finishApply(id, user, userActor(user)); });
  revalidatePath(COLD_CONTACT_BASE, 'layout');
  return { ok: true };
}

/** Discard: nothing was added, and the import goes. */
export async function discardContactImportAction(id: string): Promise<{ ok: true }> {
  const user = await requireUser();
  await prisma.contactImport.updateMany({ where: { id, createdById: user.id, status: { in: ['READING', 'READY', 'FAILED'] } }, data: { status: 'DISCARDED', rows: [], source: null } });
  return { ok: true };
}
