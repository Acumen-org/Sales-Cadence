import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { microsoftConfig } from '../auth/microsoft';
import { externalPeopleWhere } from '../internal-organizations';
import { currentToken, graphThrottled, mayReadFiles, tooWideRoles, needsPlayer, noteFor, sharePointRecording, standingRefusal, type AppToken, type RecordingFile } from './sharepoint-player';
import { ASK_AGAIN_MS, findTeamsMeeting, getJson, graphUrl, mayReadTranscripts, organizerIds, refusalIsWide, refusalText, type MatchNote, type TeamsMeeting } from './teams-transcript';
import { resolveAttendees, type AttendeeSelection } from './attendees';
import { renumberProspects } from './numbering';
import { accountOf, meetingCompany } from './account';
import { declinedTwin } from './approval';
import { pushMeetingToCrm } from './crm';
import { Prisma } from '@prisma/client';
import { ROLE_LABELS } from '../auth/rbac';
import type { ProspectOption, TeamOption } from './people-search';
import { closeGoneMeetingTickets, closeMeetingTickets, closeOtherLinkTickets, meetingTicket, teamsDownTicket, TICKET_AFTER_MS, TICKET_AFTER_TRIES, type AttendanceCause, type AttendanceProblem } from './teams-attendance-tickets';

/**
 * Who was there, from Teams (owner, 15 December 2026: "it is as simple as auto filling the
 * participants who are external and people who are from our company"; "We are not removing or
 * replacing existing info but complementing it").
 *
 * Teams keeps an attendance list for every meeting. A Teams recording leads to its meeting the way
 * its transcript does (teams-transcript.ts, S05), and that meeting's list for the occurrence the
 * recording was made in names everyone who joined. Each person missing from the meeting is added:
 *
 * - an address on one of our own domains (Settings > Our own email domains) is our team, matched to
 *   the Cadence user by address, alias or Microsoft id; a colleague who has no Cadence access stays
 *   on our side by name and address;
 * - any other address found in the CRM is a prospect, as the picker would offer them (S13);
 * - anyone else is a guest, shown on the meeting as not in the CRM.
 *
 * Nobody already on the meeting is changed or taken off, and the list is added once per recording
 * link, so someone taken off afterwards stays off. "Check Teams attendance" on the meeting adds
 * whoever is still missing when asked.
 *
 * Microsoft asks for the OnlineMeetingArtifact.Read.All application permission on the app the
 * sign-in uses, beside what transcripts already need (the meeting is found through its transcript).
 * S01 as for transcripts: the list is used only when someone from our side the meeting names (its
 * booker, its team, whoever added it or is asking) organized the meeting or is on the list. Every
 * ask is in the audit log.
 */

const ATTENDANCE_ROLE = 'OnlineMeetingArtifact.Read.All';
const REFUSED = 'teamsAttendanceRefused';
const HOUR = 3_600_000;
/** A recording starts during its meeting: a few minutes either side are allowed for clocks. */
const SLACK_MS = 5 * 60_000;
/** Pages of a long list read at most (Graph pages in tens; a webinar of thousands is not a sales call). */
const PAGES = 20;

export const mayReadAttendance = (roles: string[]) => roles.includes(ATTENDANCE_ROLE);

export type AttendanceRecord = { name: string | null; email: string | null; microsoftId: string | null };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Each person Teams lists, by name, address and Microsoft id; a row with neither name nor address is dropped. */
export function recordsFrom(value: unknown): AttendanceRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const r = (raw ?? {}) as { emailAddress?: unknown; identity?: { id?: unknown; displayName?: unknown } | null };
    const address = typeof r.emailAddress === 'string' ? r.emailAddress.trim().toLowerCase() : '';
    const email = address && address.length <= 320 && EMAIL.test(address) ? address : null;
    const shown = typeof r.identity?.displayName === 'string' ? r.identity.displayName.trim().slice(0, 200) : '';
    if (!email && !shown) return [];
    const id = typeof r.identity?.id === 'string' && r.identity.id.trim() ? r.identity.id.trim() : null;
    return [{ name: shown || null, email, microsoftId: id }];
  });
}

/**
 * A note-taking app that joined the call (Fireflies, Read.ai, Otter, Fathom, tl;dv...). It joins
 * without an address under a name like "Fireflies.ai Notetaker", and is nobody to meet.
 */
