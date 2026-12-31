import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { retryDelayMs } from '../engine/sync-out';
import { getTwentyClient } from '../twenty';
import type { PersonNextActionInput } from '../twenty/types';

/**
 * What a Do not contact took away, given back when it is undone (owner, 31 December 2026): the next
 * step it cancelled, the Next Action it cleared in the CRM, and the CRM's own Do not contact, only
 * where Cadence was the one to set it. Read by both ways out: an admin's undo (undo-opt-out.ts) and
 * Biz Ops lifting a form opt-out from its ticket (liftOptOut).
 */

type Tx = Prisma.TransactionClient | typeof prisma;
type Whose = { personId: string } | { sandboxContactId: string };
export type StepBack = { id: string; label: string; dueDate: string };

/**
 * Open again the next step the opt-out cancelled. Nobody can set one while blocked, so whatever was
 * cancelled from that moment on was cancelled by it. Someone's newer step stays instead.
 */
export async function reopenNextStep(tx: Prisma.TransactionClient, whose: Whose, since: Date | null): Promise<{ step: StepBack | null; kept: boolean; had: boolean }> {
  const where: Prisma.NextActionWhereInput = 'personId' in whose ? whose : { ...whose, personId: null };
  const had = since ? await tx.nextAction.findFirst({ where: { ...where, state: 'CANCELLED', closedAt: { gte: since } }, orderBy: { closedAt: 'desc' }, select: { id: true, label: true, dueDate: true } }) : null;
  const kept = (await tx.nextAction.count({ where: { ...where, state: 'OPEN' } })) > 0;
  if (!had || kept) return { step: null, kept, had: Boolean(had) };
  await tx.nextAction.update({ where: { id: had.id }, data: { state: 'OPEN', closedAt: null, crmPending: 'personId' in whose, crmError: null, crmAttempts: 0, crmRetryAt: null } });
  return { step: had, kept: false, had: true };
}

/**
 * The Next Action that was only in the CRM, as the opt-out kept it in the log. `cleared` without a
 * `saved` one is an opt-out from before 31 December 2026: the CRM's timeline may still say.
 */
export async function clearedInCrm(tx: Tx, personId: string, since: Date | null): Promise<{ cleared: boolean; saved: PersonNextActionInput | null }> {
  if (!since) return { cleared: false, saved: null };
  const rows = await tx.auditLog.findMany({ where: { entityType: 'person', entityId: personId, action: 'opted_out', createdAt: { gte: new Date(since.getTime() - 60_000) } }, orderBy: { createdAt: 'desc' }, select: { details: true } });
  for (const r of rows) {
    const s = (r.details as { nextStep?: Partial<PersonNextActionInput> } | null)?.nextStep;
    if (s && (s.nextAction || s.nextActionDueDate)) return { cleared: true, saved: { nextAction: s.nextAction ?? null, nextActionDueDate: s.nextActionDueDate ?? null } };
  }
  const writes = await tx.twentyWrite.findMany({ where: { twentyId: personId, operation: 'setPersonNextAction', dryRun: false, createdAt: { gte: since } }, select: { payload: true } });
  return { cleared: writes.some((w) => { const p = w.payload as Partial<PersonNextActionInput>; return !p.nextAction && !p.nextActionDueDate; }), saved: null };
}

/** Whether the CRM's Do not contact is Cadence's own, set by this opt-out: one the team set there stays. */
export async function crmFlagIsOurs(tx: Tx, personId: string, since: Date | null): Promise<boolean> {
  const last = await tx.twentyWrite.findFirst({ where: { operation: 'setPersonDnd', twentyId: personId, ...(since ? { createdAt: { gte: since } } : {}) }, orderBy: { createdAt: 'desc' }, select: { payload: true } });
  if (last) return (last.payload as { dnd?: boolean }).dnd === true;
  // Not written yet, seconds after the opt-out: the log says whether it is on its way.
  const said = since ? await tx.auditLog.findFirst({ where: { entityType: 'person', entityId: personId, action: 'opted_out', createdAt: { gte: new Date(since.getTime() - 60_000) } }, orderBy: { createdAt: 'desc' }, select: { details: true } }) : null;
  return (said?.details as { setsCrmFlag?: boolean } | null)?.setsCrmFlag === true;
}

/** Write the CRM's old Next Action again, unless someone gave the person a new one since; a refused write waits in the outbox. */
export async function putBackInCrm(personId: string, before: PersonNextActionInput): Promise<void> {
  const row = { operation: 'setPersonNextAction', objectType: 'person', twentyId: personId, payload: { id: personId, ...before }, dryRun: false };
  try {
    const client = await getTwentyClient();
    const live = await client.getPerson(personId);
    if (live?.nextAction || live?.nextActionDueDate) {
      await prisma.personCache.updateMany({ where: { id: personId }, data: { nextAction: live.nextAction ?? null, nextActionDueDate: live.nextActionDueDate ?? null } });
      return;
    }
    await client.setPersonNextAction(personId, before);
    if (client.kind !== 'dry-run') await prisma.twentyWrite.create({ data: row });
  } catch (err) {
    await prisma.twentyWrite.create({ data: { ...row, status: 'FAILED', error: (err instanceof Error ? err.message : String(err)).slice(0, 1000), attempts: 1, nextAttemptAt: new Date(Date.now() + retryDelayMs(1)) } });
  }
}
