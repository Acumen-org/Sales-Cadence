import type { Prisma, Role } from '@prisma/client';
import { prisma } from './db';
import { logAudit, type AuditActor } from './audit';
import { canCheckMeetingNumbers, type Actor } from './auth/rbac';
import { coldRef, personRef, subjectHref, type SubjectRef } from './subject';
import { liftOptOut } from './outreach/transitions';
import { undoOptOut } from './outreach/undo-opt-out';
import { contactability } from './outreach/contactability';
import type { GuardActor } from './outreach/guard';
import { leaveRowOut, type BaserowTicketDetails } from './baserow/tickets';

/**
 * Tickets (D4, owner 5 November 2026): a question someone raises for Biz Ops, who look into it and
 * close it with a note. In one list: "Think this is wrong?" on an opt-out that came from the post-call
 * form (Ticket, kind OPT_OUT); the meeting-number checks (MeetingNumberTicket,
 * src/lib/actions/number-checks.ts), whose own page is /tickets/checks/[id]; and, raised by Cadence
 * itself (owner, 8 Dec 2026), a Baserow row it could not add as a meeting and a Baserow connection
 * that stopped working (kinds BASEROW_ROW and BASEROW_CONNECTION, src/lib/baserow/tickets.ts).
 *
 * Biz Ops may lift a form opt-out when they close its ticket: liftOptOut, audited with who and when,
 * removes only that opt-out's own suppression rows, gives back the next step it cancelled, and stamps
 * optOutLiftedAt (with statusChangedAt) for Bellwether's status feed. An admin undoes any Do not
 * contact, whatever set it, at any time with no reason (undoDoNotContact, owner 31 Dec 2026).
 */

/** Biz Ops and admins work the Tickets section. */
export const canWorkTickets = (a: Actor) => canCheckMeetingNumbers(a);

export type TicketRow = {
  key: string;
  kind: 'opt_out' | 'meeting_number' | 'baserow_row' | 'baserow_connection' | 'ai_import' | 'bellwether' | 'teams_attendance';
  kindLabel: string;
  /** Who it is about, and where their page is. */
  name: string;
  firm: string | null;
  subjectHref: string | null;
  /** The ticket's own page. */
  href: string;
  what: string | null;
  raisedBy: string | null;
  raisedAt: Date;
  open: boolean;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  outcome: string | null;
};

const OUTCOME_WORDS: Record<string, string> = {
  lifted: 'Opt-out lifted', kept: 'Opt-out kept',
  // Baserow tickets (8 Dec 2026): what became of the row, or of the connection.
  added: 'Added as a meeting', already_in_cadence: 'Already in Cadence', put_right: 'Put right', left_out: 'Row left out', working: 'Working again', switched_off: 'Switched off',
  // Teams attendance tickets (17 Dec 2026).
  filled: 'Filled in from Teams', by_hand: 'Put right by hand', link_changed: 'Recording link changed', meeting_gone: 'Meeting deleted or declined',
};
/** Raised and closed by Cadence itself, not by a person. */
export const CADENCE_RAISED: readonly string[] = ['BASEROW_ROW', 'BASEROW_CONNECTION', 'AI_IMPORT', 'BELLWETHER', 'TEAMS_ATTENDANCE'];
const KIND_WORDS: Record<string, { kind: TicketRow['kind']; label: string }> = {
  OPT_OUT: { kind: 'opt_out', label: 'Opt-out' },
  MEETING_NUMBER: { kind: 'meeting_number', label: 'Meeting number' },
  BASEROW_ROW: { kind: 'baserow_row', label: 'Meeting from Baserow' },
  BASEROW_CONNECTION: { kind: 'baserow_connection', label: 'Baserow connection' },
  AI_IMPORT: { kind: 'ai_import', label: 'Cadence AI' },
  BELLWETHER: { kind: 'bellwether', label: 'Bellwether' },
  TEAMS_ATTENDANCE: { kind: 'teams_attendance', label: 'Teams attendance' },
};

