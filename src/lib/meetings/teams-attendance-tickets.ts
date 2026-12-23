import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { notify } from '../notifications';
import { formatInstant } from '../dates';
import { workspaceTimezone } from '../workspace';
import type { MatchNote } from './teams-transcript';
import { meetingDay } from './day';

/**
 * When Who was there cannot be filled in from Teams (owner, 17 Dec 2026: "if for some reason, the
 * meeting doesn't have attendees or something went wrong, you have to try and fix it first and if
 * still not fixed, make a ticket for biz ops with proper description").
 *
 * Cadence tries first (teams-attendance.ts): it asks again after a save, every six hours for two days
 * and daily after; when the recording cannot be matched to its meeting it also asks the booker's pod
 * colleagues, in case one of them organized the call. Only a meeting still not filled after
 * TICKET_AFTER_TRIES asks spread over TICKET_AFTER_MS gets a ticket, one per meeting and recording link:
 * what is wrong, what Cadence tried, and what Biz Ops can do. It closes itself once the list is added
 * (by the worker, or "Check Teams attendance" after a fix); Biz Ops close it by hand when they put Who
 * was there right themselves, and it does not open again for that link.
 *
 * When Microsoft stops answering for every meeting (a permission taken away, a refusal for all) that is
 * one ticket for Teams attendance as a whole, after it has lasted DOWN_GRACE_MS; it closes itself at the
 * first pass Microsoft answers again.
 */

export const TEAMS_ACTOR: AuditActor = { type: 'SYSTEM', label: 'Cadence' };
export const TICKET_AFTER_TRIES = 3;
export const TICKET_AFTER_MS = 12 * 3_600_000;
export const DOWN_GRACE_MS = 2 * 3_600_000;
const DOWN_KEY = 'teamsAttendanceDown';

/** Why a meeting's list was not added. */
/** `denied` (nobody named on the meeting was on the call) is raised no more since 23 Dec 2026; meetings and tickets from before still hold it. */
export type AttendanceCause = 'no_recording' | 'no_match' | 'no_list' | 'denied' | 'refused' | 'no_answer' | 'empty' | 'error';

/** What the last ask that failed saw, kept on the meeting (teamsAttendanceProblem). */
export type AttendanceProblem = {
  cause: AttendanceCause; why: string; url: string; since: string; at: string;
  /** Whose transcripts were asked for the meeting (the recording's owner always first). */
  organizers: string[];
  /** The booker's pod colleagues were asked too. */
  widened: boolean;
  match: MatchNote[];
};

export type MeetingTicketDetails = {
  scope: 'teams'; meetingId: string; url: string; title: string; day: string | null; bookedBy: string | null;
  cause: AttendanceCause; problem: string; tried: string[]; fix: string; since: string; tries: number;
};
export type TeamsDownDetails = { scope: 'teams-connection'; problem: string; fix: string; since: string };

/** What Biz Ops can do about each cause, in the order they would do it. */
export function attendanceFix(cause: AttendanceCause): string {
  switch (cause) {
    case 'no_recording': return 'Open the meeting and check its recording link opens the recording. If the file was moved or the link changed, paste the current link (Edit meeting): Cadence then looks again by itself. If there is no Teams recording, add who was there by hand with Edit who was there, then close this ticket.';
    case 'no_match': return 'Cadence finds a call in Teams through its transcript, or through its recording once the app holds OnlineMeetingRecording.Read.All, and nothing matches this recording: the call may not have been transcribed, the recording may be a cut of a longer call, or whoever organized it is not named on the meeting. Check Booked by and Our team on the call, then press Check Teams attendance on the meeting; otherwise add who was there by hand with Edit who was there, then close this ticket.';
    case 'no_list': return 'Teams made no attendance list for this call. The organizer may have attendance reports turned off (Meeting options in Teams, or the Teams meeting policy an admin sets). Add who was there by hand with Edit who was there, then close this ticket. If it keeps happening for the same organizer, ask an admin of Microsoft 365 to turn attendance reports on.';
    case 'denied': return 'Nobody this meeting names in Cadence (Booked by, Our team, Added by) is on its Teams attendance list, so Cadence does not use the list. Check Booked by and Our team are the people who were on the call (Edit meeting). Once someone who was on the call is named, press Check Teams attendance on the meeting: this ticket closes itself when it works.';
    case 'refused': return 'Microsoft refused to give this call\'s list, most likely because the Teams application access policy does not cover its organizer. An admin of Microsoft 365 checks the policy. Meanwhile add who was there by hand with Edit who was there, then close this ticket.';
    case 'empty': return 'Teams\' attendance list for this call names nobody Cadence can add (only note-taking apps, or nobody). Add who was there by hand with Edit who was there, then close this ticket.';
    case 'no_answer': return 'Microsoft did not answer when Cadence asked, several times. Cadence keeps asking every day until thirty days after the meeting and closes this ticket if it works. If it stays open, tell whoever looks after Cadence; meanwhile add who was there by hand.';
    default: return 'Cadence ran into a problem of its own on this meeting. Tell whoever looks after Cadence, with this ticket. Cadence keeps trying every day until thirty days after the meeting and closes this ticket if it works; meanwhile add who was there by hand.';
  }
}

