import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { notify } from '../notifications';
import type { FieldKey } from './parse';
import { REASONS, joinReasons, type Problem } from './reasons';

/*
 * Tickets for Meetings from Baserow (owner, 8 Dec 2026: "I don't like the idea of errors showing up in
 * settings, they should be converted into tickets automatically for biz ops/admin to deal with and the
 * tickets follow the structure and are well described").
 *
 *   BASEROW_ROW         a row held for something to put right: each thing, and where to put it right,
 *                       with the row's cells as read. One open per row, kept up to date at each pass.
 *                       Cadence closes it when the row is added, found already in Cadence, put right
 *                       (it only waits now), or set aside; Biz Ops close it by leaving the row out.
 *   BASEROW_CONNECTION  the passes have failed for CONNECTION_GRACE_MS (Baserow refused the token, could
 *                       not be reached, a field went missing, a row could not be worked through). One
 *                       open at a time; it closes itself at the first pass that works.
 *
 * Switched off in Settings, Cadence reads nothing, so every open one closes and says so. Admins and Biz
 * Ops are told in the bell when one opens. Nothing here asks Baserow.
 */

export const BASEROW_ACTOR: AuditActor = { type: 'SYSTEM', label: 'Baserow' };
/** A failure shorter than this (Baserow restarting, a network blip) raises no ticket. */
export const CONNECTION_GRACE_MS = 30 * 60_000;
/** A cell longer than this is cut on the ticket: it is for reading, not for copying the recording back. */
const CELL_MAX = 2000;

export type RowTicketDetails = { scope: 'row'; tableId: number; rowId: number; title: string | null; problems: Problem[]; cells: Partial<Record<FieldKey, string>>; heldSince: string };
export type ConnectionTicketDetails = { scope: 'connection'; error: string; fix: string; since: string };
export type BaserowTicketDetails = RowTicketDetails | ConnectionTicketDetails;

/** Admins and Biz Ops: who work the tickets. */
async function ticketPeople(): Promise<string[]> {
  return (await prisma.user.findMany({ where: { active: true, role: { in: ['ADMIN', 'BIZ_OPS'] } }, select: { id: true } })).map((u) => u.id);
}

const cut = (cells: Partial<Record<FieldKey, string>>) => Object.fromEntries(Object.entries(cells).map(([k, v]) => [k, (v ?? '').length > CELL_MAX ? `${v!.slice(0, CELL_MAX)}...` : v ?? ''])) as Partial<Record<FieldKey, string>>;
const sameCells = (a: Partial<Record<FieldKey, string>> | undefined, b: Partial<Record<FieldKey, string>>) => JSON.stringify(a ?? {}) === JSON.stringify(b);

class AlreadyLinked extends Error {}

/**
 * A row held for something to put right: its open ticket brought up to date (only when what is wrong,
 * or what the row says, changed), or a new one opened, linked and rung.
 */
export async function rowTicket(input: { tableId: number; rowId: number; title: string | null; problems: Problem[]; cells: Partial<Record<FieldKey, string>>; current: { id: string; open: boolean; note: string | null; details: Prisma.JsonValue } | null }, now: Date): Promise<void> {
  const { tableId, rowId, title, problems } = input;
  const note = joinReasons(problems);
  const cells = cut(input.cells);
  if (input.current?.open) {
    const was = (input.current.details ?? {}) as Partial<RowTicketDetails>;
    if (input.current.note === note && was.title === title && sameCells(was.cells, cells)) return;
    const details: RowTicketDetails = { scope: 'row', tableId, rowId, title, problems, cells, heldSince: was.heldSince ?? now.toISOString() };
    await prisma.ticket.updateMany({ where: { id: input.current.id, open: true }, data: { note, details: details as Prisma.InputJsonValue } });
    if (input.current.note !== note) await logAudit({ entityType: 'ticket', entityId: input.current.id, action: 'updated', actor: BASEROW_ACTOR, details: { kind: 'BASEROW_ROW', baserowRowId: rowId, reason: note } });
    return;
  }
  const details: RowTicketDetails = { scope: 'row', tableId, rowId, title, problems, cells, heldSince: now.toISOString() };
  const people = await ticketPeople();
  const ticket = await prisma.$transaction(async (tx) => {
    const made = await tx.ticket.create({ data: { kind: 'BASEROW_ROW', note, details: details as Prisma.InputJsonValue } });
    // Linked only to a row still held with no open ticket: two passes at once open one.
    const linked = await tx.baserowMeetingRow.updateMany({ where: { tableId, rowId, status: 'WAITING', problem: true, OR: [{ ticketId: null }, { ticket: { is: { open: false } } }] }, data: { ticketId: made.id, notifiedAt: now } });
    if (!linked.count) throw new AlreadyLinked();
    await notify(people, { kind: 'baserow_row_held', payload: { rowId, tableId, title, reason: note, ticketId: made.id } }, tx);
    return made;
  }).catch((err) => { if (err instanceof AlreadyLinked) return null; throw err; });
  if (ticket) await logAudit({ entityType: 'ticket', entityId: ticket.id, action: 'raised', actor: BASEROW_ACTOR, details: { kind: 'BASEROW_ROW', baserowRowId: rowId, baserowTableId: tableId } });
}