const NOTETAKER = /(note[\s-]?taker|read\.ai|fireflies|otter\.ai|fathom|tl;?dv|meetgeek|bluedot|meeting notes|recorder\b|\bbot\b)/i;
/** The same apps when they join with an address of their own. */
const NOTETAKER_DOMAINS = ['fireflies.ai', 'read.ai', 'otter.ai', 'fathom.video', 'tldv.io', 'meetgeek.ai', 'bluedothq.com', 'avoma.com', 'notta.ai', 'sembly.ai', 'supernormal.com', 'krisp.ai'];
export const isNotetaker = (r: AttendanceRecord) => {
  const domain = r.email?.split('@')[1] ?? '';
  if (domain && NOTETAKER_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;
  return !r.email && Boolean(r.name && NOTETAKER.test(r.name));
};

type Report = { id?: unknown; meetingStartDateTime?: unknown; meetingEndDateTime?: unknown };

/**
 * The report of the occurrence the recording was made in. A recurring meeting (and a meeting
 * rejoined after everyone left) keeps one report per occurrence under one meeting id: the one whose
 * time holds the recording's start is it, the nearest start when two do.
 */
export function reportFor(reports: unknown, recordedAt: string): string | null {
  const at = Date.parse(recordedAt);
  if (!Array.isArray(reports) || !Number.isFinite(at)) return null;
  const fits = (reports as Report[]).flatMap((r) => {
    const from = Date.parse(String(r?.meetingStartDateTime ?? ''));
    const to = Date.parse(String(r?.meetingEndDateTime ?? ''));
    if (typeof r?.id !== 'string' || !r.id || !Number.isFinite(from) || !Number.isFinite(to)) return [];
    return at >= from - SLACK_MS && at <= to + SLACK_MS ? [{ id: r.id, off: Math.abs(at - from) }] : [];
  });
  fits.sort((a, b) => a.off - b.off);
  return fits[0]?.id ?? null;
}

/** Who will see the list: by Microsoft id and every address they use. */
export type AttendanceViewer = { microsoftId: string | null; emails: string[] };

type GraphError = { error?: { code?: unknown; message?: unknown; innerError?: { code?: unknown } } };
const refusal = (body: unknown, status: number) => ({ refused: refusalText(body as GraphError, status), wide: refusalIsWide(body as GraphError, status) });

export type AttendanceAnswer =
  | { records: AttendanceRecord[]; meeting: TeamsMeeting }
  | { refused: string; wide: boolean }
  | { denied: string }
  /** Microsoft answered, and there is no list to take: said to whoever asked, asked again later. */
  | { missing: string; cause: 'no_match' | 'no_list' }
  | null;

const NO_MATCH = 'Cadence could not find the Teams meeting this recording was made in: Teams has no transcript that started and ended with it.';

/** The attendance list of the meeting a recording was made in, for these viewers (S01). */
export async function attendanceForFile(file: RecordingFile, organizers: string[], token: string, viewers: AttendanceViewer[], fetchImpl: typeof fetch = fetch, base = graphUrl(), notes: MatchNote[] = []): Promise<AttendanceAnswer> {
  const before = notes.length;
  const found = await findTeamsMeeting(file, organizers, token, fetchImpl, base, notes);
  if (found && 'refused' in found) return found;
  // No organizer's list answered (an outage, timeouts): no answer, not "no meeting matches".
  if (!found) return graphThrottled() || notes.length === before ? null : { missing: NO_MATCH, cause: 'no_match' };
  if (!found.meetingId) return { missing: NO_MATCH, cause: 'no_match' };
  const meeting = `${base}/v1.0/users/${encodeURIComponent(found.organizerId)}/onlineMeetings/${encodeURIComponent(found.meetingId)}`;
  const listed = await getJson(`${meeting}/attendanceReports`, token, fetchImpl);
  if (!listed) return null;
  if (listed.status === 401 || listed.status === 403) return refusal(listed.body, listed.status);
  if (listed.status === 404) return { missing: 'Teams keeps no attendance list for this meeting.', cause: 'no_list' };
  if (listed.status !== 200) return null;
  const reportId = reportFor(listed.body.value, file.createdAt);
  if (!reportId) return { missing: 'Teams has no attendance list for this meeting yet. It is usually ready a few minutes after the meeting ends.', cause: 'no_list' };
  const records: AttendanceRecord[] = [];
  let next: string | null = `${meeting}/attendanceReports/${encodeURIComponent(reportId)}/attendanceRecords`;
  for (let page = 0; next && page < PAGES; page++) {
    const got = await getJson(next, token, fetchImpl);
    if (!got) return null;
    if (got.status === 401 || got.status === 403) return refusal(got.body, got.status);
    if (got.status !== 200) return null;
    records.push(...recordsFrom(got.body.value));
    const link = got.body['@odata.nextLink'];
    // The token goes to Graph only: a next page anywhere else is not followed.
    next = typeof link === 'string' && link.startsWith(`${base}/`) ? link : null;
  }
  // S01: only for someone on the meeting: its organizer, the recording's owner, or someone it lists.
  const ids = new Set(records.map((r) => r.microsoftId).filter((id): id is string => Boolean(id)));
  const addresses = new Set(records.map((r) => r.email).filter((e): e is string => Boolean(e)));
  const onIt = viewers.some((v) => (v.microsoftId !== null && (v.microsoftId === found.organizerId || v.microsoftId === found.owner || ids.has(v.microsoftId))) || v.emails.some((e) => addresses.has(e)));
  if (!onIt) return { denied: 'Nobody from our side on this meeting in Cadence (who booked it, the team on the call, who added it or is asking) was on its Teams attendance list.' };
  return { records, meeting: found };
}

/** May Cadence ask Microsoft for attendance lists now: both permissions granted, and no fresh refusal standing. */
async function attendanceToken(now = Date.now()): Promise<AppToken | null> {
  const c = await microsoftConfig();
  if (!c) return null;
  const token = await currentToken(c);
  // The recording's file is read first (Files.Read.All), its meeting found through its transcript.
  if ('error' in token || !mayReadFiles(token.roles) || !mayReadTranscripts(token.roles) || !mayReadAttendance(token.roles)) return null;
  if ((await standingRefusal(token.roles, REFUSED, true, ASK_AGAIN_MS, now)) !== null) return null;
  return token;
}

/** `note`: works, with something worth knowing (a refusal for one organizer only). */
export type AttendanceStatus = { fills: true; note: string | null } | { fills: false; why: string };

/** For Settings > Sign-in: whether Who was there is filled in from Teams, and if not, why. */
export async function teamsAttendanceStatus(): Promise<AttendanceStatus | null> {
  const c = await microsoftConfig();
  if (!c) return null;
  const token = await currentToken(c, true);
  if ('error' in token) return { fills: false, why: `Microsoft gave Cadence no token: ${token.error}` };
  if (!mayReadAttendance(token.roles)) return { fills: false, why: `The app needs the ${ATTENDANCE_ROLE} application permission` };
  if (!mayReadTranscripts(token.roles)) return { fills: false, why: 'The app needs the OnlineMeetingTranscript.Read.All application permission too: the meeting is found through its transcript' };
  const wider = tooWideRoles(token.roles);
  if (wider.length) return { fills: false, why: `The app holds ${wider.join(', ')}, which can change every file in the company, so Cadence reads no recording with it. An admin of Microsoft 365 removes it and grants Files.Read.All only` };
  if (!mayReadFiles(token.roles)) return { fills: false, why: 'The app needs the Files.Read.All application permission too, to read the recording' };
  const refused = await standingRefusal(token.roles, REFUSED);
  if (refused === null) return { fills: true, note: null };
  // Only a refusal for every meeting stops it; one for a single organizer (one the Teams access policy
  // does not cover) is that call's answer, and the others are filled.
  const wide = (await standingRefusal(token.roles, REFUSED, true)) !== null;
  return wide ? { fills: false, why: `Microsoft refused: ${refused}. Cadence asks again every hour.` } : { fills: true, note: `Microsoft refused the last call it was asked about: ${refused}. Other calls are filled in.` };
}

/** For Settings > Sign-in: how Who was there from Teams is going over the last thirty days. */
export async function teamsAttendanceCounts(now = new Date()): Promise<{ filled: number; waiting: number; tickets: number }> {
  const since = new Date(now.getTime() - 30 * 24 * HOUR);
  const meetings = await prisma.meeting.findMany({ where: { review: 'APPROVED', provider: 'SHAREPOINT', occurredAt: { gte: since } }, select: { sourceUrl: true, teamsAttendanceAt: true, teamsAttendanceUrl: true } });
  const teams = meetings.filter((m) => needsPlayer(m.sourceUrl));
  const filled = teams.filter((m) => m.teamsAttendanceAt && m.teamsAttendanceUrl === m.sourceUrl).length;
  const tickets = await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE', open: true } });
  return { filled, waiting: teams.length - filled, tickets };
}

/** The users who will see the list, by Microsoft id and every address they use. */
async function viewersOf(userIds: string[]): Promise<AttendanceViewer[]> {
  if (!userIds.length) return [];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { microsoftId: true, email: true, aliases: true } });
  return users.map((u) => ({ microsoftId: u.microsoftId, emails: [u.email, ...u.aliases].map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@')) }));
}

type Who = { id: string; name?: string | null } | null;
const actorOf = (by: Who): AuditActor => (by ? { type: 'USER', id: by.id, label: by.name ?? by.id } : { type: 'SYSTEM', label: 'Cadence' });

/**
 * A failed ask. `asked`: Microsoft answered about this recording (it counts as a try, toward a ticket);
 * false when nothing was really asked (not allowed, or throttled). `organizers`, `widened` and `match`
 * say what was tried, for the ticket.
 */
type Failure = { cause: AttendanceCause | null; why: string; asked: boolean; organizers: string[]; widened: boolean; match: MatchNote[] };
type Lookup = { records: AttendanceRecord[] } | Failure;

const NOT_ALLOWED = 'Microsoft does not let Cadence read Teams attendance lists yet. Settings > Sign-in says what is missing.';

/** Names of these users, for a ticket's "what Cadence tried". */
async function namesOf(userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  return (await prisma.user.findMany({ where: { id: { in: userIds }, microsoftId: { not: null } }, select: { name: true }, orderBy: { name: 'asc' } })).map((u) => u.name);
}

/** The booker's pod colleagues who sign in with Microsoft, not already asked: one of them may have organized the call. */
async function podColleagues(bookedById: string | null, asked: string[]): Promise<string[]> {
  if (!bookedById) return [];
  const pods = (await prisma.userPod.findMany({ where: { userId: bookedById }, select: { podId: true } })).map((p) => p.podId);
  if (!pods.length) return [];
  return (await prisma.user.findMany({ where: { active: true, microsoftId: { not: null }, id: { notIn: asked }, pods: { some: { podId: { in: pods } } } }, select: { id: true }, orderBy: { name: 'asc' }, take: 25 })).map((u) => u.id);
}

async function lookUp(meeting: { id: string; sourceUrl: string; bookedById: string | null; createdById: string | null; teamsAttendanceProblem: Prisma.JsonValue; attendees: { userId: string | null }[] }, by: Who): Promise<Lookup> {
  const none = { organizers: [], widened: false, match: [] };
  const token = await attendanceToken();
  if (!token) return { cause: null, why: NOT_ALLOWED, asked: false, ...none };
  const found = await sharePointRecording(meeting.sourceUrl);
  const file = found?.recording.file ?? null;
  if (!file) return { cause: 'no_recording', why: 'Cadence could not read this recording in SharePoint, so it cannot tell which Teams meeting it is.', asked: !graphThrottled(), ...none };
  const team = [...new Set([meeting.bookedById, ...meeting.attendees.map((a) => a.userId)].filter((id): id is string => Boolean(id)))];
  const viewerIds = [...new Set([...team, meeting.createdById, by?.id].filter((id): id is string => Boolean(id)))];
  const viewers = await viewersOf(viewerIds);
  const notes: MatchNote[] = [];
  let answer: AttendanceAnswer = viewers.length ? await attendanceForFile(file, await organizerIds(team), token.value, viewers, fetch, graphUrl(), notes) : { denied: 'Nobody is named to see this attendance list.' };
  // Fixing it first (owner, 17 Dec 2026): a recording not found among its own people's meetings may
  // have been organized by a pod colleague not named on it. S01 still asks that someone named on the
  // meeting be on the list.
  // Only Microsoft's answer to the meeting's own people speaks for Settings (a pod colleague outside
  // the access policy is no refusal of the app).
  if (answer && !('denied' in answer)) await noteFor(REFUSED, answer, token.roles);
  // Once per recording link (the pod can be twenty-odd asks), and the pod's answer is used only when
  // it is the list itself: otherwise the meeting's own answer says what is wrong.
  const was = (meeting.teamsAttendanceProblem ?? null) as Partial<AttendanceProblem> | null;
  const widenedBefore = was?.url === meeting.sourceUrl && was.cause === 'no_match' && was.widened === true;
  let widened = false;
  let podAsked = false;
  if (answer && 'missing' in answer && answer.cause === 'no_match') {
    if (widenedBefore) widened = true;
    else {
      const more = await podColleagues(meeting.bookedById, team);
      if (more.length) {
        podAsked = true;
        const podNotes: MatchNote[] = [];
        const fromPod = await attendanceForFile(file, await organizerIds(more), token.value, viewers, fetch, graphUrl(), podNotes);
        // The pod found the call: its answer (the list, or why not) is the meeting's. Asked and not
        // there: noted, so the pod is not asked again for this link. No answer: asked again next time.
        if (fromPod && ('records' in fromPod || 'denied' in fromPod || ('missing' in fromPod && fromPod.cause === 'no_list'))) answer = fromPod;
        else if (fromPod && 'missing' in fromPod && fromPod.cause === 'no_match') widened = true;
      }
    }
  }
  const outcome = !answer ? 'none' : 'records' in answer ? 'given' : 'denied' in answer ? 'denied' : 'missing' in answer ? 'missing' : 'refused';
  await logAudit({ entityType: 'meeting', entityId: meeting.id, action: 'teams_attendance_fetch', actor: actorOf(by), details: { outcome, viewers: viewerIds, driveId: file.driveId, recordedAt: file.createdAt, people: answer && 'records' in answer ? answer.records.length : null, podAsked, widened, match: notes } });
  if (answer && 'records' in answer) return { records: answer.records };
  const tried = { organizers: await namesOf(team), widened, match: notes };
  // No answer (an error on Microsoft's side, or no reply in time) counts as an ask, so one recording
  // that always fails waits its turn like the others; a throttled pass does not.
  if (!answer) return { cause: 'no_answer', why: 'Microsoft did not answer. Try again in a few minutes.', asked: !graphThrottled(), ...tried };
  // A refusal for every meeting is not this meeting's problem: not a try (Teams attendance as a whole gets the ticket).
  if ('refused' in answer && answer.wide) return { cause: null, why: `Microsoft refused: ${answer.refused}.`, asked: false, ...tried };
  if ('refused' in answer) return { cause: 'refused', why: `Microsoft refused: ${answer.refused}.`, asked: true, ...tried };
  if ('denied' in answer) return { cause: 'denied', why: answer.denied, asked: true, ...tried };
  return { cause: answer.cause, why: answer.missing, asked: true, ...tried };
}

/**
 * A try that did not fill the list: counted on the meeting with what it saw, and once there have been
 * TICKET_AFTER_TRIES over TICKET_AFTER_MS for this recording link, a ticket for Biz Ops (one per link).
 */
async function noteFailure(meetingId: string, url: string, f: Failure & { cause: AttendanceCause }, now = new Date()): Promise<void> {
  const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: { id: true, title: true, occurredAt: true, sourceUrl: true, teamsAttendanceTries: true, teamsAttendanceProblem: true, bookedBy: { select: { name: true } } } });
  // Only for the link that was asked about, and never on a meeting whose list for it was added meanwhile.
  if (!m || m.sourceUrl !== url) return;
  const was = (m.teamsAttendanceProblem ?? null) as Partial<AttendanceProblem> | null;
  const sameLink = was?.url === url;
  const tries = (sameLink ? m.teamsAttendanceTries : 0) + 1;
  const problem: AttendanceProblem = { cause: f.cause, why: f.why, url, since: sameLink && was?.since ? was.since : now.toISOString(), at: now.toISOString(), organizers: f.organizers, widened: f.widened, match: f.match };
  const counted = await prisma.meeting.updateMany({
    where: { id: meetingId, sourceUrl: url, OR: [{ teamsAttendanceAt: null }, { teamsAttendanceUrl: null }, { teamsAttendanceUrl: { not: url } }] },
    data: { teamsAttendanceTriedAt: now, teamsAttendanceTries: tries, teamsAttendanceProblem: problem as Prisma.InputJsonValue },
  });
  if (!counted.count) return;
  await closeOtherLinkTickets(meetingId, url, now);
  const open = await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE', meetingId, open: true, AND: [{ details: { path: ['scope'], equals: 'teams' } }, { details: { path: ['url'], equals: url } }] } });
  // The worker stops asking thirty days after the meeting: one in its last days of asking gets its
  // ticket at once. (An older meeting is asked only by its button, and waits for the usual tries.)
  const age = now.getTime() - m.occurredAt.getTime();
  const lastChance = age >= 28 * 24 * HOUR && age < 31 * 24 * HOUR;
  if (open || lastChance || (tries >= TICKET_AFTER_TRIES && now.getTime() - new Date(problem.since).getTime() >= TICKET_AFTER_MS)) await meetingTicket(m, problem, tries);
}