/** Admins and Biz Ops: who work the tickets. */
async function ticketPeople(): Promise<string[]> {
  return (await prisma.user.findMany({ where: { active: true, role: { in: ['ADMIN', 'BIZ_OPS'] } }, select: { id: true } })).map((u) => u.id);
}

const mins = (s: number) => `${Math.floor(Math.abs(s) / 60)}:${String(Math.abs(Math.round(s)) % 60).padStart(2, '0')}`;

/** The causes for which Cadence looked for the call in Teams (not: the recording unreadable, a list naming nobody, its own error). */
const SEARCHED: readonly AttendanceCause[] = ['no_match', 'no_list', 'denied', 'refused', 'no_answer'];

/** What Cadence did before giving up, in plain words for the ticket. */
export function triedLines(p: AttendanceProblem, tries: number, tz = workspaceTimezone()): string[] {
  const lines = [`Asked Microsoft ${tries} ${tries === 1 ? 'time' : 'times'}, from ${formatInstant(new Date(p.since), tz)} to ${formatInstant(new Date(p.at), tz)}.`];
  if (SEARCHED.includes(p.cause)) {
    if (p.organizers.length) lines.push(`Looked for the call among the Teams meetings of the recording's owner and of ${p.organizers.join(', ')}.`);
    else lines.push('Looked for the call among the Teams meetings of the recording\'s owner.');
    if (p.widened && p.cause === 'no_match') lines.push('Also looked among the meetings of the booker\'s pod colleagues, in case one of them organized the call; it was not there either.');
  }
  for (const what of ['transcript', 'recording'] as const) {
    const seen = p.cause === 'no_match' ? p.match.filter((m) => (what === 'recording') === (m.of === 'recordings')) : [];
    // Recordings are asked only when the app may list them: no line when they were not.
    if (!seen.length) continue;
    const refused = seen.filter((m) => m.refused);
    if (refused.length) lines.push(`Microsoft would not list the ${what}s of ${refused.length} of the people asked (${[...new Set(refused.map((m) => m.refused))].join(', ')}).`);
    const answered = seen.filter((m) => !m.refused);
    if (!answered.length) continue;
    const listed = answered.reduce((n, m) => n + (m.listed ?? 0), 0);
    const offs = answered.map((m) => m.nearestLengthOffS).filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
    const near = offs.length ? offs.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a)) : null;
    lines.push(`Teams listed ${listed} ${listed === 1 ? what : `${what}s`} around the recording; none started and ended with it${near !== null ? ` (the nearest was ${mins(near)} ${near < 0 ? 'shorter' : 'longer'} than the video)` : ''}.`);
  }
  lines.push(`Last answer: ${p.why}`);
  return lines;
}

/** Teams attendance as a whole, not one meeting: told apart by its details, not by a missing meeting (a deleted meeting's ticket has none either). */
const DOWN = { path: ['scope'], equals: 'teams-connection' };
const MEETING_SCOPE = { path: ['scope'], equals: 'teams' };

async function closeWith(ids: string[], outcome: string, resolution: string, now: Date): Promise<void> {
  for (const id of ids) {
    const done = await prisma.ticket.updateMany({ where: { id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, outcome, resolution: resolution.slice(0, 1000) } });
    if (done.count) await logAudit({ entityType: 'ticket', entityId: id, action: 'closed', actor: TEAMS_ACTOR, details: { kind: 'TEAMS_ATTENDANCE', outcome } });
  }
}

