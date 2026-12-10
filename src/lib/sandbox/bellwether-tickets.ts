import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { apiError, type ApiError } from './bellwether-api';

/**
 * Tickets from Bellwether (9 Dec 2026). Bellwether's background jobs name every failure and say who has
 * to act; one that needs a person and stays open becomes a ticket here, in the Tickets list Biz Ops
 * work, never an error in a Settings page (owner, 8 Dec 2026: errors become tickets). Bellwether closes
 * it when the problem clears. One open ticket per Bellwether key: a second raise updates it.
 *
 *   POST /tickets        {key, title, what, who, where, cause, since}  -> {id, open: true, updated}
 *   POST /tickets/close  {key, note}                                   -> {closed: 0 | 1}
 *
 * Bellwether treats a 404 from /tickets as "this Cadence takes no tickets yet" and asks again a day
 * later, so an older Cadence loses nothing.
 */

export const BELLWETHER_ACTOR: AuditActor = { type: 'SYSTEM', label: 'Bellwether' };
export type BellwetherTicketDetails = { scope: 'bellwether'; key: string; title: string; what: string; who: string; where: string | null; cause: string | null; since: string | null; raises: number };
export type TicketRaise = { key: string; title: string; what: string; who: string; where: string | null; cause: string | null; since: string | null };

const KEY_RE = /^bellwether:[a-z0-9_:.-]{1,80}$/;
const WHO = ['nobody', 'an admin', 'dev ops', 'a developer'];

type Body = Record<string, unknown>;
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function invalid(path: string, problem: string): ApiError {
  return apiError(422, 'invalid_request', problem, { fields: [{ path, problem }] });
}

/** The raise as Cadence keeps it, or the field that is wrong. Nothing is taken as markup. */
export function validateRaise(body: unknown): TicketRaise | ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as Body;
  const key = text(b.key, 100);
  if (!key || !KEY_RE.test(key)) return invalid('key', 'key must look like bellwether:<name>, letters, digits and _ : . - only.');
  const title = text(b.title, 140);
  if (!title) return invalid('title', 'title is required.');
  const what = text(b.what, 1000);
  if (!what) return invalid('what', 'what is required: what is wrong and what to do.');
  const who = text(b.who, 40) ?? 'a developer';
  const where = text(b.where, 300);
  if (where && !/^(https:\/\/|\/)[^\s<>"]*$/.test(where)) return invalid('where', 'where must be a path or an https address.');
  const since = text(b.since, 40);
  return { key, title, what, who: WHO.includes(who) ? who : 'a developer', where, cause: text(b.cause, 40), since: since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : null };
}

export function validateClose(body: unknown): { key: string; note: string } | ApiError {
  const b = (body && typeof body === 'object' ? body : {}) as Body;
  const key = text(b.key, 100);
  if (!key || !KEY_RE.test(key)) return invalid('key', 'key must look like bellwether:<name>.');
  return { key, note: text(b.note, 1000) ?? 'Bellwether reports this has cleared.' };
}

const openWhere = (key: string) => ({ kind: 'BELLWETHER' as const, open: true, details: { path: ['key'], equals: key } });

/** One open ticket per key, raised or brought up to date under a lock on the key. */
export async function raiseBellwetherTicket(r: TicketRaise): Promise<{ id: string; open: true; updated: boolean }> {
  const made = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`ticket:${r.key}`}))`;
    const open = await tx.ticket.findFirst({ where: openWhere(r.key), select: { id: true, details: true } });
    const details = (raises: number): BellwetherTicketDetails => ({ scope: 'bellwether', ...r, raises });
    if (open) {
      const was = (open.details ?? {}) as Partial<BellwetherTicketDetails>;
      await tx.ticket.update({ where: { id: open.id }, data: { note: r.what, details: details((was.raises ?? 1) + 1) as Prisma.InputJsonValue } });
      return { id: open.id, created: false };
    }
    const t = await tx.ticket.create({ data: { kind: 'BELLWETHER', note: r.what, details: details(1) as Prisma.InputJsonValue } });
    return { id: t.id, created: true };
  });
  if (made.created) await logAudit({ entityType: 'ticket', entityId: made.id, action: 'raised', actor: BELLWETHER_ACTOR, details: { kind: 'BELLWETHER', key: r.key, cause: r.cause } });
  return { id: made.id, open: true, updated: !made.created };
}

/** Bellwether says it cleared: its open ticket closes with that note. Closing one already closed is not an error. */
export async function closeBellwetherTicket(key: string, note: string, now = new Date()): Promise<{ closed: number }> {
  const open = await prisma.ticket.findMany({ where: openWhere(key), select: { id: true } });
  let closed = 0;
  for (const t of open) {
    const done = await prisma.ticket.updateMany({ where: { id: t.id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, outcome: 'working', resolution: note } });
    if (done.count) {
      closed += done.count;
      await logAudit({ entityType: 'ticket', entityId: t.id, action: 'closed', actor: BELLWETHER_ACTOR, details: { kind: 'BELLWETHER', key, outcome: 'working' } });
    }
  }
  return { closed };
}
