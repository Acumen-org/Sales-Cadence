import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { pushNextAction } from '../next-actions';
import { getTwentyClient } from '../twenty';
import type { PersonNextActionInput } from '../twenty/types';
import { personKeys, suppressionHash } from '../sandbox/suppression';
import { retryDelayMs } from '../engine/sync-out';
import { personRef } from '../subject';
import { refuse, RefusedError, withSubjectLock } from './guard';
import { writeCrmDoNotContact } from './transitions';

/**
 * Undo of a bulk Do not contact sent by mistake (owner, 30 December 2026). The SEO Pod's automation sent
 * Bellwether a list marked "do not email"; Bellwether passed it on, and Cadence opted out 1,099 CRM people,
 * clients among them. Cadence otherwise lifts only a post-call-form opt-out (D4), and that stays so: this
 * takes back one sender's opt-outs, from one stretch of time, for the people an admin names, and nothing else.
 *
 * For each person it puts back what the opt-out changed: Cadence's flag, the rows it put on the suppression
 * list, what Bellwether reads about them, their cancelled next action, and in the CRM the Do not contact
 * (only where Cadence set it) and the Next Action it cleared. Anything older or set by anyone else stays.
 */

/** Who sent the opt-outs (the audit log's actor label) and when they arrived, both ends included. */
export type BulkScope = { sender: string; from: Date; to: Date };

export type BulkPerson = {
  id: string; name: string; email: string | null; company: string | null; pod: string | null; tier: string | null; contactType: string[];
  /** The CRM's Do not contact was set by this opt-out (false: it was there before, and stays). */
  crmFlagIsOurs: boolean;
  /** The Cadence next action it cancelled, reopened by the undo. */
  cancelled: { label: string; dueDate: string } | null;
  /** It cleared a Next Action that was only in the CRM: the old one is read from the CRM's timeline. */
  crmNextActionCleared: boolean;
};

export type UndoResult = { id: string; ok: true; nextAction: 'none' | 'reopened' | 'put_back' | 'not_found' | 'kept_newer'; crmFlag: 'cleared' | 'kept'; stillOnList: boolean } | { id: string; ok: false; error: string };

/** One call never takes on more than this: each person is several requests to the CRM. */
export const MAX_UNDO_PEOPLE = 25;

const inScope = (scope: BulkScope) => ({ gte: scope.from, lte: scope.to });

/** Everyone the sender's opt-outs still hold, as they stand now. */
export async function bulkOptOuts(scope: BulkScope, ids?: string[]): Promise<BulkPerson[]> {
  const audits = await prisma.auditLog.findMany({ where: { entityType: 'person', action: 'opted_out', actorLabel: scope.sender, createdAt: inScope(scope), ...(ids ? { entityId: { in: ids } } : {}) }, select: { entityId: true } });
  const wanted = [...new Set(audits.map((a) => a.entityId))];
  const people = await prisma.personCache.findMany({
    where: { id: { in: wanted }, deletedAt: null, optedOut: true, optOutSource: 'bellwether', optedOutAt: inScope(scope) },
    select: { id: true, firstName: true, lastName: true, email: true, companyName: true, podOwner: true, tier: true, contactType: true, optedOutAt: true },
    orderBy: [{ podOwner: 'asc' }, { sortName: 'asc' }, { id: 'asc' }],
  });
  const held = people.map((p) => p.id);
  const [writes, actions] = await Promise.all([
    prisma.twentyWrite.findMany({ where: { twentyId: { in: held }, operation: { in: ['setPersonDnd', 'setPersonNextAction'] }, dryRun: false, createdAt: { gte: scope.from } }, select: { twentyId: true, operation: true, payload: true, createdAt: true } }),
    prisma.nextAction.findMany({ where: { personId: { in: held }, state: 'CANCELLED', closedAt: inScope(scope) }, select: { personId: true, label: true, dueDate: true, closedAt: true } }),
  ]);
  return people.map((p) => {
    const own = writes.filter((w) => w.twentyId === p.id && w.createdAt >= p.optedOutAt!);
    // The opt-out stamps the next actions it cancels with its own time, to the millisecond.
    const na = actions.find((a) => a.personId === p.id && a.closedAt!.getTime() === p.optedOutAt!.getTime());
    return {
      id: p.id, name: `${p.firstName} ${p.lastName}`.trim() || p.email || 'Unnamed', email: p.email, company: p.companyName, pod: p.podOwner, tier: p.tier, contactType: p.contactType,
      crmFlagIsOurs: own.some((w) => w.operation === 'setPersonDnd' && (w.payload as { dnd?: boolean }).dnd === true),
      cancelled: na ? { label: na.label, dueDate: na.dueDate } : null,
      crmNextActionCleared: !na && own.some((w) => w.operation === 'setPersonNextAction' && (w.payload as { nextAction?: string | null }).nextAction === null),
    };
  });
}

