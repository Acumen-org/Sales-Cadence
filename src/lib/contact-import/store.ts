import { Prisma, type ContactImport } from '@prisma/client';
import { prisma } from '../db';
import { aiConnection, AI_NOT_SET_UP } from '../ai/connection';
import { aiTrouble, aiWorking } from '../ai/tickets';
import type { Decoded } from './files';
import { judgeRows } from './judge';
import { readPicture, readTable, readText, type ReadDeps } from './read';
import type { ImportProgress, ImportResult, ImportRow, ImportView } from './types';

/**
 * An import's life (owner, 8 Dec 2026): made when the file is uploaded (READING), read by Cadence AI
 * after the upload has answered, so the window never waits on the model in one request; READY with its
 * people, or FAILED with why; APPLIED once confirmed, or DISCARDED. What was uploaded is cleared as soon
 * as it is read. A read holds a lease, kept fresh while it works: one that died (a deploy, a restart)
 * fails and says to try again rather than reading for ever. Imports nobody confirmed go after a day.
 */

const LEASE_MS = 4 * 60_000;
/** Kept this long when nobody confirms; applied ones a week, for the window's last step and the studio. */
const UNCONFIRMED_KEEP_MS = 24 * 3600_000;
const APPLIED_KEEP_MS = 7 * 24 * 3600_000;
export const READ_STOPPED = 'The read stopped before it finished (Cadence restarted). Import the file again.';

export async function sweepImports(now = new Date()): Promise<number> {
  const r = await prisma.contactImport.deleteMany({ where: { OR: [{ status: { in: ['READING', 'READY', 'FAILED', 'DISCARDED'] }, createdAt: { lt: new Date(now.getTime() - UNCONFIRMED_KEEP_MS) } }, { status: 'APPLIED', createdAt: { lt: new Date(now.getTime() - APPLIED_KEEP_MS) } }] } });
  return r.count;
}

/** A new import of a decoded file, waiting to be read. */
export async function createImport(input: { userId: string; fileName: string; decoded: Exclude<Decoded, { kind: 'refused' }>; podId: string | null; forCampaign: boolean; notes?: string[] }): Promise<string> {
  await sweepImports().catch(() => 0);
  const d = input.decoded;
  const source = d.kind === 'table' ? JSON.stringify(d.rows) : d.kind === 'text' ? d.text : d.base64;
  const notes = [...(input.notes ?? []), ...(d.kind !== 'picture' && d.note ? [d.note] : [])];
  const made = await prisma.contactImport.create({ data: { createdById: input.userId, fileName: input.fileName.slice(0, 200), fileKind: d.kind, source, mediaType: d.kind === 'picture' ? d.mediaType : null, podId: input.podId, forCampaign: input.forCampaign, notes, progress: { step: 'Waiting to be read', done: 0, total: 1 } } });
  return made.id;
}

/** Read an import with Cadence AI, once: whoever takes the lease reads it. */
export async function runRead(id: string, deps: { fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const taken = await prisma.contactImport.updateMany({ where: { id, status: 'READING', OR: [{ leaseUntil: null }, { leaseUntil: { lt: now() } }], source: { not: null } }, data: { leaseUntil: new Date(now().getTime() + LEASE_MS) } });
  if (!taken.count) return;
  const imp = (await prisma.contactImport.findUnique({ where: { id } }))!;
  const fail = (error: string) => prisma.contactImport.update({ where: { id }, data: { status: 'FAILED', error: error.slice(0, 1000), source: null, leaseUntil: null, progress: Prisma.DbNull } });
  const conn = await aiConnection();
  if (!conn) { await fail(AI_NOT_SET_UP); return; }
  const progress = async (p: ImportProgress) => { await prisma.contactImport.update({ where: { id }, data: { progress: p, leaseUntil: new Date(now().getTime() + LEASE_MS) } }); };
  const readDeps: ReadDeps = { conn, fetchImpl: deps.fetchImpl, onProgress: progress };
  try {
    const read = imp.fileKind === 'table' ? await readTable(JSON.parse(imp.source!) as string[][], readDeps)
      : imp.fileKind === 'picture' ? await readPicture(imp.mediaType ?? 'image/png', imp.source!, readDeps)
      : await readText(imp.source!, readDeps);
    if (!read.ok) {
      const forPerson = read.kind === 'no_pictures' && !conn.pictureModel ? read.error : `Cadence AI could not read ${read.stage}: ${read.error} Biz Ops have a ticket to look into it. Try again later.`;
      await fail(forPerson);
      // Not set up for pictures is a choice, not a fault.
      if (!(read.kind === 'no_pictures' && !conn.pictureModel)) await aiTrouble({ error: read.error, kind: read.kind, fileName: imp.fileName });
      return;
    }
    await aiWorking();
    await progress({ step: 'Checking each person against Cadence and the CRM', done: 0, total: 1 });
    const rows = read.rows.length ? await judgeRows(read.rows, { forCampaign: imp.forCampaign }) : [];
    const notes = [...((imp.notes as string[] | null) ?? []), ...read.notes, ...(rows.length ? [] : ['Cadence AI found nobody in this file.'])];
    await prisma.contactImport.update({ where: { id }, data: { status: 'READY', rows: rows as unknown as Prisma.InputJsonValue, notes, source: null, leaseUntil: null, progress: Prisma.DbNull } });
  } catch (err) {
    console.warn('[contact-import] read failed', err);
    await fail('Cadence could not finish reading this file. Try again; if it happens again, tell an admin.');
  }
}

/** The import as its window sees it; only its maker sees it. A read whose lease ran out has died. */
export async function importView(id: string, userId: string, now = new Date()): Promise<ImportView | null> {
  let imp = await prisma.contactImport.findUnique({ where: { id } });
  if (!imp || imp.createdById !== userId) return null;
  if (imp.status === 'READING' && imp.leaseUntil && imp.leaseUntil < now) {
    await prisma.contactImport.updateMany({ where: { id, status: 'READING', leaseUntil: { lt: now } }, data: { status: 'FAILED', error: READ_STOPPED, source: null, leaseUntil: null } });
    imp = (await prisma.contactImport.findUnique({ where: { id } }))!;
  }
  return viewOf(imp);
}

export function viewOf(imp: ContactImport): ImportView {
  return {
    id: imp.id,
    status: imp.status as ImportView['status'],
    fileName: imp.fileName,
    progress: (imp.progress as ImportProgress | null) ?? null,
    rows: (imp.rows as unknown as ImportRow[] | null) ?? [],
    notes: (imp.notes as string[] | null) ?? [],
    error: imp.error,
    result: (imp.result as ImportResult | null) ?? null,
  };
}

/** Was a read never started (the upload's follow-up did not run)? Then it may be started now. */
export const neverStarted = (imp: Pick<ContactImport, 'status' | 'leaseUntil' | 'createdAt'>, now = new Date()) => imp.status === 'READING' && !imp.leaseUntil && now.getTime() - imp.createdAt.getTime() > 10_000;