/** What stops Teams attendance for every meeting, for its ticket; null when nothing does (or Microsoft sign-in is not set up). */
async function teamsDown(): Promise<string | null> {
  const c = await microsoftConfig();
  if (!c) return null;
  const token = await currentToken(c);
  if ('error' in token) return `Microsoft gave Cadence no token: ${token.error}`;
  const missing = !mayReadAttendance(token.roles) ? ATTENDANCE_ROLE : !mayReadTranscripts(token.roles) ? 'OnlineMeetingTranscript.Read.All' : !mayReadFiles(token.roles) ? 'Files.Read.All' : null;
  if (missing) {
    // A permission never granted is not something that stopped: only once a list was added before.
    const everWorked = await prisma.meeting.count({ where: { teamsAttendanceAt: { not: null } } });
    return everWorked ? `The app Cadence signs in with no longer holds the ${missing} application permission` : null;
  }
  // A refusal for every meeting stands until Microsoft answers again, whatever Cadence's hourly re-ask.
  const wide = await standingRefusal(token.roles, REFUSED, true);
  return wide !== null ? `Microsoft refused every attendance list: ${wide}` : null;
}

export type AttendanceResult = { ok: true; added: string[]; listed: number } | { ok: false; why: string };

const lower = (s: string | null | undefined) => (s ? s.trim().toLowerCase() : '');