/** What a ticket Cadence raised is about, for the list and its page: a Baserow meeting, the Baserow connection, or Cadence AI. */
export function baserowTicketSubject(kind: string, details: unknown): { name: string; firm: string } {
  const d = (details ?? {}) as Partial<BaserowTicketDetails>;
  if (kind === 'AI_IMPORT') return { name: 'Cadence AI', firm: 'Cannot read imported contact files' };
  if (kind === 'TEAMS_ATTENDANCE') {
    const t = (details ?? {}) as { scope?: string; title?: string; bookedBy?: string | null };
    if (t.scope === 'teams-connection') return { name: 'Teams attendance', firm: 'Cadence cannot read Teams attendance lists' };
    return { name: t.title || 'A meeting', firm: `Who was there not filled in from Teams${t.bookedBy ? ` · booked by ${t.bookedBy}` : ''}` };
  }
  if (kind === 'BELLWETHER') {
    const b = (details ?? {}) as { title?: string; who?: string };
    return { name: b.title || 'A problem in Bellwether', firm: b.who && b.who !== 'nobody' ? `Bellwether, for ${b.who}` : 'Bellwether' };
  }
  if (kind === 'BASEROW_CONNECTION') return { name: 'Meetings from Baserow', firm: 'Cadence cannot read the Baserow table' };
  const row = d.scope === 'row' ? d : null;
  return { name: row?.title || 'A meeting with no subject', firm: row ? `Baserow row ${row.rowId}` : 'Baserow' };
}
export const ticketOutcomeWords = (o: string | null) => (o ? OUTCOME_WORDS[o] ?? o : null);

/** Every ticket, open or closed, newest last when open (oldest waits longest) and newest first when closed. */
export async function listTickets(open: boolean): Promise<TicketRow[]> {
  const [tickets, checks] = await Promise.all([
    prisma.ticket.findMany({ where: { open }, orderBy: { createdAt: open ? 'asc' : 'desc' }, take: 200, include: { person: { select: { firstName: true, lastName: true, companyName: true } }, sandboxContact: { select: { firstName: true, lastName: true, companyName: true } }, raisedBy: { select: { name: true } }, resolvedBy: { select: { name: true } } } }),
    prisma.meetingNumberTicket.findMany({ where: { open }, orderBy: { createdAt: open ? 'asc' : 'desc' }, take: 200, include: { person: { select: { firstName: true, lastName: true, companyName: true } }, raisedBy: { select: { name: true } }, resolvedBy: { select: { name: true } } } }),
  ]);
  const rows: TicketRow[] = [
    ...tickets.map((t) => {
      const { kind, label } = KIND_WORDS[t.kind] ?? KIND_WORDS.OPT_OUT;
      const base = { key: `ticket:${t.id}`, kind, kindLabel: label, href: `/tickets/${t.id}`, what: t.note, raisedAt: t.createdAt, open: t.open, resolution: t.resolution, resolvedAt: t.resolvedAt, outcome: t.outcome };
      if (CADENCE_RAISED.includes(t.kind)) {
        // Cadence raised it, and closes it itself unless Biz Ops leave the row out.
        const { name, firm } = baserowTicketSubject(t.kind, t.details);
        const by = t.kind === 'BELLWETHER' ? 'Bellwether' : 'Cadence';
        return { ...base, name, firm, subjectHref: t.meetingId ? `/meetings/${t.meetingId}` : null, raisedBy: by, resolvedBy: t.resolvedBy?.name ?? (t.resolvedAt ? by : null) };
      }
      const who = t.person ?? t.sandboxContact;
      const ref = t.personId ? personRef(t.personId) : t.sandboxContactId ? coldRef(t.sandboxContactId) : null;
      return { ...base, name: who ? `${who.firstName} ${who.lastName}`.trim() || 'Removed contact' : 'Removed contact', firm: who?.companyName ?? null, subjectHref: ref ? subjectHref(ref) : null, raisedBy: t.raisedBy?.name ?? null, resolvedBy: t.resolvedBy?.name ?? null };
    }),
    ...checks.map((c) => ({ key: `check:${c.id}`, kind: 'meeting_number' as const, kindLabel: 'Meeting number', name: `${c.person.firstName} ${c.person.lastName}`.trim() || 'Unnamed contact', firm: c.person.companyName, subjectHref: subjectHref(personRef(c.personId)), href: `/tickets/checks/${c.id}`, what: c.note, raisedBy: c.raisedBy?.name ?? null, raisedAt: c.createdAt, open: c.open, resolution: c.resolution, resolvedBy: c.resolvedBy?.name ?? null, resolvedAt: c.resolvedAt, outcome: null })),
  ];
  return rows.sort((a, b) => (open ? a.raisedAt.getTime() - b.raisedAt.getTime() : (b.resolvedAt ?? b.raisedAt).getTime() - (a.resolvedAt ?? a.raisedAt).getTime()));
}