/** What became of a row whose ticket Cadence closes, in the words the ticket keeps. */
function settledWords(r: { status: string; reason: string | null; meeting: { title: string } | null } | null): { outcome: string; resolution: string } {
  if (!r) return { outcome: 'left_out', resolution: 'The row is no longer in Cadence.' };
  if (r.status === 'IMPORTED') return { outcome: 'added', resolution: `Added as a meeting${r.meeting?.title ? `: ${r.meeting.title}` : ''}.` };
  if (r.status === 'DUPLICATE') return { outcome: 'already_in_cadence', resolution: `${r.reason ?? 'Cadence already had this meeting'}. The row is linked to it, and no second meeting was made.` };
  if (r.status === 'SKIPPED') return { outcome: 'left_out', resolution: `The row is left out: ${r.reason ?? 'skipped'}.` };
  return { outcome: 'put_right', resolution: `Nothing is left to put right. The row now waits: ${r.reason ?? 'for its post-meeting form'}.` };
}

/**
 * Close every open row ticket whose row is no longer held, however it left: added, already in Cadence,
 * set aside by "Start from now", 30 days up, or put right and only waiting now.
 */
export async function closeSettledRowTickets(now: Date): Promise<number> {
  const open = await prisma.ticket.findMany({
    where: { kind: 'BASEROW_ROW', open: true, OR: [{ baserowRow: { is: null } }, { baserowRow: { is: { OR: [{ status: { not: 'WAITING' } }, { problem: false }] } } }] },
    select: { id: true, baserowRow: { select: { rowId: true, status: true, reason: true, meetingId: true, meeting: { select: { title: true } } } } },
  });
  let closed = 0;
  for (const t of open) {
    const { outcome, resolution } = settledWords(t.baserowRow);
    const done = await prisma.ticket.updateMany({ where: { id: t.id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, resolution: resolution.slice(0, 1000), outcome, meetingId: t.baserowRow?.meetingId ?? null } });
    if (!done.count) continue;
    closed++;
    await logAudit({ entityType: 'ticket', entityId: t.id, action: 'closed', actor: BASEROW_ACTOR, details: { kind: 'BASEROW_ROW', outcome, ...(t.baserowRow ? { baserowRowId: t.baserowRow.rowId } : {}) } });
  }
  return closed;
}

/** Switched off: Cadence reads nothing, so no Baserow ticket can be put right by it. All close, saying so. */
export async function closeTicketsWhenOff(now: Date): Promise<number> {
  const open = await prisma.ticket.findMany({ where: { kind: { in: ['BASEROW_ROW', 'BASEROW_CONNECTION'] }, open: true }, select: { id: true, kind: true } });
  let closed = 0;
  for (const t of open) {
    const done = await prisma.ticket.updateMany({ where: { id: t.id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, outcome: 'switched_off', resolution: 'Meetings from Baserow was switched off in Settings, so Cadence no longer reads the table. If it is switched on again and this is still wrong, a new ticket opens.' } });
    if (!done.count) continue;
    closed++;
    await logAudit({ entityType: 'ticket', entityId: t.id, action: 'closed', actor: BASEROW_ACTOR, details: { kind: t.kind, outcome: 'switched_off' } });
  }
  return closed;
}