/**
 * Who on an attendance list is who in Cadence: a colleague (by Microsoft id, address or alias, then
 * by exact name), a prospect (in the CRM and outside the team, S13), or a guest. `hostUserId` is
 * whoever adds the meeting. Used after a save and by the form when a link is pasted, so both read a
 * list the same way.
 */
async function peopleOnList(listed: AttendanceRecord[], hostUserId: string | null) {
  // A colleague is found by their Microsoft id too, whatever address Teams shows for them.
  const msIds = [...new Set(listed.map((r) => r.microsoftId).filter((id): id is string => Boolean(id)))];
  const byMicrosoft = new Map(msIds.length ? (await prisma.user.findMany({ where: { microsoftId: { in: msIds }, active: true }, select: { id: true, microsoftId: true } })).map((u) => [u.microsoftId!, u.id]) : []);
  const selections: AttendeeSelection[] = listed.map((r) => ({ userId: (r.microsoftId && byMicrosoft.get(r.microsoftId)) || null, name: r.name, email: r.email }));
  // Only people with access to Cadence are found by address (attendees.ts); a colleague without it
  // stays on our side by name and address.
  const resolved = (await resolveAttendees(selections, hostUserId))
    // Someone who joined without an address or a record in Cadence is from outside.
    .map((a) => (!a.userId && !a.personId && !a.email ? { ...a, external: true } : a));
  // A colleague whose Teams address is neither their login nor an alias is the one active user of
  // exactly that name, as a transcript's speakers are matched; never guessed beyond that.
  const unmatched = [...new Set(resolved.flatMap((a) => (!a.userId && !a.external && a.name ? [a.name] : [])))];
  const named = unmatched.length ? await prisma.user.findMany({ where: { active: true, OR: unmatched.map((n) => ({ name: { equals: n, mode: 'insensitive' as const } })) }, select: { id: true, name: true, email: true } }) : [];
  // `teamsEmail`: the address Teams gave, kept to find someone already on the meeting under it.
  const entries = resolved.map((a) => {
    const base = { ...a, teamsEmail: a.email };
    if (a.userId || a.external || !a.name) return base;
    const same = named.filter((u) => lower(u.name) === lower(a.name));
    return same.length === 1 ? { ...base, userId: same[0].id, name: same[0].name, email: same[0].email, personId: null, host: same[0].id === hostUserId } : base;
  });

  // S13: a prospect is someone outside the team, as the picker offers them, not any CRM record.
  const candidates = entries.flatMap((a) => (a.personId && !a.userId && a.external ? [a.personId] : []));
  const notTeam = candidates.length ? await externalPeopleWhere({ keepBlocked: true }) : null;
  const eligible = new Set(notTeam ? (await prisma.personCache.findMany({ where: { AND: [{ id: { in: candidates }, deletedAt: null }, notTeam] }, select: { id: true } })).map((p) => p.id) : []);
  return entries.map((a) => ({ ...a, prospect: Boolean(a.personId && !a.userId && a.external && eligible.has(a.personId)) }));
}