/** The open tickets of every kind, for the nav badge. */
export async function openTicketCount(): Promise<number> {
  const [a, b] = await Promise.all([prisma.ticket.count({ where: { open: true } }), prisma.meetingNumberTicket.count({ where: { open: true } })]);
  return a + b;
}

const subjectWhere = (ref: SubjectRef) => (ref.kind === 'person' ? { personId: ref.id } : { sandboxContactId: ref.id });

/** A form opt-out as the pages show it: when, by whom, on which call; and its open ticket, if any. */
export async function formOptOut(ref: SubjectRef): Promise<null | { at: Date | null; byName: string | null; callId: string | null; ticket: { id: string; raisedBy: string | null; raisedAt: Date } | null; lastTicket: { resolution: string | null; outcome: string | null; resolvedAt: Date | null } | null }> {
  const row = ref.kind === 'cold'
    ? await prisma.sandboxContact.findUnique({ where: { id: ref.id }, select: { status: true, optOutSource: true, optedOutAt: true } })
    : await prisma.personCache.findUnique({ where: { id: ref.id }, select: { optedOut: true, optOutSource: true, optedOutAt: true } });
  if (!row || row.optOutSource !== 'call_form') return null;
  if ('status' in row ? row.status !== 'OPTED_OUT' : !row.optedOut) return null;
  const callForm = await prisma.callForm.findFirst({ where: { outcome: 'do_not_contact', call: ref.kind === 'person' ? { personId: ref.id } : { sandboxContactId: ref.id } }, orderBy: { submittedAt: 'desc' }, select: { callId: true, userId: true } });
  const [by, ticket, last] = await Promise.all([
    callForm ? prisma.user.findUnique({ where: { id: callForm.userId }, select: { name: true } }) : null,
    prisma.ticket.findFirst({ where: { kind: 'OPT_OUT', open: true, ...subjectWhere(ref) }, include: { raisedBy: { select: { name: true } } } }),
    prisma.ticket.findFirst({ where: { kind: 'OPT_OUT', open: false, ...subjectWhere(ref) }, orderBy: { resolvedAt: 'desc' }, select: { resolution: true, outcome: true, resolvedAt: true } }),
  ]);
  return { at: row.optedOutAt, byName: by?.name ?? null, callId: callForm?.callId ?? null, ticket: ticket ? { id: ticket.id, raisedBy: ticket.raisedBy?.name ?? null, raisedAt: ticket.createdAt } : null, lastTicket: last };
}

export type TicketResult = { ok: true; id: string; message: string } | { ok: false; error: string };