/** A meeting's recording link changed: tickets about the old link have nothing left to put right. */
export async function closeOtherLinkTickets(meetingId: string, url: string, now = new Date()): Promise<void> {
  const open = await prisma.ticket.findMany({ where: { kind: 'TEAMS_ATTENDANCE', meetingId, open: true, details: MEETING_SCOPE, NOT: { details: { path: ['url'], equals: url } } }, select: { id: true } });
  await closeWith(open.map((t) => t.id), 'link_changed', 'The meeting\'s recording link was changed. Cadence looks at the new recording; if that fails too, a new ticket opens.', now);
}

/**
 * Meeting tickets with nothing left to do: the meeting deleted, declined or removed, or its link no
 * longer a Teams recording. Run by the worker's pass.
 */
export async function closeGoneMeetingTickets(isTeamsLink: (url: string) => boolean, now = new Date()): Promise<void> {
  const open = await prisma.ticket.findMany({ where: { kind: 'TEAMS_ATTENDANCE', open: true, details: MEETING_SCOPE }, select: { id: true, details: true, meeting: { select: { review: true, approval: true, sourceUrl: true } } } });
  const gone = open.filter((t) => !t.meeting || t.meeting.review === 'DISMISSED' || t.meeting.approval === 'DECLINED');
  await closeWith(gone.map((t) => t.id), 'meeting_gone', 'The meeting was deleted or declined, so there is nothing to fill in.', now);
  const notTeams = open.filter((t) => t.meeting && !gone.includes(t) && !isTeamsLink(t.meeting.sourceUrl));
  await closeWith(notTeams.map((t) => t.id), 'link_changed', 'The meeting no longer has a Teams recording link, so Cadence has no attendance list to read.', now);
  const otherLink = open.filter((t) => t.meeting && !gone.includes(t) && !notTeams.includes(t) && (t.details as { url?: string } | null)?.url !== t.meeting.sourceUrl);
  await closeWith(otherLink.map((t) => t.id), 'link_changed', 'The meeting\'s recording link was changed. Cadence looks at the new recording; if that fails too, a new ticket opens.', now);
}