/** Who the form showed from Teams for this recording link and was taken off before saving. */
export type AttendanceSkip = { url: string; userIds: string[]; personIds: string[] };

function skipped(value: Prisma.JsonValue | null, url: string): { userIds: Set<string>; personIds: Set<string> } | null {
  const s = (value ?? null) as Partial<AttendanceSkip> | null;
  if (!s || s.url !== url) return null;
  const ids = (v: unknown) => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return { userIds: ids(s.userIds), personIds: ids(s.personIds) };
}

/** What the form takes from a pasted recording's attendance list, or why it takes nothing (null: nothing worth saying). */
export type PastedAttendance =
  | { ok: true; team: TeamOption[]; prospects: ProspectOption[]; /** On the list, neither: added when the meeting is saved. */ others: string[]; listed: number }
  | { ok: false; why: string | null };

/**
 * Who was there, from Teams, while the meeting is being added (owner, 23 Dec 2026): the colleagues
 * and the prospects the list names go into the form at once, to check before saving; guests are added
 * by the save. Nothing is written but the audit entry. S01 as after a save: the list is used only when
 * someone the form names (who adds it, who booked it, the team chosen so far) organized the call or
 * is on the list.
 */
export async function attendanceForLink(raw: string, ask: { by: { id: string; name?: string | null }; bookedById: string | null; teamIds: string[] }): Promise<PastedAttendance> {
  const token = await attendanceToken();
  // Not allowed to ask: Settings > Sign-in says why, and the form says nothing.
  if (!token) return { ok: false, why: null };
  const found = await sharePointRecording(raw);
  const file = found?.recording.file ?? null;
  if (!file) return { ok: false, why: null };
  const team = [...new Set([ask.bookedById, ...ask.teamIds, ask.by.id].filter((id): id is string => Boolean(id)))];
  const viewers = await viewersOf(team);
  const notes: MatchNote[] = [];
  let answer: AttendanceAnswer = await attendanceForFile(file, await organizerIds(team), token.value, viewers, fetch, graphUrl(), notes);
  if (answer && !('denied' in answer)) await noteFor(REFUSED, answer, token.roles);
  // As after a save: a call not found among these people's meetings may be a pod colleague's.
  let podAsked = false;
  if (answer && 'missing' in answer && answer.cause === 'no_match') {
    const more = await podColleagues(ask.bookedById ?? ask.by.id, team);
    if (more.length) {
      podAsked = true;
      const fromPod = await attendanceForFile(file, await organizerIds(more), token.value, viewers, fetch, graphUrl(), []);
      if (fromPod && ('records' in fromPod || 'denied' in fromPod || ('missing' in fromPod && fromPod.cause === 'no_list'))) answer = fromPod;
    }
  }
  const outcome = !answer ? 'none' : 'records' in answer ? 'given' : 'denied' in answer ? 'denied' : 'missing' in answer ? 'missing' : 'refused';
  await logAudit({ entityType: 'meeting', entityId: 'pasted-link', action: 'teams_attendance_fetch', actor: actorOf(ask.by), details: { outcome, viewers: team, driveId: file.driveId, recordedAt: file.createdAt, people: answer && 'records' in answer ? answer.records.length : null, podAsked, widened: false, match: notes } });
  if (!answer) return { ok: false, why: 'Microsoft did not answer. Cadence asks again after you save.' };
  if ('refused' in answer) return { ok: false, why: null };
  if ('denied' in answer) return { ok: false, why: 'Teams shows who was there only to someone on the call, and nobody named on this form so far was. Cadence asks again after you save, with who booked it and our team on the call.' };
  if ('missing' in answer) return { ok: false, why: answer.cause === 'no_match' ? 'Cadence could not find this call in Teams: it finds a call by its transcript, and Teams has none that matches this recording. Add who was there yourself.' : `${answer.missing} Cadence asks again after you save.` };

  const listed = answer.records.filter((r) => !isNotetaker(r));
  const rows = await peopleOnList(listed, ask.by.id);
  const userIds = [...new Set(rows.flatMap((a) => (a.userId ? [a.userId] : [])))];
  const personIds = [...new Set(rows.flatMap((a) => (a.prospect && a.personId ? [a.personId] : [])))];
  const [users, people] = await Promise.all([
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds }, active: true }, select: { id: true, name: true, email: true, role: true, roleAssigned: true }, orderBy: { name: 'asc' } }) : [],
    personIds.length ? prisma.personCache.findMany({ where: { id: { in: personIds }, deletedAt: null }, select: { id: true, firstName: true, lastName: true, email: true, companyName: true, jobTitle: true } }) : [],
  ]);
  const others = [...new Set(rows.filter((a) => !a.userId && !a.prospect).map((a) => a.name ?? a.email ?? '').filter(Boolean))];
  return {
    ok: true,
    team: users.map((u) => ({ userId: u.id, name: u.name, email: u.email, title: u.roleAssigned ? ROLE_LABELS[u.role] : null })),
    prospects: people.map((p) => ({ personId: p.id, name: `${p.firstName} ${p.lastName}`.trim(), email: p.email, companyName: p.companyName, jobTitle: p.jobTitle })),
    others,
    listed: listed.length,
  };
}

