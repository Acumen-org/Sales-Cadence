import type { CallLog, Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import type { Actor } from '../auth/rbac';
import { formHolderOf, formsHeldBy } from './form-holder';
import { mayManageForm } from './form-tools';
import { otherNumber } from './party';

/**
 * "Not a sales call" (owner, 8 Dec 2026). A rep rang a restaurant to book a client lunch, and the call's
 * form, which asks who the prospect was and what they said, stood between her and every call after it
 * for two weeks. Discard (B024) was no way out: it is for a call made by mistake, within a day.
 *
 * Any age. The rep whose form it is marks it while the form waits; a Sales Leader or Pod Manager of the
 * call's pod, or an admin, also marks one closed without a form, so it leaves the counts too. A call
 * whose form was filled in stays: it was a sales call. Marked, the call counts nowhere (discardedAt is
 * set, which every count and queue already leaves out), its touch goes, any step it would have closed
 * stays open, and what it was is kept for leaders. An unmatched call can take the rep's other waiting
 * calls to the same number with it, so six calls to the restaurant are one click, not six.
 */

export const NOT_SALES = 'Not a sales call';

type Marker = Actor & { id: string };
type Callish = Pick<CallLog, 'userId' | 'formUserId' | 'formDoneAt' | 'discardedAt' | 'podId'>;

/** Why this user cannot mark this call, or null when they can. `hasForm`: a form was filled in. */
export function notSalesRefusal(call: Callish, hasForm: boolean, user: Marker): string | null {
  if (call.discardedAt) return 'This call is out of the counts already.';
  if (hasForm) return 'Its form is in, so it was a sales call and stays.';
  const holder = formHolderOf(call) === user.id;
  if (holder && !call.formDoneAt) return null;
  if (mayManageForm(user, call)) return null;
  return holder ? 'Its form was closed without one: a leader of the call\'s pod can mark it now.' : 'Only the rep whose form it is, a leader of the call\'s pod or an admin can mark this call.';
}

/** The rep's other waiting forms for calls to the same number that nobody was matched to. */
function sameNumberWhere(call: Pick<CallLog, 'id' | 'direction' | 'toNumber' | 'fromNumber' | 'userId' | 'formUserId'>): Prisma.CallLogWhereInput | null {
  const number = otherNumber(call);
  const holder = formHolderOf(call);
  if (!number || !holder) return null;
  return { ...formsHeldBy(holder), id: { not: call.id }, personId: null, sandboxContactId: null, form: { is: null }, ...(call.direction === 'INBOUND' ? { direction: 'INBOUND', fromNumber: number } : { direction: 'OUTBOUND', toNumber: number }) };
}

/** How many more waiting calls to this number the mark can take with it (unmatched calls only). */
export async function sameNumberCount(call: CallLog): Promise<number> {
  if (call.personId || call.sandboxContactId) return 0;
  const where = sameNumberWhere(call);
  return where ? prisma.callLog.count({ where }) : 0;
}

export async function markNotSalesCall(callId: string, what: string, user: Marker, actor: AuditActor, opts: { sameNumber?: boolean; now?: Date } = {}): Promise<{ ok: true; message: string; marked: number } | { ok: false; error: string }> {
  const note = what.trim().replace(/\s+/g, ' ').slice(0, 300);
  if (!note) return { ok: false, error: 'Say what the call was, like "Booking lunch at a restaurant".' };
  const now = opts.now ?? new Date();
  const call = await prisma.callLog.findUnique({ where: { id: callId }, include: { form: { select: { id: true } } } });
  if (!call) return { ok: false, error: 'Call not found.' };
  const refusal = notSalesRefusal(call, Boolean(call.form), user);
  if (refusal) return { ok: false, error: refusal };

  const ids = [call.id];
  const others = opts.sameNumber && !call.personId && !call.sandboxContactId ? sameNumberWhere(call) : null;
  if (others) ids.push(...(await prisma.callLog.findMany({ where: others, select: { id: true }, take: 200 })).map((c) => c.id));

  let marked = 0;
  for (const id of ids) {
    const before = id === call.id ? call : await prisma.callLog.findUnique({ where: { id }, select: { touchId: true } });
    // Only while nobody filled its form or marked it meanwhile.
    const done = await prisma.callLog.updateMany({ where: { id, discardedAt: null, form: { is: null } }, data: { discardedAt: now, discardReason: `${NOT_SALES}: ${note}`, notSalesCall: true, touchId: null } });
    if (!done.count) continue;
    marked++;
    // Out of every count: its touch goes; the step it would have closed stays open.
    if (before?.touchId) await prisma.touch.deleteMany({ where: { id: before.touchId } });
    await logAudit({ entityType: 'call', entityId: id, action: 'call_not_sales', actor, details: { note, ...(id === call.id ? {} : { withCall: call.id }) } });
  }
  if (!marked) return { ok: false, error: 'Its form was saved just now, so it stays.' };
  const more = marked - 1;
  const holder = formHolderOf(call) === user.id;
  return { ok: true, marked, message: `Marked ${NOT_SALES.toLowerCase()}${more ? `, with ${more} more call${more === 1 ? '' : 's'} to the same number` : ''}. ${more ? 'They count' : 'It counts'} nowhere${holder ? ', and you can call again' : ''}.` };
}