/** The CRM's own Next Action before the opt-out cleared it, from the CRM's timeline; null when it does not say. */
export async function clearedCrmNextAction(personId: string, scope: BulkScope): Promise<PersonNextActionInput | null> {
  const client = await getTwentyClient();
  return client.nextActionBeforeCleared(personId, scope.from);
}

/** Undo it for these people. Each stands alone: one that cannot be undone says why and changes nothing. */
export async function undoBulkOptOuts(scope: BulkScope, ids: string[], actor: AuditActor, opts: { /** Go ahead for someone whose old CRM Next Action cannot be found. */ withoutNextAction?: boolean; now?: Date } = {}): Promise<UndoResult[]> {
  const wanted = [...new Set(ids)].slice(0, MAX_UNDO_PEOPLE);
  const found = new Map((await bulkOptOuts(scope, wanted)).map((p) => [p.id, p]));
  const out: UndoResult[] = [];
  for (const id of wanted) {
    const person = found.get(id);
    if (!person) { out.push({ id, ok: false, error: 'Not held by one of these opt-outs (or undone already).' }); continue; }
    try { out.push(await undoOne(person, scope, actor, opts.now ?? new Date(), Boolean(opts.withoutNextAction))); } catch (err) { out.push({ id, ok: false, error: err instanceof Error ? err.message : String(err) }); }
  }
  return out;
}