/**
 * Add whoever the Teams attendance list names and the meeting lacks. `onlyIfNotDone`: not when the
 * list of this recording link was added before (after a save, and the worker's pass); the meeting's
 * button asks again whatever happened before.
 */
export async function addTeamsAttendees(meetingId: string, by: Who = null, opts: { onlyIfNotDone?: boolean } = {}): Promise<AttendanceResult> {
  const started = new Date();
  try {
    return await fillFromTeams(meetingId, by, opts);
  } catch (error) {
    console.warn('[teams-attendance] meeting failed', meetingId, error);
    const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: { sourceUrl: true, teamsAttendanceAt: true, teamsAttendanceUrl: true } }).catch(() => null);
    // The list was added and something after it failed (numbering, the CRM): not a failed try.
    if (m && done(m) && m.teamsAttendanceAt! >= started) return { ok: false, why: 'The Teams attendance list was added, but Cadence could not finish what follows (meeting numbers or the CRM). Reload the meeting; it is put right at the next save.' };
    // Cadence's own problem: counted like any failed try, so it too becomes a ticket if it lasts.
    const message = error instanceof Error ? error.message.split('\n')[0].slice(0, 300) : String(error).slice(0, 300);
    if (m && !done(m)) await noteFailure(meetingId, m.sourceUrl, { cause: 'error', why: `Cadence ran into a problem of its own: ${message}`, asked: true, organizers: [], widened: false, match: [] }).catch((e) => console.warn('[teams-attendance] could not note the failure', meetingId, e));
    return { ok: false, why: 'Something went wrong in Cadence while adding the Teams attendance list. It tries again by itself; if it keeps failing, Biz Ops get a ticket.' };
  }
}

/** A failed try noted; a problem noting it is logged, never taken for the try's own failure. */
const note = (meetingId: string, url: string, f: Failure & { cause: AttendanceCause }) => noteFailure(meetingId, url, f).catch((e) => console.warn('[teams-attendance] could not note the failure', meetingId, e));

