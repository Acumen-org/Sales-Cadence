import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';

/**
 * When Cadence AI fails, Biz Ops get one ticket, never an error in Settings (owner, 4 Dec 2026: errors
 * become tickets). One open at a time, kept up to date; it closes itself the next time a file is read,
 * or when an admin changes the model in Settings (a new one opens if it fails again). A model not set
 * up at all is no ticket: the window says so to whoever imports.
 */

export const AI_ACTOR: AuditActor = { type: 'SYSTEM', label: 'Cadence AI' };
export type AiTicketDetails = { scope: 'ai'; error: string; fix: string; since: string; lastFile: string | null; failures: number };

/** What to do about a failure, for Biz Ops and the admin they ask. */
export function aiFix(kind: string): string {
  switch (kind) {
    case 'unreachable': return 'Check the model server is running and that Cadence can reach its address (Settings > Cadence AI, Test the connection).';
    case 'slow': return 'The model server is too slow for this file. Check it has a GPU free, or set a smaller or faster model in Settings > Cadence AI.';
    case 'refused_key': return 'The model server refused Cadence\'s key. Enter a working key in Settings > Cadence AI.';
    case 'not_found': return 'The model name or the address is wrong. Check both in Settings > Cadence AI against the model server\'s list.';
    case 'busy': return 'The model server is turning requests away. Raise its limits or try again later.';
    case 'no_pictures': return 'The picture model cannot read pictures. Set a vision model (one that reads images) as the picture model in Settings > Cadence AI.';
    default: return 'The model did not answer in the shape Cadence needs. A larger or instruction-tuned model usually fixes this; set it in Settings > Cadence AI.';
  }
}

export async function aiTrouble(input: { error: string; kind: string; fileName: string | null }, now = new Date()): Promise<void> {
  const fix = aiFix(input.kind);
  const made = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('ticket:ai-import'))`;
    const open = await tx.ticket.findFirst({ where: { kind: 'AI_IMPORT', open: true }, select: { id: true, details: true } });
    if (open) {
      const was = (open.details ?? {}) as Partial<AiTicketDetails>;
      const details: AiTicketDetails = { scope: 'ai', error: input.error, fix, since: was.since ?? now.toISOString(), lastFile: input.fileName, failures: (was.failures ?? 1) + 1 };
      await tx.ticket.update({ where: { id: open.id }, data: { note: input.error.slice(0, 1000), details: details as Prisma.InputJsonValue } });
      return null;
    }
    const details: AiTicketDetails = { scope: 'ai', error: input.error, fix, since: now.toISOString(), lastFile: input.fileName, failures: 1 };
    return tx.ticket.create({ data: { kind: 'AI_IMPORT', note: input.error.slice(0, 1000), details: details as Prisma.InputJsonValue } });
  });
  if (made) await logAudit({ entityType: 'ticket', entityId: made.id, action: 'raised', actor: AI_ACTOR, details: { kind: 'AI_IMPORT' } });
}

/** Working again, or set up afresh: the open ticket closes, saying why. */
export async function aiWorking(resolution = 'Working again: Cadence AI read a file.', now = new Date()): Promise<void> {
  const open = await prisma.ticket.findMany({ where: { kind: 'AI_IMPORT', open: true }, select: { id: true } });
  for (const t of open) {
    const done = await prisma.ticket.updateMany({ where: { id: t.id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, outcome: 'working', resolution } });
    if (done.count) await logAudit({ entityType: 'ticket', entityId: t.id, action: 'closed', actor: AI_ACTOR, details: { kind: 'AI_IMPORT', outcome: 'working' } });
  }
}