async function undoOne(person: BulkPerson, scope: BulkScope, actor: AuditActor, now: Date, withoutNextAction: boolean): Promise<UndoResult> {
  // Read before anything changes: once undone, the person is out of reach of a second try.
  const before = person.crmNextActionCleared ? await clearedCrmNextAction(person.id, scope).catch((err) => { if (withoutNextAction) return null; throw err; }) : null;
  if (person.crmNextActionCleared && !before && !withoutNextAction) return { id: person.id, ok: false, error: 'Their old Next Action is not in the CRM\'s timeline.' };

  const r = await withSubjectLock(personRef(person.id), null, 'lift_opt_out', async (tx) => {
    const p = (await tx.personCache.findUnique({ where: { id: person.id } }))!;
    const at = p.optedOutAt;
    if (!p.optedOut || p.optOutSource !== 'bellwether' || !at || at < scope.from || at > scope.to) throw new RefusedError(refuse('not_liftable', 'Not held by one of these opt-outs (or undone already).'));
    // Someone else said so too, on a call or in Bellwether: that request stands.
    if (await tx.callForm.count({ where: { outcome: 'do_not_contact', call: { personId: p.id } } })) throw new RefusedError(refuse('not_liftable', 'They asked on a call not to be contacted.'));
    if (await tx.auditLog.count({ where: { entityId: p.id, action: 'bellwether_do_not_contact', NOT: { actorLabel: scope.sender } } })) throw new RefusedError(refuse('not_liftable', 'Someone else marked them Do not contact in Bellwether too.'));

    await takeOffList(tx, p, scope);
    const [{ now: stamp }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    const open = await tx.nextAction.findFirst({ where: { personId: p.id, state: 'OPEN' }, select: { id: true } });
    const cancelled = await tx.nextAction.findFirst({ where: { personId: p.id, state: 'CANCELLED', closedAt: at }, select: { id: true, label: true, dueDate: true } });
    const reopen = cancelled && !open ? cancelled : null;
    if (reopen) await tx.nextAction.update({ where: { id: reopen.id }, data: { state: 'OPEN', closedAt: null, crmPending: true, crmError: null, crmAttempts: 0, crmRetryAt: null } });
    await tx.personCache.update({ where: { id: p.id }, data: { optedOut: false, optedOutAt: null, optOutSource: null, optOutLiftedAt: now, ...(reopen ? { nextAction: reopen.label, nextActionDueDate: reopen.dueDate } : {}) } });
    await tx.sandboxContact.updateMany({ where: { twentyPersonId: p.id, optOutSource: 'bellwether', optedOutAt: at }, data: { optedOutAt: null, optOutReason: null, optOutSource: null, optOutLiftedAt: now, statusChangedAt: stamp } });
    // Bellwether reads already_in_crm again, with the time of the lift (contract 1.1).
    await tx.bellwetherRefusal.updateMany({ where: { crmPersonId: p.id, status: 'opted_out', statusChangedAt: { gte: scope.from, lte: new Date(scope.to.getTime() + 60_000) } }, data: { status: 'already_in_crm', statusChangedAt: stamp } });
    await logAudit({ entityType: 'person', entityId: p.id, action: 'opt_out_lifted', actor, details: { bulk: true, sender: scope.sender, optedOutAt: at.toISOString() } }, tx);
    const hashes = personKeys(p).map((k) => suppressionHash(k.kind, k.value));
    const stillOnList = (await tx.suppression.count({ where: { valueHash: { in: hashes }, OR: [{ subjectId: null }, { subjectId: p.id }] } })) > 0;
    return { reopened: reopen?.id ?? null, hadOpen: Boolean(open), hadCancelled: Boolean(cancelled), stillOnList };
  }, { audit: actor, now });
  if (!r.ok) return { id: person.id, ok: false, error: r.reason };

  // The CRM last, outside the lock; a write it refuses waits in the outbox like any other.
  if (person.crmFlagIsOurs) await writeCrmDoNotContact(person.id, { dnd: false });
  let nextAction: Extract<UndoResult, { ok: true }>['nextAction'] = 'none';
  if (r.value.reopened) { await pushNextAction(r.value.reopened); nextAction = 'reopened'; }
  else if (r.value.hadCancelled || (person.crmNextActionCleared && r.value.hadOpen)) nextAction = 'kept_newer';
  else if (person.crmNextActionCleared) nextAction = before ? await putBackNextAction(person.id, before) : 'not_found';
  return { id: person.id, ok: true, nextAction, crmFlag: person.crmFlagIsOurs ? 'cleared' : 'kept', stillOnList: r.value.stillOnList };
}

/** Write the CRM's old Next Action again, unless someone has given the person a new one since. */
async function putBackNextAction(personId: string, before: PersonNextActionInput): Promise<'put_back' | 'kept_newer'> {
  const client = await getTwentyClient();
  try {
    const live = await client.getPerson(personId);
    if (live?.nextAction || live?.nextActionDueDate) return 'kept_newer';
    await client.setPersonNextAction(personId, before);
    if (client.kind !== 'dry-run') await prisma.twentyWrite.create({ data: { operation: 'setPersonNextAction', objectType: 'person', twentyId: personId, payload: { id: personId, ...before }, dryRun: false } });
    await prisma.personCache.updateMany({ where: { id: personId }, data: before });
  } catch (err) {
    await prisma.twentyWrite.create({ data: { operation: 'setPersonNextAction', objectType: 'person', twentyId: personId, payload: { id: personId, ...before }, dryRun: false, status: 'FAILED', error: (err instanceof Error ? err.message : String(err)).slice(0, 1000), attempts: 1, nextAttemptAt: new Date(Date.now() + retryDelayMs(1)) } });
  }
  return 'put_back';
}

/**
 * Take off the suppression list what this opt-out put there. Most rows carry no person: Bellwether's keys
 * go on first (email, individual CRD, Bellwether id), and the person's own are then skipped as already there.
 * So the rows are found by the request that wrote them, which the audit log closes with `suppress_received`.
 * When the same request holds someone else who stays opted out, only the rows that are this person's alone go.
 */
async function takeOffList(tx: Prisma.TransactionClient, p: Parameters<typeof personKeys>[0], scope: BulkScope): Promise<void> {
  const mark = await tx.auditLog.findFirst({ where: { entityType: 'person', entityId: p.id, action: 'opted_out', actorLabel: scope.sender, createdAt: inScope(scope) }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  if (!mark) throw new RefusedError(refuse('not_liftable', 'The request that opted them out is not in the log.'));
  const received = { entityType: 'bellwether', action: 'suppress_received' } as const;
  const [prev, end] = await Promise.all([
    tx.auditLog.findFirst({ where: { ...received, createdAt: { lt: mark.createdAt } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    tx.auditLog.findFirst({ where: { ...received, createdAt: { gte: mark.createdAt } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  // Without the request's own ends, only the scope's: never a row from before it.
  const start = prev && prev.createdAt > scope.from ? prev.createdAt : scope.from;
  const written = { source: 'bellwether', createdAt: { gte: start, lte: end?.createdAt ?? scope.to } } satisfies Prisma.SuppressionWhereInput;
  const inRequest = await tx.auditLog.findMany({ where: { entityType: 'person', action: 'bellwether_do_not_contact', createdAt: { gte: start, lte: end?.createdAt ?? scope.to }, NOT: { entityId: p.id } }, select: { entityId: true }, distinct: ['entityId'] });
  const others = inRequest.length ? await tx.personCache.findMany({ where: { id: { in: inRequest.map((o) => o.entityId) }, optedOut: true } }) : [];
  if (!others.length) {
    await tx.suppression.deleteMany({ where: { ...written, OR: [{ subjectId: null }, { subjectId: p.id }] } });
    return;
  }
  const theirs = new Set(others.flatMap((o) => personKeys(o).map((k) => suppressionHash(k.kind, k.value))));
  const mine = personKeys(p).map((k) => suppressionHash(k.kind, k.value)).filter((h) => !theirs.has(h));
  await tx.suppression.deleteMany({ where: { ...written, OR: [{ subjectId: p.id }, { subjectId: null, valueHash: { in: mine } }] } });
}