async function fillFromTeams(meetingId: string, by: Who, opts: { onlyIfNotDone?: boolean }): Promise<AttendanceResult> {
  const meeting = await prisma.meeting.findUnique({
    where: { id: meetingId },
    select: { id: true, sourceUrl: true, review: true, approval: true, occurredAt: true, companyId: true, companyName: true, createdById: true, bookedById: true, teamsAttendanceAt: true, teamsAttendanceUrl: true, teamsAttendanceProblem: true, teamsAttendanceSkip: true, attendees: { select: { userId: true, personId: true, email: true, name: true, prospect: true } } },
  });
  if (!meeting || meeting.review === 'DISMISSED') return { ok: false, why: 'Meeting not found.' };
  if (meeting.approval === 'DECLINED') return { ok: false, why: 'This meeting was declined. Add it back before changing who was there.' };
  if (!needsPlayer(meeting.sourceUrl)) return { ok: false, why: 'Only a Teams recording in SharePoint or OneDrive leads to a Teams attendance list.' };
  if (opts.onlyIfNotDone && meeting.teamsAttendanceAt && meeting.teamsAttendanceUrl === meeting.sourceUrl) return { ok: true, added: [], listed: 0 };

  const got = await lookUp(meeting, by);
  if ('why' in got) {
    // Not allowed to ask, or throttled, is not an ask: the worker's next pass asks again.
    if (got.asked && got.cause) await note(meetingId, meeting.sourceUrl, { ...got, cause: got.cause });
    return { ok: false, why: got.why };
  }

  const listed = got.records.filter((r) => !isNotetaker(r));
  // A list naming nobody Cadence can add is not Who was there: it counts as a failed try.
  if (!listed.length) {
    const why = 'Teams\' attendance list for this call names nobody Cadence can add.';
    await note(meetingId, meeting.sourceUrl, { cause: 'empty', why, asked: true, organizers: [], widened: false, match: [] });
    return { ok: false, why };
  }
  let rows = await peopleOnList(listed, meeting.createdById);
  // People the form showed from this list and whoever saved it took off stay off (teamsAttendanceSkip):
  // only the meeting's button, asked on purpose, adds them back.
  const skip = opts.onlyIfNotDone ? skipped(meeting.teamsAttendanceSkip, meeting.sourceUrl) : null;
  if (skip) rows = rows.filter((a) => !(a.userId && skip.userIds.has(a.userId)) && !(a.personId && skip.personIds.has(a.personId)));

  type Who = { userId: string | null; personId: string | null; email: string | null; name: string | null };
  const missing = (have: Who[]) => {
    const users = new Set(have.flatMap((a) => (a.userId ? [a.userId] : [])));
    const people = new Set(have.flatMap((a) => (a.personId ? [a.personId] : [])));
    const emails = new Set(have.map((a) => lower(a.email)).filter(Boolean));
    const names = new Set(have.map((a) => lower(a.name)).filter(Boolean));
    // Someone on the meeting by name only (typed in, or an import's guest) is the same person whatever address Teams gives.
    const nameOnly = new Set(have.flatMap((a) => (!a.email && !a.userId && !a.personId && a.name ? [lower(a.name)] : [])));
    return (a: Who & { teamsEmail?: string | null }) =>
      !(a.userId && users.has(a.userId)) && !(a.personId && people.has(a.personId)) && !(a.email && emails.has(lower(a.email))) && !(a.teamsEmail && emails.has(lower(a.teamsEmail)))
      && !(a.name && nameOnly.has(lower(a.name))) && !(!a.email && !a.personId && !a.userId && a.name && names.has(lower(a.name)));
  };
  rows = rows.filter(missing(meeting.attendees));
  // Each person once, also when Teams lists someone twice: under two addresses, or with and without one.
  // Those with an address come first, so a name-only row of the same name is the one left out.
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  rows = [...rows.filter((a) => a.email || a.userId || a.personId), ...rows.filter((a) => !a.email && !a.userId && !a.personId)].filter((a) => {
    const keys = [a.userId && `u:${a.userId}`, a.personId && `p:${a.personId}`, a.email && `e:${lower(a.email)}`].filter((k): k is string => Boolean(k));
    if (!keys.length && seenNames.has(lower(a.name))) return false;
    if (!keys.length) keys.push(`n:${lower(a.name)}`);
    if (keys.some((k) => seen.has(k))) return false;
    keys.forEach((k) => seen.add(k));
    if (a.name) seenNames.add(lower(a.name));
    return true;
  });

  const had = meeting.attendees.flatMap((a) => (a.prospect && a.personId ? [a.personId] : []));
  // The meeting's account is the one its prospects share (account.ts), worked out again from them
  // every ten minutes. A meeting that has an account keeps it: someone in the CRM who would change or
  // clear it (another firm, or no firm known while the meeting has no prospect to vouch for it) joins
  // as a person in the CRM, not a prospect. A meeting without one takes every prospect Teams shows.
  if (rows.some((a) => a.prospect) && (meeting.companyId || meeting.companyName)) {
    const ids = [...had, ...rows.flatMap((a) => (a.prospect ? [a.personId!] : []))];
    const firms = new Map((await prisma.personCache.findMany({ where: { id: { in: ids } }, select: { id: true, companyId: true, companyName: true } })).map((p) => [p.id, p]));
    const firmOf = (id: string) => firms.get(id) ?? { companyId: null, companyName: null };
    const kept = had.map(firmOf);
    const keepsAccount = (with_: { companyId: string | null; companyName: string | null }[]) => {
      const next = accountOf(with_);
      return meeting.companyId ? next.companyId === meeting.companyId : !next.companyId && lower(next.name) === lower(meeting.companyName);
    };
    const taken = new Set<string>();
    for (const a of rows) {
      if (!a.prospect || !keepsAccount([...kept, firmOf(a.personId!)])) continue;
      kept.push(firmOf(a.personId!));
      taken.add(a.personId!);
    }
    rows = rows.map((a) => (a.prospect && !taken.has(a.personId!) ? { ...a, prospect: false } : a));
  }
  const newProspects = rows.flatMap((a) => (a.prospect ? [a.personId!] : []));
  // Prospects that would make this meeting the twin of a declined one come in as people, not prospects.
  if (newProspects.length && (await declinedTwin([...had, ...newProspects], meeting.occurredAt, meeting.id))) rows = rows.map((a) => ({ ...a, prospect: false }));
  const prospects = rows.flatMap((a) => (a.prospect ? [a.personId!] : []));
  // A meeting with no account yet gets its prospects' company; one it has stays.
  const company = !meeting.companyId && !meeting.companyName && prospects.length ? await meetingCompany([...had, ...prospects]) : null;

  const now = new Date();
  const added = await prisma.$transaction(async (tx) => {
    // Only for the recording it was read for, and never into a meeting declined or removed meanwhile.
    const held = await tx.meeting.updateMany({
      where: { id: meetingId, sourceUrl: meeting.sourceUrl, review: { not: 'DISMISSED' }, OR: [{ approval: null }, { approval: { not: 'DECLINED' } }] },
      data: { teamsAttendanceAt: now, teamsAttendanceUrl: meeting.sourceUrl, teamsAttendanceTriedAt: now, teamsAttendanceTries: 0, teamsAttendanceProblem: Prisma.DbNull },
    });
    if (!held.count) return null;
    // Only into a meeting still without an account: one an edit set meanwhile stays.
    if (company?.id || company?.name) await tx.meeting.updateMany({ where: { id: meetingId, companyId: null, companyName: null }, data: { companyId: company.id, companyName: company.name } });
    // Who is on it now: an edit saved since the read is kept, and nobody is added twice. (The update
    // above holds the meeting's row, so an edit saving Who was there waits for this, or this for it.)
    const fresh = rows.filter(missing(await tx.meetingAttendee.findMany({ where: { meetingId }, select: { userId: true, personId: true, email: true, name: true } })));
    if (fresh.length) {
      await tx.meetingAttendee.createMany({ data: fresh.map((a) => ({ meetingId, name: a.name, email: a.email, personId: a.personId, userId: a.userId, external: a.external, host: a.host, prospect: a.prospect })), skipDuplicates: true });
      await logAudit({ entityType: 'meeting', entityId: meetingId, action: 'teams_attendees_added', actor: actorOf(by), details: { listed: listed.length, added: fresh.length, team: fresh.filter((a) => a.userId).length, prospects: fresh.filter((a) => a.prospect).length, guests: fresh.filter((a) => !a.userId && !a.prospect).length, names: fresh.map((a) => a.name ?? a.email ?? '') } }, tx);
    }
    return fresh;
  });
  if (!added) return { ok: false, why: 'The meeting changed while Teams was asked. Try again.' };
  // A ticket raised for this meeting is answered: the list is in.
  await closeMeetingTickets(meetingId, added.length ? `Filled in from Teams: ${added.map((a) => a.name ?? a.email ?? 'someone').join(', ')}.`.slice(0, 1000) : 'Cadence read the Teams attendance list: everyone on it was already on the meeting.', now);
  if (added.length) {
    // New prospects are numbered with their other meetings, and Twenty hears of every meeting that moved.
    const changed = await renumberProspects(added.flatMap((a) => (a.prospect && a.personId ? [a.personId] : [])));
    for (const id of new Set([meetingId, ...changed])) await pushMeetingToCrm(id);
  }
  return { ok: true, added: added.map((a) => a.name ?? a.email ?? 'Someone'), listed: listed.length };
}