/** Where a pass's failure is put right, and by whom: Biz Ops cannot open Settings, so an admin's part says "an admin". */
export function connectionFix(error: string): string {
  if (/refused the token/i.test(error)) return 'An admin makes a new database token in Baserow (under Database tokens, with read access to the meetings table), pastes it in Settings > Meetings and email > Meetings from Baserow, and presses Save and check.';
  if (/has no table/i.test(error)) return 'An admin checks the table id in Settings > Meetings and email > Meetings from Baserow: it is the number after /table/ in the table\'s address in Baserow.';
  if (/no field named/i.test(error)) return 'A field Cadence reads was renamed or removed in Baserow. Give it back its name in Baserow (whoever runs the booking workflow knows it), then an admin presses Save and check in Settings > Meetings and email.';
  if (/address, table or token is missing/i.test(error)) return 'An admin saves the Baserow address, table id and token in Settings > Meetings and email > Meetings from Baserow.';
  if (/no starting point/i.test(error)) return 'An admin presses Start from now in Settings > Meetings and email > Meetings from Baserow.';
  if (/could not be worked through/i.test(error)) return 'Cadence ran into a problem of its own on this row, not one in Baserow. Tell whoever looks after Cadence. The row is tried again every 5 minutes and nothing is lost.';
  if (/did not answer|could not be reached|answered \d+|cannot read|slow down/i.test(error)) return 'Check that Baserow opens in a browser, and tell whoever runs it if it does not. Nothing is lost: Cadence reads the rows it missed once Baserow answers again.';
  return 'Tell whoever looks after Cadence. Nothing is lost: Cadence tries again every 5 minutes.';
}

/**
 * After each pass: a failure that has lasted CONNECTION_GRACE_MS opens one ticket (or brings the open
 * one up to date); the first pass that works closes it.
 */
export async function connectionTicket(state: { error: string | null; since: string | null }, now: Date): Promise<void> {
  const open = await prisma.ticket.findFirst({ where: { kind: 'BASEROW_CONNECTION', open: true }, select: { id: true, note: true } });
  if (!state.error) {
    if (!open) return;
    const done = await prisma.ticket.updateMany({ where: { id: open.id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, outcome: 'working', resolution: 'Working again: Cadence read the Baserow table, and reads the rows it missed.' } });
    if (done.count) await logAudit({ entityType: 'ticket', entityId: open.id, action: 'closed', actor: BASEROW_ACTOR, details: { kind: 'BASEROW_CONNECTION', outcome: 'working' } });
    return;
  }
  if (!state.since || now.getTime() - new Date(state.since).getTime() < CONNECTION_GRACE_MS) return;
  const details: ConnectionTicketDetails = { scope: 'connection', error: state.error, fix: connectionFix(state.error), since: state.since };
  if (open) {
    if (open.note !== state.error) await prisma.ticket.updateMany({ where: { id: open.id, open: true }, data: { note: state.error, details: details as Prisma.InputJsonValue } });
    return;
  }
  const people = await ticketPeople();
  const made = await prisma.$transaction(async (tx) => {
    // One open at a time, also with two workers at once.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('ticket:baserow-connection'))`;
    if (await tx.ticket.count({ where: { kind: 'BASEROW_CONNECTION', open: true } })) return null;
    const t = await tx.ticket.create({ data: { kind: 'BASEROW_CONNECTION', note: state.error!, details: details as Prisma.InputJsonValue } });
    await notify(people, { kind: 'baserow_connection', payload: { ticketId: t.id, reason: state.error, since: state.since } }, tx);
    return t;
  });
  if (made) await logAudit({ entityType: 'ticket', entityId: made.id, action: 'raised', actor: BASEROW_ACTOR, details: { kind: 'BASEROW_CONNECTION' } });
}

/**
 * Biz Ops (or an admin) close a row's ticket by hand: the row is left out, with their note, and is never
 * added. A row put right closes its own ticket, so this is only for a row that should not be a meeting.
 */
export async function leaveRowOut(ticketId: string, user: { id: string; name: string }, note: string, actor: AuditActor, now = new Date()): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const row = await prisma.baserowMeetingRow.findUnique({ where: { ticketId }, select: { tableId: true, rowId: true, status: true } });
  const closed = await prisma.$transaction(async (tx) => {
    const done = await tx.ticket.updateMany({ where: { id: ticketId, kind: 'BASEROW_ROW', open: true }, data: { open: false, resolvedById: user.id, resolvedAt: now, resolution: note.slice(0, 1000), outcome: 'left_out' } });
    if (!done.count) return false;
    if (row) await tx.baserowMeetingRow.updateMany({ where: { tableId: row.tableId, rowId: row.rowId, status: 'WAITING' }, data: { status: 'SKIPPED', reason: REASONS.leftOut(user.name, note).slice(0, 1000), problem: false, lastCheckedAt: now } });
    return true;
  });
  if (!closed) return { ok: false, error: 'This ticket is closed already.' };
  await logAudit({ entityType: 'ticket', entityId: ticketId, action: 'closed', actor, details: { kind: 'BASEROW_ROW', outcome: 'left_out', ...(row ? { baserowRowId: row.rowId } : {}) } });
  return { ok: true, message: row && row.status === 'WAITING' ? `Closed. Baserow row ${row.rowId} is left out: Cadence will not add it.` : 'Closed.' };
}