/** One ticket per meeting and recording link: opened once, brought up to date while open, never again once closed. */
export async function meetingTicket(meeting: { id: string; title: string; occurredAt: Date; sourceUrl: string; bookedBy: { name: string } | null }, p: AttendanceProblem, tries: number): Promise<void> {
  const details: MeetingTicketDetails = {
    scope: 'teams', meetingId: meeting.id, url: meeting.sourceUrl, title: meeting.title, day: meetingDay(meeting.occurredAt), bookedBy: meeting.bookedBy?.name ?? null,
    cause: p.cause, problem: p.why, tried: triedLines(p, tries), fix: attendanceFix(p.cause), since: p.since, tries,
  };
  const note = `Who was there could not be filled in from Teams: ${p.why}`.slice(0, 1000);
  const people = await ticketPeople();
  const made = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`ticket:teams:${meeting.id}`}))`;
    const same = await tx.ticket.findFirst({ where: { kind: 'TEAMS_ATTENDANCE', meetingId: meeting.id, AND: [{ details: MEETING_SCOPE }, { details: { path: ['url'], equals: meeting.sourceUrl } }] }, orderBy: { createdAt: 'desc' }, select: { id: true, open: true, outcome: true } });
    // Only Biz Ops closing it by hand settles it for this link; one Cadence closed (the meeting declined
    // and added back, the link changed and changed back) opens again.
    if (same && !same.open && same.outcome === 'by_hand') return null;
    if (same?.open) {
      await tx.ticket.update({ where: { id: same.id }, data: { note, details: details as Prisma.InputJsonValue } });
      return null;
    }
    const t = await tx.ticket.create({ data: { kind: 'TEAMS_ATTENDANCE', meetingId: meeting.id, note, details: details as Prisma.InputJsonValue } });
    await notify(people, { kind: 'teams_attendance', payload: { ticketId: t.id, meetingId: meeting.id, title: meeting.title, reason: p.why.replace(/[.\s]+$/, '') } }, tx);
    return t;
  });
  if (made) await logAudit({ entityType: 'ticket', entityId: made.id, action: 'raised', actor: TEAMS_ACTOR, details: { kind: 'TEAMS_ATTENDANCE', meetingId: meeting.id, cause: p.cause } });
}

/** The list was added: the meeting's open ticket closes, saying so. */
export async function closeMeetingTickets(meetingId: string, resolution: string, now = new Date()): Promise<void> {
  const open = await prisma.ticket.findMany({ where: { kind: 'TEAMS_ATTENDANCE', meetingId, open: true, details: MEETING_SCOPE }, select: { id: true } });
  await closeWith(open.map((t) => t.id), 'filled', resolution, now);
}

/** Who puts right Teams attendance as a whole, from what Settings > Sign-in would say. */
export function downFix(problem: string): string {
  if (/application permission/i.test(problem)) return 'An admin of Microsoft 365 grants the app Cadence signs in with the application permission named above (with admin consent). Settings > Sign-in > Teams attendance turns green once Microsoft gives it.';
  if (/no token/i.test(problem)) return 'Cadence\'s sign-in app is not accepted by Microsoft: an admin checks the app\'s secret has not expired (Settings > Sign-in), and an admin of Microsoft 365 checks the app registration.';
  if (/access policy|admin center|refused/i.test(problem)) return 'An admin of Microsoft 365 checks the Teams application access policy for Cadence\'s app and the Teams admin center settings it names. Cadence asks again every hour.';
  return 'Tell whoever looks after Cadence. Cadence asks again every hour.';
}

/**
 * After each hourly pass: Teams attendance not working for any meeting opens one ticket once it has
 * lasted DOWN_GRACE_MS (and keeps it up to date); a pass Microsoft answers closes it. `problem` null:
 * working, or Microsoft sign-in not set up at all (nothing to put right then).
 */
export async function teamsDownTicket(problem: string | null, now = new Date()): Promise<void> {
  const open = await prisma.ticket.findFirst({ where: { kind: 'TEAMS_ATTENDANCE', open: true, details: DOWN }, select: { id: true, note: true } });
  if (!problem) {
    await prisma.setting.deleteMany({ where: { key: DOWN_KEY } });
    if (!open) return;
    const done = await prisma.ticket.updateMany({ where: { id: open.id, open: true }, data: { open: false, resolvedById: null, resolvedAt: now, outcome: 'working', resolution: 'Working again: Microsoft gives Cadence Teams attendance lists, and the meetings that waited are filled in at the next passes.' } });
    if (done.count) await logAudit({ entityType: 'ticket', entityId: open.id, action: 'closed', actor: TEAMS_ACTOR, details: { kind: 'TEAMS_ATTENDANCE', outcome: 'working' } });
    return;
  }
  const row = await prisma.setting.findUnique({ where: { key: DOWN_KEY } });
  const since = typeof (row?.value as { since?: unknown } | undefined)?.since === 'string' ? (row!.value as { since: string }).since : now.toISOString();
  if (!row) await prisma.setting.create({ data: { key: DOWN_KEY, value: { since } } }).catch(() => null);
  if (now.getTime() - new Date(since).getTime() < DOWN_GRACE_MS) return;
  const details: TeamsDownDetails = { scope: 'teams-connection', problem, fix: downFix(problem), since };
  if (open) {
    if (open.note !== problem) await prisma.ticket.updateMany({ where: { id: open.id, open: true }, data: { note: problem.slice(0, 1000), details: details as Prisma.InputJsonValue } });
    return;
  }
  const people = await ticketPeople();
  const made = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('ticket:teams-attendance'))`;
    if (await tx.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE', open: true, details: DOWN } })) return null;
    const t = await tx.ticket.create({ data: { kind: 'TEAMS_ATTENDANCE', note: problem.slice(0, 1000), details: details as Prisma.InputJsonValue } });
    await notify(people, { kind: 'teams_attendance', payload: { ticketId: t.id, reason: problem.replace(/[.\s]+$/, '') } }, tx);
    return t;
  });
  if (made) await logAudit({ entityType: 'ticket', entityId: made.id, action: 'raised', actor: TEAMS_ACTOR, details: { kind: 'TEAMS_ATTENDANCE' } });
}