/** A recording link whose list was added already. */
const done = (m: { sourceUrl: string; teamsAttendanceAt: Date | null; teamsAttendanceUrl: string | null }) => Boolean(m.teamsAttendanceAt && m.teamsAttendanceUrl === m.sourceUrl);

/**
 * The worker's hourly pass: meetings of the last thirty days with a Teams recording whose list was
 * not added yet. Never asked: at once. Then every six hours for the first two days (a list is
 * usually ready minutes after the call), then once a day. Older meetings: the meeting's button.
 * Null while Microsoft does not let Cadence ask.
 */
export async function backfillTeamsAttendance(now = new Date()): Promise<number | null> {
  // Not for one meeting but for all: one ticket once it lasts, closed when Microsoft answers again
  // (teams-attendance-tickets.ts). Meeting tickets with nothing left to do close.
  const down = await teamsDown();
  await teamsDownTicket(down, now);
  await closeGoneMeetingTickets(needsPlayer, now);
  if (!(await attendanceToken())) return null;
  const meetings = await prisma.meeting.findMany({
    where: { review: 'APPROVED', provider: 'SHAREPOINT', sourceUrl: { contains: '.sharepoint.com', mode: 'insensitive' }, occurredAt: { gte: new Date(now.getTime() - 30 * 24 * HOUR) }, OR: [{ approval: null }, { approval: { not: 'DECLINED' } }] },
    orderBy: { occurredAt: 'desc' }, take: 500,
    select: { id: true, sourceUrl: true, occurredAt: true, teamsAttendanceAt: true, teamsAttendanceUrl: true, teamsAttendanceTriedAt: true },
  });
  const due = meetings.filter((m) => {
    if (done(m) || !needsPlayer(m.sourceUrl)) return false;
    const tried = m.teamsAttendanceTriedAt?.getTime();
    if (tried === undefined) return true;
    const recent = m.occurredAt.getTime() >= now.getTime() - 2 * 24 * HOUR;
    return now.getTime() - tried >= (recent ? 6 : 24) * HOUR;
  }).slice(0, 25);
  // A refusal for every meeting stands until Microsoft answers one: with no meeting due, one waiting
  // meeting is asked anyway, so the Teams-wide ticket can close once it works.
  if (down && !due.length) {
    const probe = meetings.find((m) => !done(m) && needsPlayer(m.sourceUrl));
    if (probe) due.push(probe);
  }
  let filled = 0;
  for (const m of due) {
    // S16: Microsoft asked Cadence to slow down; the rest wait for the next pass.
    if (graphThrottled()) break;
    // Refused for every list a moment ago: the rest keep their turn for the next pass.
    if (!(await attendanceToken())) break;
    try {
      const r = await addTeamsAttendees(m.id, null, { onlyIfNotDone: true });
      if (r.ok && r.added.length) filled++;
    } catch (error) {
      // One meeting's failure is not every meeting's: it is marked, so the others keep their turn.
      console.warn('[teams-attendance] meeting failed', m.id, error);
      await prisma.meeting.updateMany({ where: { id: m.id }, data: { teamsAttendanceTriedAt: new Date() } }).catch(() => null);
    }
  }
  return filled;
}