/** "Think this is wrong?": anyone raises it on an opt-out from the post-call form, saying what they know. One open at a time. */
export async function raiseOptOutTicket(ref: SubjectRef, note: string, user: { id: string; name: string }, actor: AuditActor): Promise<TicketResult> {
  const what = note.trim();
  if (!what) return { ok: false, error: 'Say why you think this opt-out is a mistake.' };
  if (what.length > 1000) return { ok: false, error: 'Keep it under 1,000 characters.' };
  const opt = await formOptOut(ref);
  if (!opt) return { ok: false, error: 'Only an opt-out from the post-call form can be checked. This person is not opted out that way.' };
  if (opt.ticket) return { ok: false, error: `${opt.ticket.raisedBy ?? 'Someone'} raised this already. Biz Ops are looking at it.` };
  const moved = ref.kind === 'cold' ? await prisma.sandboxContact.findUnique({ where: { id: ref.id }, select: { twentyPersonId: true } }) : null;
  // S32: checked again under a lock on this person, so two people raising it at once open one ticket.
  const ticket = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`ticket:opt-out:${ref.kind}:${ref.id}`}))`;
    if (await tx.ticket.count({ where: { kind: 'OPT_OUT', open: true, ...subjectWhere(ref) } })) return null;
    return tx.ticket.create({
      data: { kind: 'OPT_OUT', ...subjectWhere(ref), ...(moved?.twentyPersonId ? { personId: moved.twentyPersonId } : {}), note: what, raisedById: user.id, details: { optedOutAt: opt.at?.toISOString() ?? null, source: 'call_form', callId: opt.callId, by: opt.byName } as Prisma.InputJsonValue },
    });
  });
  if (!ticket) return { ok: false, error: 'Someone raised this already. Biz Ops are looking at it.' };
  await logAudit({ entityType: 'ticket', entityId: ticket.id, action: 'raised', actor, details: { kind: 'OPT_OUT', subject: `${ref.kind}:${ref.id}` } });
  return { ok: true, id: ticket.id, message: 'Raised. Biz Ops will look at it and answer here.' };
}

/**
 * Lift a form opt-out (D4): Biz Ops, or an admin, closing its ticket. The ticket closes with it. The
 * answer says what still blocks contact, if anything does.
 */
export async function liftFormOptOut(ref: SubjectRef, user: { id: string; name: string; role: Role; podIds: string[] }, actor: AuditActor, opts: { viaTicket?: string; note?: string | null; now?: Date } = {}): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const now = opts.now ?? new Date();
  const opt = await formOptOut(ref);
  if (!opt) return { ok: false, error: 'Only an opt-out from the post-call form can be lifted, and this one is not, or was lifted already.' };
  const guard: GuardActor = { id: user.id, role: user.role, podIds: user.podIds };
  const r = await liftOptOut(ref, { actor, guard, now, viaTicket: Boolean(opts.viaTicket) });
  if (!r.ok) return { ok: false, error: r.reason };
  const resolution = opts.note?.trim() || `Lifted by ${user.name}.`;
  await prisma.ticket.updateMany({ where: { kind: 'OPT_OUT', open: true, ...subjectWhere(ref) }, data: { open: false, resolvedById: user.id, resolvedAt: now, resolution: resolution.slice(0, 1000), outcome: 'lifted' } });
  return { ok: true, message: `Opt-out lifted. Their next step is back if they had one. Campaigns do not restart.${await stillBlocked(ref, now)}` };
}

async function stillBlocked(ref: SubjectRef, now: Date): Promise<string> {
  const still = await contactability(ref, { act: 'next_step', now });
  return !still.ok && still.block !== 'no_channel' ? ` Still blocked: ${still.reason}` : '';
}

/**
 * An admin takes a Do not contact back, whatever set it, for every record of the same person at once
 * (undo-opt-out.ts). Any open "Think this is wrong?" ticket about them closes with it.
 */
export async function undoDoNotContact(ref: SubjectRef, user: { id: string; name: string; role: Role; podIds: string[] }, actor: AuditActor, now = new Date()): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const r = await undoOptOut(ref, { actor, guard: { id: user.id, role: user.role, podIds: user.podIds }, now });
  if (!r.ok) return { ok: false, error: r.reason };
  await prisma.ticket.updateMany({ where: { kind: 'OPT_OUT', open: true, OR: [{ personId: { in: r.ids.people } }, { sandboxContactId: { in: r.ids.contacts } }] }, data: { open: false, resolvedById: user.id, resolvedAt: now, resolution: `Undone by ${user.name}.`, outcome: 'lifted' } });
  const step = r.nextStep ? `Their next step is back: ${r.nextStep}.` : r.nextStepKept ? 'The next step they have now stays.' : r.nextStepLost ? 'The CRM does not say what their next step was: set a new one.' : 'They had no next step.';
  return { ok: true, message: `They can be contacted again. ${step} Campaigns do not restart.${await stillBlocked(ref, now)}` };
}

/** Biz Ops (or an admin) closes a ticket with a note; on an opt-out ticket they may lift the opt-out (D4). */
export async function closeTicket(id: string, input: { note: string; lift: boolean }, user: { id: string; name: string; role: Role; podIds: string[] }, actor: AuditActor, now = new Date()): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  if (!canWorkTickets({ id: user.id, role: user.role, podIds: user.podIds })) return { ok: false, error: 'Only Biz Ops and admins close tickets.' };
  const note = input.note.trim();
  if (!note) return { ok: false, error: 'Say what you found: the person who raised it reads it.' };
  const ticket = await prisma.ticket.findUnique({ where: { id } });
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (!ticket.open) return { ok: false, error: 'This ticket is closed already.' };
  // A Baserow row closed by hand is left out; a connection ticket closes itself once Cadence reads Baserow again.
  if (ticket.kind === 'BASEROW_ROW') return input.lift ? { ok: false, error: 'Only an opt-out ticket can lift an opt-out.' } : leaveRowOut(id, user, note, actor, now);
  if (ticket.kind === 'BASEROW_CONNECTION') return { ok: false, error: 'This ticket closes itself once Cadence reads the Baserow table again. To stop it, an admin switches Meetings from Baserow off in Settings.' };
  if (ticket.kind === 'AI_IMPORT') return { ok: false, error: 'This ticket closes itself once Cadence AI reads a file again, or when an admin changes Cadence AI in Settings.' };
  if (ticket.kind === 'TEAMS_ATTENDANCE') {
    // Teams attendance as a whole closes itself once Microsoft answers again; a meeting's ticket is closed
    // by hand once Who was there is put right (it does not open again for that recording).
    if ((ticket.details as { scope?: string } | null)?.scope === 'teams-connection') return { ok: false, error: 'This ticket closes itself once Microsoft gives Cadence Teams attendance lists again.' };
    if (input.lift) return { ok: false, error: 'Only an opt-out ticket can lift an opt-out.' };
    const done = await prisma.ticket.updateMany({ where: { id, open: true }, data: { open: false, resolvedById: user.id, resolvedAt: now, resolution: note.slice(0, 1000), outcome: 'by_hand' } });
    if (!done.count) return { ok: false, error: 'This ticket is closed already.' };
    await logAudit({ entityType: 'ticket', entityId: id, action: 'closed', actor, details: { kind: 'TEAMS_ATTENDANCE', outcome: 'by_hand' } });
    return { ok: true, message: 'Closed. Cadence will not raise it again for this recording.' };
  }
  if (input.lift) {
    if (ticket.kind !== 'OPT_OUT') return { ok: false, error: 'Only an opt-out ticket can lift an opt-out.' };
    const ref = ticket.sandboxContactId && !(await prisma.sandboxContact.count({ where: { id: ticket.sandboxContactId, status: 'MOVED' } })) ? coldRef(ticket.sandboxContactId) : ticket.personId ? personRef(ticket.personId) : null;
    if (!ref) return { ok: false, error: 'The person this ticket is about is no longer in Cadence.' };
    const r = await liftFormOptOut(ref, user, actor, { viaTicket: id, note, now });
    if (!r.ok) return r;
    // liftFormOptOut closed it; make sure this one reads as closed by this note.
    await prisma.ticket.updateMany({ where: { id }, data: { open: false, resolvedById: user.id, resolvedAt: now, resolution: note.slice(0, 1000), outcome: 'lifted' } });
    await logAudit({ entityType: 'ticket', entityId: id, action: 'closed', actor, details: { outcome: 'lifted' } });
    return { ok: true, message: r.message };
  }
  const done = await prisma.ticket.updateMany({ where: { id, open: true }, data: { open: false, resolvedById: user.id, resolvedAt: now, resolution: note.slice(0, 1000), outcome: ticket.kind === 'OPT_OUT' ? 'kept' : 'unchanged' } });
  if (!done.count) return { ok: false, error: 'This ticket is closed already.' };
  await logAudit({ entityType: 'ticket', entityId: id, action: 'closed', actor, details: { outcome: ticket.kind === 'OPT_OUT' ? 'kept' : 'unchanged' } });
  return { ok: true, message: ticket.kind === 'OPT_OUT' ? 'Closed. The opt-out stays.' : 'Closed.' };
}
