import { prisma } from '../db';
import { env } from '../env';
import { formsHeldBy } from '../calls/form-holder';
import { pendingFormBlock } from '../calls/gate';
import { lineFirms, partyName } from '../calls/party';
import { workspaceTimezone } from '../workspace';

/**
 * GET /api/v1/call-gate?email=… or ?identity=tw_… (scope "call-gate"): may this rep make a call now?
 * For the h00ks dialpad, to ask before it dials (owner, 8 Dec 2026). Cadence's own Call button already
 * waits for a call's form before the next call (PLAN 4.6), but a rep can dial from the dialpad, which
 * never asked Cadence: Alyssa made 37 calls that way with their forms waiting. The dialpad asks this
 * before each call and, when `mayCall` is false, shows `message` and does not dial.
 *
 * Someone Cadence does not know (not a rep, an unknown dialpad name) may call: `known` is false. The
 * answer is the same rule as Cadence's Call button: one form waiting is one too many.
 */

export type CallGateAnswer =
  | { known: false; mayCall: true }
  | { known: true; userId: string; name: string; mayCall: boolean; formsWaiting: number; oldest: { callId: string; at: string; with: string } | null; message: string | null; fillUrl: string };

export async function callGate(q: { email?: string | null; identity?: string | null }): Promise<CallGateAnswer> {
  const email = q.email?.trim().toLowerCase() || null;
  const identity = q.identity?.trim().toLowerCase().replace(/^client:/, '') || null;
  const user = email
    ? await prisma.user.findFirst({ where: { active: true, email: { equals: email, mode: 'insensitive' } }, select: { id: true, name: true, timezone: true } })
    : identity ? await prisma.user.findFirst({ where: { active: true, aliases: { has: identity } }, select: { id: true, name: true, timezone: true } }) : null;
  if (!user) return { known: false, mayCall: true };
  const [count, oldest] = await Promise.all([
    prisma.callLog.count({ where: formsHeldBy(user.id) }),
    prisma.callLog.findFirst({ where: formsHeldBy(user.id), orderBy: { formDueAt: 'asc' }, include: { person: { select: { firstName: true, lastName: true } }, sandboxContact: { select: { firstName: true, lastName: true } } } }),
  ]);
  const message = count ? await pendingFormBlock(user.id, user.timezone || workspaceTimezone()) : null;
  return {
    known: true, userId: user.id, name: user.name, mayCall: count === 0, formsWaiting: count,
    oldest: oldest ? { callId: oldest.id, at: (oldest.startedAt ?? oldest.createdAt).toISOString(), with: partyName(oldest, await lineFirms([oldest])) } : null,
    message: count ? `${count === 1 ? '1 call needs its form' : `${count} calls need their form`} in Cadence before you can call again. ${message ?? ''}`.trim() : null,
    fillUrl: `${env().APP_URL.replace(/\/+$/, '')}/home`,
  };
}
