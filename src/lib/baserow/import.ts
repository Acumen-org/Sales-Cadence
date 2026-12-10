import type { BaserowMeetingRow, Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit } from '../audit';
import { addDays, formatLocalDate, startOfLocalDay, toLocalDate, type LocalDate } from '../dates';
import { issueText } from '../form-errors';
import { externalPeopleWhere } from '../internal-organizations';
import { getSettings, type BaserowSettings } from '../settings';
import { workspaceTimezone } from '../workspace';
import { microsoftConfig } from '../auth/microsoft';
import { DECLINED_WHERE } from '../meetings/approval';
import { addToMeeting, additionWords, createMeeting, deleteMeetingBy, MeetingSchema, type MeetingAdditions, type MeetingFields } from '../meetings/create';
import { linkKey, linkNeedle } from '../meetings/link-key';
import { extractRecordingUrl, parseMeetingLink } from '../meetings/providers';
import { currentToken, mayReadFiles } from '../meetings/sharepoint-player';
import { checkSourceLink } from '../meetings/library';
import { isRecapLink, parseRecapLink, recapRecording, type RecapIds } from '../meetings/teams-recap';
import { cleanBaserowUrl, listFields, listRows, rowGone, type BaserowConnection, type Failed } from './client';
import { matchBooker, matchTeam, ownerAsBooker, type TeamUser } from './match';
import { FIELDS, ROW_ID_FIELD, parseRow, type FieldKey, type ListedPerson, type ParsedRow } from './parse';
import { REASONS, joinReasons, personWords, problem, type Problem } from './reasons';
import { BASEROW_ACTOR, closeSettledRowTickets, closeTicketsWhenOff, connectionTicket, rowTicket } from './tickets';

/*
 * Meetings from Baserow (owner, 2 Dec 2026). An n8n workflow makes a row in a Baserow table when a
 * meeting is booked, and fills the same row in after the post-meeting form. So a new row is not a
 * meeting yet: every five minutes the worker reads the rows above the starting point and makes a
 * meeting from one only once every field the meeting form needs resolves. Until then the row waits,
 * with the reason in plain words (Settings > Meetings and email), and is read again at the next pass.
 *
 *   WAITING    not ready, or something is wrong on it; read again for 30 days, then SKIPPED
 *   IMPORTED   a meeting was made, through the same writer as the form (meetings/create.ts)
 *   DUPLICATE  Cadence had the meeting already (same recording, or same prospects and day)
 *   SKIPPED    it did not happen, it waited 30 days, or "Start from now" set it aside
 *
 * The whole pass is off until an admin turns it on, and rows at or below the starting point (the
 * table's highest row id at that moment) are never imported.
 */

export { BASEROW_ACTOR };
export const BASEROW_STATUS_KEY = 'baserowImportStatus';
export const WAIT_DAYS = 30;
/** Meetings made in one pass; the rest wait five minutes, so a backlog never holds up the worker. */
const MAX_IMPORTS = 10;
/** How long a row made into a meeting is watched for being deleted in Baserow (owner, 9 Dec 2026). */
export const WATCH_DAYS = 30;
/** Rows found deleted in one pass; more wait for the next passes, five minutes apart. */
const MAX_DELETES = 10;

export type FieldCheck = { at: string; found: string[]; missing: string[]; rowIdField: boolean };
export type PassStats = { read: number; imported: number; duplicates: number; skipped: number; held: number; waiting: number };
/** What Settings shows of the connection: the last pass, its error, and the last field check. */
export type BaserowStatus = { at: string | null; error: string | null; /** Since when the passes have failed; null while it works. */ errorSince: string | null; stats: PassStats | null; fields: FieldCheck | null };

export async function baserowStatus(): Promise<BaserowStatus> {
  const row = await prisma.setting.findUnique({ where: { key: BASEROW_STATUS_KEY } });
  const v = (row?.value ?? {}) as Partial<BaserowStatus>;
  return { at: v.at ?? null, error: v.error ?? null, errorSince: v.errorSince ?? null, stats: v.stats ?? null, fields: v.fields ?? null };
}

export async function saveBaserowStatus(patch: Partial<BaserowStatus>): Promise<BaserowStatus> {
  const value = { ...(await baserowStatus()), ...patch };
  await prisma.setting.upsert({ where: { key: BASEROW_STATUS_KEY }, create: { key: BASEROW_STATUS_KEY, value }, update: { value } });
  return value;
}

/** The connection as saved, or null until the address, the table and the token are all there. */
export function connectionOf(s: Pick<BaserowSettings, 'baseUrl' | 'tableId' | 'token'>): BaserowConnection | null {
  const baseUrl = cleanBaserowUrl(s.baseUrl);
  return baseUrl && s.tableId && s.token ? { baseUrl, tableId: s.tableId, token: s.token } : null;
}

const fieldKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');

export type TableCheck = { ok: true; fields: FieldCheck; names: Partial<Record<FieldKey, string>>; rowIdFieldId: number | null } | Failed;

/** Ask Baserow for the table's fields: which of the eight mapped ones are there, and the row id field. */
export async function checkTable(c: BaserowConnection, fetchImpl: typeof fetch = fetch, now = new Date()): Promise<TableCheck> {
  const listed = await listFields(c, fetchImpl);
  if (!listed.ok) return listed;
  const byKey = new Map(listed.fields.map((f) => [fieldKey(f.name), f]));
  const names: Partial<Record<FieldKey, string>> = {};
  const found: string[] = [];
  const missing: string[] = [];
  for (const [key, name] of Object.entries(FIELDS) as [FieldKey, string][]) {
    const field = byKey.get(fieldKey(name));
    if (field) { names[key] = field.name; found.push(name); } else missing.push(name);
  }
  const rowId = byKey.get(fieldKey(ROW_ID_FIELD));
  return { ok: true, fields: { at: now.toISOString(), found, missing, rowIdField: Boolean(rowId) }, names, rowIdFieldId: rowId?.id ?? null };
}

export const missingFieldsError = (missing: string[]) => `The Baserow table has no field named ${missing.map((m) => `"${m}"`).join(', ')}. Nothing is imported until ${missing.length === 1 ? 'it is' : 'they are'} there.`;

/** The table's highest row id, at least `above` (row ids only grow, so nothing new sits below it). */
export async function highestRowId(c: BaserowConnection, rowIdFieldId: number | null, above = 0, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; id: number } | Failed> {
  const listed = await listRows(c, { above, rowIdFieldId }, fetchImpl);
  if (!listed.ok) return listed;
  return { ok: true, id: listed.rows.reduce((top, r) => Math.max(top, r.id), above) };
}

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

type Ready = {
  fields: MeetingFields; teamIds: string[]; prospectIds: string[]; guests: ListedPerson[]; lookedUp: (RecapIds & { name: string }) | null;
  /** Who "Booked By" named, when the booker was taken from the prospect's owner in the CRM instead. */
  scheduledBy: string | null;
};
export type Decision =
  | { status: 'WAITING'; reason: string; /** Something Biz Ops should put right (a ticket); false for what clears by itself. */ problem: boolean; problems: Problem[] }
  | { status: 'SKIPPED'; reason: string }
  | { status: 'DUPLICATE'; reason: string; meetingId: string }
  /** Cadence has the meeting, and the row brings something it lacks (owner, 9 Dec 2026: "then merge"). */
  | { status: 'MERGE'; meetingId: string; add: MeetingAdditions; lookedUp: Ready['lookedUp'] }
  | { status: 'READY'; ready: Ready };

type GraphAccess = { token: string } | { wait: Problem; problem: boolean };
export type PassContext = {
  users: TeamUser[];
  /** The form's "outside the team" rule for prospects (externalPeopleWhere). */
  notTeam: Prisma.PersonCacheWhereInput;
  /** Asked once a pass, and only when a row needs Microsoft. */
  graph: () => Promise<GraphAccess>;
  /** The workspace's today: a meeting dated after it has not happened yet. */
  today: LocalDate;
};

const NETWORK = /fetch failed|timeout|timed out|abort|ECONN|ENOTFOUND|EAI_AGAIN|network|socket/i;

export async function passContext(now = new Date()): Promise<PassContext> {
  const [users, notTeam] = await Promise.all([
    prisma.user.findMany({ where: { active: true }, select: { id: true, name: true, email: true, aliases: true, role: true, twentyMemberId: true } }),
    externalPeopleWhere({ keepBlocked: true }),
  ]);
  let access: Promise<GraphAccess> | null = null;
  const graph = () => (access ??= (async (): Promise<GraphAccess> => {
    const c = await microsoftConfig();
    if (!c) return { wait: problem('microsoftNotSetUp'), problem: true };
    const token = await currentToken(c);
    // A token Microsoft could not be reached for is asked for again; one it refused is a problem.
    if ('error' in token) return NETWORK.test(token.error) ? { wait: problem('microsoftBusy'), problem: false } : { wait: problem('microsoftNoToken', token.error), problem: true };
    if (!mayReadFiles(token.roles)) return { wait: problem('microsoftNoPermission'), problem: true };
    return { token: token.value };
  })());
  return { users, notTeam, graph, today: toLocalDate(now, workspaceTimezone()) };
}

/** Each listed attendee as a CRM person outside the team, by email; or why not. */
async function matchProspects(listed: ListedPerson[], ctx: PassContext): Promise<{ ids: string[]; problems: Problem[] }> {
  if (!listed.length) return { ids: [], problems: [problem('noProspects')] };
  const emails = listed.flatMap((p) => (p.email ? [p.email] : []));
  // By any address the CRM holds for them, as mail is matched: the main one or an additional one.
  const people = emails.length ? await prisma.personCache.findMany({ where: { deletedAt: null, OR: [{ email: { in: emails, mode: 'insensitive' } }, { emailNorm: { in: emails } }, { additionalEmailsNorm: { hasSome: emails } }] }, select: { id: true, email: true, emailNorm: true, additionalEmailsNorm: true } }) : [];
  const outside = new Set(people.length ? (await prisma.personCache.findMany({ where: { AND: [{ id: { in: people.map((p) => p.id) } }, ctx.notTeam] }, select: { id: true } })).map((p) => p.id) : []);
  const ids: string[] = [];
  const problems: Problem[] = [];
  for (const p of listed) {
    const who = personWords(p);
    if (!p.email) { problems.push(problem('prospectNoEmail', who)); continue; }
    const hits = people.filter((x) => x.email?.trim().toLowerCase() === p.email || x.emailNorm === p.email || x.additionalEmailsNorm.includes(p.email!));
    if (!hits.length) { problems.push(problem('prospectNotInCrm', who)); continue; }
    const prospects = hits.filter((h) => outside.has(h.id));
    if (!prospects.length) problems.push(problem('prospectInternal', who));
    else if (prospects.length > 1) problems.push(problem('prospectTwice', who, prospects.length));
    else if (!ids.includes(prospects[0].id)) ids.push(prospects[0].id);
  }
  return { ids, problems };
}

/** Removed from the calendar is not a meeting; declined is one Cadence was told not to keep. */
const LIVE: Prisma.MeetingWhereInput = { review: { not: 'DISMISSED' } };

/** A meeting Cadence already has with one of these prospects on this day; a declined one counts (declinedTwin). */
async function sameDayMeeting(prospectIds: string[], day: LocalDate): Promise<{ id: string; declined: boolean } | null> {
  const tz = workspaceTimezone();
  const where: Prisma.MeetingWhereInput = { occurredAt: { gte: startOfLocalDay(day, tz), lt: startOfLocalDay(addDays(day, 1), tz) }, attendees: { some: { prospect: true, personId: { in: prospectIds } } } };
  const live = await prisma.meeting.findFirst({ where: { AND: [where, LIVE] }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  if (live) return { id: live.id, declined: false };
  const declined = await prisma.meeting.findFirst({ where: { AND: [where, DECLINED_WHERE] }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  return declined ? { id: declined.id, declined: true } : null;
}

/** The parts of a link that name one file where the path alone does not (a player page, a watch page). */
const NAMING_PARAMS = ['id', 'v', 'uniqueid', 'sourcedoc'];
function sameRecording(a: string, b: string): boolean {
  const ka = linkKey(a), kb = linkKey(b);
  if (!ka || ka !== kb) return false;
  const params = (raw: string) => { const q = new URL(raw.trim()).searchParams; const lower = new Map([...q.entries()].map(([k, v]) => [k.toLowerCase(), v.toLowerCase()])); return NAMING_PARAMS.map((k) => lower.get(k) ?? '').join('|'); };
  try { return params(a) === params(b); } catch { return false; }
}

/**
 * A meeting Cadence already has with this recording: its link, or its copy in the library (as
 * inspectMeetingLinkAction looks), with its prospects, title and day.
 */
async function sameRecordingMeeting(url: string): Promise<{ id: string; title: string; occurredAt: Date; prospectIds: string[] } | null> {
  const needle = linkNeedle(url);
  if (!linkKey(url) || !needle) return null;
  const candidates = await prisma.meeting.findMany({
    where: { AND: [{ OR: [LIVE, DECLINED_WHERE] }, { OR: [{ sourceUrl: { contains: needle, mode: 'insensitive' } }, { libraryUrl: { contains: needle, mode: 'insensitive' } }] }] },
    orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, title: true, occurredAt: true, sourceUrl: true, libraryUrl: true, attendees: { where: { prospect: true }, select: { personId: true } } },
  });
  const m = candidates.find((c) => sameRecording(c.sourceUrl, url) || (c.libraryUrl ? sameRecording(c.libraryUrl, url) : false));
  return m ? { id: m.id, title: m.title, occurredAt: m.occurredAt, prospectIds: m.attendees.flatMap((a) => (a.personId ? [a.personId] : [])) } : null;
}

/** A link Microsoft keeps the file of: SharePoint, OneDrive for work, or OneDrive's short links. */
function isMicrosoftFile(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith('.sharepoint.com') || host === '1drv.ms' || host === 'onedrive.live.com';
  } catch {
    return false;
  }
}

/** A day as the reasons write it: "Wed, 9 Dec 2026". */
const dayWords = (day: LocalDate) => formatLocalDate(day, 'long');

type Link = { kind: 'empty' } | { kind: 'bad' } | { kind: 'recap'; ids: RecapIds } | { kind: 'url'; url: string };

/**
 * What "Recording Link" holds, before anyone is asked: a Teams recap link (Microsoft names its file),
 * a recording Cadence plays or links to, or something that is no recording (a join link, a workflow
 * address, a Teams page).
 */
export function classifyRecordingLink(raw: string): Link {
  const url = raw.trim() ? extractRecordingUrl(raw).trim() : '';
  if (!url) return { kind: 'empty' };
  if (url.length > 8192 || !/^https?:\/\/\S+$/i.test(url)) return { kind: 'bad' };
  // Before parseMeetingLink: it reads any teams.microsoft.com/l/meeting... link as a join link.
  const ids = parseRecapLink(url);
  if (ids) return { kind: 'recap', ids };
  if (isRecapLink(url)) return { kind: 'bad' };
  const link = parseMeetingLink(url);
  if (link.isJoinLink) return { kind: 'bad' };
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return { kind: 'bad' }; }
  const recording = link.provider === 'SHAREPOINT' || link.provider === 'FILE' || link.provider === 'ZOOM' || (link.provider === 'DRIVE' && Boolean(link.embedUrl))
    || (link.provider === 'OTHER' && Boolean(link.embedUrl || link.mediaUrl)) || host === '1drv.ms' || host === 'onedrive.live.com';
  return recording ? { kind: 'url', url } : { kind: 'bad' };
}

/**
 * Everything the meeting form would ask, answered from one row; or why the row waits. Microsoft is
 * asked last, and only when nothing else is wrong.
 */
export async function evaluateRow(row: ParsedRow, ctx: PassContext, graphFetch: typeof fetch = fetch): Promise<Decision> {
  const hold = (problems: Problem[]): Decision => ({ status: 'WAITING', reason: joinReasons(problems), problem: true, problems });
  if ('unknown' in row.outcome) return hold([problem('unknownOutcome', row.outcome.unknown)]);
  const outcome = row.outcome.outcome;
  if (outcome === 'did_not_happen') return { status: 'SKIPPED', reason: REASONS.didNotHappen };
  // The row was made at booking; the form fills the rest in later. Normal, not a problem.
  if (outcome === '') return { status: 'WAITING', reason: REASONS.formNotIn, problem: false, problems: [] };

  const problems: Problem[] = [];
  if (!row.title) problems.push(problem('noTitle'));
  if (!row.dateText) problems.push(problem('noDate'));
  else if (!row.day) problems.push(problem('badDate', row.dateText));
  // The post-meeting form is in for a meeting that has not happened: a test, or the wrong date (8 Dec 2026).
  else if (row.day > ctx.today) problems.push(problem('meetingAhead', dayWords(row.day)));
  const prospects = await matchProspects(row.attendees, ctx);
  // Biz Ops who set the meeting up is not its booker: the prospects' owner in the CRM is. Asked only
  // once every prospect is found, so a row held for a prospect is not also held for their owner.
  const named = matchBooker(row.bookedBy, ctx.users);
  let booker: TeamUser | null = null;
  if ('user' in named) booker = named.user;
  else if ('problem' in named) problems.push(named.problem);
  else if (prospects.ids.length && !prospects.problems.length) {
    const owners = await prisma.personCache.findMany({ where: { id: { in: prospects.ids } }, select: { ownerMemberId: true } });
    const owner = ownerAsBooker(named.scheduler, owners.map((p) => p.ownerMemberId), ctx.users);
    if ('user' in owner) booker = owner.user; else problems.push(owner.problem);
  }
  const team = matchTeam(row.team, ctx.users);
  if (!row.team.length) problems.push(problem('noTeam'));
  else if (!team.userIds.length) problems.push(problem('teamUnknown', row.team.map((p) => p.name || p.email || '')));
  problems.push(...prospects.problems);

  // Already in Cadence, whatever else the row lacks: same prospects, same day.
  if (row.day && prospects.ids.length && !prospects.problems.length) {
    const twin = await sameDayMeeting(prospects.ids, row.day);
    if (twin?.declined) return { status: 'DUPLICATE', meetingId: twin.id, reason: REASONS.duplicateDeclined };
    if (twin) return mergeInto(twin.id, row, row.day, team.userIds, prospects.ids, ctx, graphFetch);
  }

  if (!row.productsText) problems.push(problem('noProduct'));
  else if (!row.products.known.length) problems.push(problem('productUnknown', row.productsText));
  const notRecorded = outcome === 'no_recording';
  const link: Link = notRecorded ? { kind: 'empty' } : classifyRecordingLink(row.recordingLink);
  if (!notRecorded && link.kind === 'empty') problems.push(problem('noRecording'));
  if (link.kind === 'bad') problems.push(problem('notRecording'));
  // A booker left unknown always comes with a reason: a prospect's, or its own.
  if (problems.length || !booker || !row.day) return hold(problems);

  const recording = await recordingOf(row, link, row.day, prospects.ids, ctx, graphFetch, null);
  if ('status' in recording) return recording;
  const { sourceUrl, lookedUp } = recording;
  // The form's own validation, on the same fields.
  const parsed = MeetingSchema.safeParse({ title: row.title.slice(0, 200), sourceUrl, bookedById: booker.id, occurredAt: row.day, products: row.products.known, transcript: null, notRecorded });
  if (!parsed.success) return hold([problem('notSaved', issueText(parsed.error.issues))]);
  return { status: 'READY', ready: { fields: parsed.data, teamIds: team.userIds, prospectIds: prospects.ids, guests: team.guests, lookedUp, scheduledBy: 'scheduler' in named ? named.scheduler.name : null } };
}

const holdFor = (problems: Problem[]): Decision => ({ status: 'WAITING', reason: joinReasons(problems), problem: true, problems });
const busy = (reason: string): Decision => ({ status: 'WAITING', reason, problem: false, problems: [] });

/**
 * The recording a row names, checked with Microsoft: its address to keep, or why the row waits. Also
 * for a row merged into a meeting Cadence has (`twinId`): the recording on that meeting is no other's.
 */
async function recordingOf(row: ParsedRow, link: Link, day: LocalDate, prospectIds: string[], ctx: PassContext, graphFetch: typeof fetch, twinId: string | null): Promise<{ sourceUrl: string; lookedUp: Ready['lookedUp'] } | Decision> {
  const hold = holdFor;
  let sourceUrl = link.kind === 'url' ? link.url : '';
  let lookedUp: Ready['lookedUp'] = null;
  if (link.kind === 'recap') {
    const access = await ctx.graph();
    if ('wait' in access) return access.problem ? hold([access.wait]) : busy(access.wait.text);
    const answer = await recapRecording(link.ids, access.token, graphFetch);
    if (!answer) return busy(REASONS.microsoftBusy);
    if ('refused' in answer) return hold([problem('microsoftRefused', answer.refused)]);
    if ('gone' in answer) return hold([problem('microsoftGone', answer.why, extractRecordingUrl(row.recordingLink).trim())]);
    if ('notRecording' in answer) return hold([problem('notRecording')]);
    // Recorded on another day than the meeting: another meeting's recording (production, 8 Dec 2026: a
    // team meeting's recording of 7 Dec on prospect rows of 8 and 9 Dec). Meeting Date is written in
    // workspace time, and a meeting is never recorded before it happens; one that runs past midnight
    // makes its file the next day.
    const made = answer.recordedAt ? toLocalDate(answer.recordedAt, workspaceTimezone()) : null;
    if (made && (made < day || made > addDays(day, 1))) return hold([problem('recordingOtherDay', answer.name, dayWords(made), dayWords(day))]);
    sourceUrl = answer.webUrl;
    lookedUp = { ...link.ids, name: answer.name };
  }
  if (link.kind === 'url' && isMicrosoftFile(link.url)) {
    // A SharePoint or OneDrive link is asked of Microsoft too, as the library copy will ask it: a link
    // to no file (cut short in Baserow, 9 Dec 2026) or to another day's recording is held, not made a
    // meeting whose recording never plays. Microsoft not set up or refusing: the meeting is made as
    // before, with its link; not answering: asked again at the next pass.
    const access = await ctx.graph();
    if ('token' in access) {
      const found = await checkSourceLink(link.url, access.token, graphFetch);
      if (!found) return busy(REASONS.microsoftBusy);
      if ('notFound' in found) return hold([problem('linkNotFound', found.notFound, link.url)]);
      if ('name' in found && found.createdAt) {
        const made = toLocalDate(found.createdAt, workspaceTimezone());
        if (made < day || made > addDays(day, 1)) return hold([problem('recordingOtherDay', found.name, dayWords(made), dayWords(day))]);
      }
    }
  }
  if (sourceUrl) {
    // The same recording on a meeting with one of these prospects is that meeting; on one with only
    // others it is a recording put on the wrong row, which someone must look at.
    const other = await sameRecordingMeeting(sourceUrl);
    if (other && other.id !== twinId) {
      if (other.prospectIds.some((id) => prospectIds.includes(id))) return { status: 'DUPLICATE', meetingId: other.id, reason: REASONS.duplicateRecording };
      return hold([problem('recordingTaken', other.title, dayWords(toLocalDate(other.occurredAt, workspaceTimezone())))]);
    }
  }
  return { sourceUrl, lookedUp };
}

/**
 * A row for a meeting Cadence has (same prospects, same day). Owner, 9 Dec 2026: "If there is extra
 * info, then merge": what the row brings and the meeting lacks is added (its recording only when the
 * meeting has none, checked as a new meeting's is); nothing else on the meeting changes. A recording
 * that needs putting right holds the row with a ticket, as for a new meeting; with nothing to add it
 * is a plain duplicate, as before.
 */
async function mergeInto(meetingId: string, row: ParsedRow, day: LocalDate, teamIds: string[], prospectIds: string[], ctx: PassContext, graphFetch: typeof fetch): Promise<Decision> {
  const plain: Decision = { status: 'DUPLICATE', meetingId, reason: REASONS.duplicateDay };
  const m = await prisma.meeting.findUnique({ where: { id: meetingId }, select: { sourceUrl: true, products: true, attendees: { select: { userId: true, personId: true, prospect: true } } } });
  if (!m) return plain;
  const team = new Set(m.attendees.flatMap((a) => (a.userId && !a.prospect ? [a.userId] : [])));
  const prospects = new Set(m.attendees.flatMap((a) => (a.prospect && a.personId ? [a.personId] : [])));
  const add: MeetingAdditions = {
    sourceUrl: '',
    teamIds: teamIds.filter((id) => !team.has(id)),
    prospectIds: prospectIds.filter((id) => !prospects.has(id)),
    products: row.products.known.filter((p) => !m.products.includes(p)),
  };
  let lookedUp: Ready['lookedUp'] = null;
  if (!m.sourceUrl.trim() && 'outcome' in row.outcome && row.outcome.outcome === 'recording_available') {
    const link = classifyRecordingLink(row.recordingLink);
    if (link.kind === 'bad') return holdFor([problem('notRecording')]);
    if (link.kind !== 'empty') {
      const found = await recordingOf(row, link, day, prospectIds, ctx, graphFetch, meetingId);
      if ('status' in found) return found;
      add.sourceUrl = found.sourceUrl;
      lookedUp = found.lookedUp;
    }
  }
  if (!add.sourceUrl && !add.teamIds.length && !add.prospectIds.length && !add.products.length) return plain;
  return { status: 'MERGE', meetingId, add, lookedUp };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

export type PassResult = PassStats & { ran: boolean; error: string | null; /** Something to log: a row moved, or the error changed. */ changed: boolean };

class AlreadyTaken extends Error {}

/**
 * One pass over the table. Never throws for what Baserow does (a timeout, a refused token, a missing
 * table): that is the connection's last error, and a ticket once it lasts (baserow/tickets.ts). A row
 * held for something to put right has its own ticket. Switched off, it reads nothing and closes them.
 */
export async function runBaserowImport(opts: { now?: Date; fetchImpl?: typeof fetch; graphFetch?: typeof fetch; maxImports?: number } = {}): Promise<PassResult> {
  const now = opts.now ?? new Date();
  const stats: PassStats = { read: 0, imported: 0, duplicates: 0, skipped: 0, held: 0, waiting: 0 };
  const settings = (await getSettings()).baserow;
  if (!settings.enabled) {
    await closeTicketsWhenOff(now);
    return { ...stats, ran: false, error: null, changed: false };
  }
  const before = await baserowStatus();
  const finish = async (error: string | null, fields?: FieldCheck): Promise<PassResult> => {
    // Since when it has not worked: a ticket is raised only for a failure that lasts.
    const errorSince = error ? (before.error && before.errorSince ? before.errorSince : now.toISOString()) : null;
    await saveBaserowStatus({ at: now.toISOString(), error, errorSince, stats, ...(fields ? { fields } : {}) });
    await connectionTicket({ error, since: errorSince }, now);
    return { ...stats, ran: true, error, changed: Boolean(stats.imported || stats.duplicates || stats.skipped || stats.held || error !== before.error) };
  };
  const c = connectionOf(settings);
  if (!c) return finish('The Baserow address, table or token is missing. Save them in Settings > Meetings and email.');
  // Fails closed: with no starting point, nothing is imported (0 is a starting point: an empty table).
  if (settings.watermark === null) return finish('No starting point is saved. Press "Start from now" in Settings > Meetings and email.');
  const tableId = c.tableId;
  const watermark = settings.watermark;

  const check = await checkTable(c, opts.fetchImpl, now);
  if (!check.ok) return finish(check.error);
  if (check.fields.missing.length) return finish(missingFieldsError(check.fields.missing), check.fields);

  // From just below the lowest row still waiting, or past everything seen; never below the starting point.
  // Also from the lowest row made into a meeting in the last WATCH_DAYS, so a row deleted in Baserow
  // since is noticed and its meeting deleted (owner, 9 Dec 2026).
  const watchFrom = new Date(now.getTime() - WATCH_DAYS * 86_400_000);
  const [lowestWaiting, highestSeen, lowestWatched] = await Promise.all([
    prisma.baserowMeetingRow.aggregate({ where: { tableId, status: 'WAITING' }, _min: { rowId: true } }),
    prisma.baserowMeetingRow.aggregate({ where: { tableId }, _max: { rowId: true } }),
    // From when it became a meeting: the row itself is made at booking, weeks before.
    prisma.baserowMeetingRow.aggregate({ where: { tableId, status: 'IMPORTED', meeting: { is: { createdAt: { gte: watchFrom } } } }, _min: { rowId: true } }),
  ]);
  const from = Math.min(
    lowestWaiting._min.rowId !== null ? lowestWaiting._min.rowId - 1 : highestSeen._max.rowId ?? 0,
    lowestWatched._min.rowId !== null ? lowestWatched._min.rowId - 1 : Number.MAX_SAFE_INTEGER,
  );
  const above = Math.max(watermark, from);
  const listed = await listRows(c, { above, rowIdFieldId: check.rowIdFieldId }, opts.fetchImpl);
  if (!listed.ok) return finish(listed.error, check.fields);
  const rows = listed.rows.filter((r) => r.id > watermark);
  stats.read = rows.length;

  await prisma.baserowMeetingRow.createMany({ data: rows.map((r) => ({ tableId, rowId: r.id, firstSeenAt: now, lastCheckedAt: now })), skipDuplicates: true });
  const states = new Map((await prisma.baserowMeetingRow.findMany({ where: { tableId, rowId: { in: rows.map((r) => r.id) } }, include: { ticket: { select: { id: true, open: true, note: true, details: true } } } })).map((s) => [s.rowId, s]));
  const expiry = new Date(now.getTime() - WAIT_DAYS * 86_400_000);
  const ctx = await passContext(now);
  let rowError: string | null = null;
  const maxImports = opts.maxImports ?? MAX_IMPORTS;

  for (const raw of rows) {
    const state = states.get(raw.id);
    if (!state || state.status !== 'WAITING') continue;
    if (stats.imported >= maxImports) break;
    const row = parseRow(raw, check.names);
    const title = row.title ? row.title.slice(0, 200) : null;
    // Whatever is written, only onto a row still waiting: another pass may have settled it meanwhile.
    const still = { tableId, rowId: row.id, status: 'WAITING' as const };
    try {
      let decision = await evaluateRow(row, ctx, opts.graphFetch);
      if (decision.status === 'MERGE') {
        const { meetingId, lookedUp } = decision;
        const merged = await addToMeeting(meetingId, decision.add, { system: BASEROW_ACTOR, details: { baserowRowId: row.id, baserowTableId: tableId, mergedFromRow: true } });
        if (merged.ok) {
          const words = additionWords(merged.added, { team: new Map(ctx.users.map((u) => [u.id, u.name])) });
          if (lookedUp && merged.added.sourceUrl) await logAudit({ entityType: 'meeting', entityId: meetingId, action: 'recording_looked_up', actor: BASEROW_ACTOR, details: { driveId: lookedUp.driveId, title: lookedUp.name, baserowRowId: row.id } });
          decision = { status: 'DUPLICATE', meetingId, reason: words.length ? REASONS.merged(words) : REASONS.duplicateDay };
        } else {
          const why = problem('notSaved', merged.error);
          decision = { status: 'WAITING', reason: why.text, problem: true, problems: [why] };
        }
      }
      if (decision.status === 'READY') {
        const { ready } = decision;
        const saved = await createMeeting(
          ready.fields,
          { teamIds: ready.teamIds, prospectIds: ready.prospectIds, guests: ready.guests.map((g) => ({ name: g.name || g.email, email: g.email })) },
          // Where the booker came from, when Baserow named someone else: Activity shows both.
          { system: BASEROW_ACTOR, details: { baserowRowId: row.id, baserowTableId: tableId, ...(ready.scheduledBy ? { bookerFrom: 'CRM owner', baserowBookedBy: ready.scheduledBy } : {}) } },
          {
            // The row turns IMPORTED in the meeting's own transaction: a row never makes two meetings.
            withMeeting: async (tx, meeting) => {
              const claimed = await tx.baserowMeetingRow.updateMany({ where: { tableId, rowId: row.id, status: 'WAITING', meetingId: null }, data: { status: 'IMPORTED', meetingId: meeting.id, reason: null, problem: false, title, lastCheckedAt: now } });
              if (!claimed.count) throw new AlreadyTaken();
            },
          },
        ).catch((err) => { if (err instanceof AlreadyTaken) return null; throw err; });
        if (saved === null) continue;
        if (saved.ok) {
          stats.imported++;
          // S01: a recording looked up with Cadence's own Microsoft permission is logged with who asked.
          if (ready.lookedUp) await logAudit({ entityType: 'meeting', entityId: saved.meeting.id, action: 'recording_looked_up', actor: BASEROW_ACTOR, details: { driveId: ready.lookedUp.driveId, title: ready.lookedUp.name, baserowRowId: row.id } });
          continue;
        }
        const why = problem('notSaved', saved.error);
        decision = { status: 'WAITING', reason: why.text, problem: true, problems: [why] };
      }
      if (decision.status === 'WAITING' && state.firstSeenAt <= expiry) decision = { status: 'SKIPPED', reason: REASONS.expired(decision.reason) };
      if (decision.status === 'WAITING') {
        const { reason, problems } = decision;
        const held = decision.problem;
        if (held && (!state.problem || state.reason !== reason)) stats.held++;
        // Only a row still waiting: another pass may have settled it meanwhile.
        const kept = await prisma.baserowMeetingRow.updateMany({ where: still, data: { reason, problem: held, title, lastCheckedAt: now } });
        // Held for something to put right: Biz Ops get a ticket, opened once and kept up to date.
        if (kept.count && held) await rowTicket({ tableId, rowId: row.id, title, problems, cells: row.cells, current: state.ticket }, now);
        continue;
      }
      const settled = await prisma.baserowMeetingRow.updateMany({ where: still, data: { status: decision.status, reason: decision.reason, problem: false, title, lastCheckedAt: now, meetingId: decision.status === 'DUPLICATE' ? decision.meetingId : null } });
      if (!settled.count) continue;
      if (decision.status === 'DUPLICATE') stats.duplicates++; else stats.skipped++;
    } catch (err) {
      // One row's trouble (the database, the CRM) does not stop the others; it is read again next pass.
      rowError = `Row ${row.id} could not be worked through: ${err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err)}`;
    }
  }

  // Rows that waited 30 days, also those Baserow no longer returns (deleted there).
  const stale = await prisma.baserowMeetingRow.findMany({ where: { tableId, status: 'WAITING', firstSeenAt: { lte: expiry } }, select: { rowId: true, reason: true } });
  for (const s of stale) stats.skipped += (await prisma.baserowMeetingRow.updateMany({ where: { tableId, rowId: s.rowId, status: 'WAITING' }, data: { status: 'SKIPPED', reason: REASONS.expired(s.reason), problem: false } })).count;

  // Owner, 9 Dec 2026: "delete in baserow means delete in cadence too". A row read above `above` that
  // Baserow no longer lists is asked for by itself; only Baserow's own "row does not exist" counts.
  // A meeting made from it is deleted, unless another row for the same meeting (one that was resent
  // and merged into it) is still in Baserow: that row then stands for the meeting. One a row was only
  // linked to (already in Cadence) stays. Not sure of an answer: nothing is done until the next pass.
  const listedIds = rows.map((r) => r.id);
  const listedSet = new Set(listedIds);
  const unlisted = await prisma.baserowMeetingRow.findMany({ where: { tableId, rowId: { gt: above, notIn: listedIds }, status: { in: ['WAITING', 'IMPORTED'] } }, orderBy: { rowId: 'asc' }, take: MAX_DELETES, select: { rowId: true, status: true, meetingId: true } });
  for (const u of unlisted) {
    if ((await rowGone(c, u.rowId, opts.fetchImpl)) !== true) continue;
    let reason: string = REASONS.deleted;
    if (u.status === 'IMPORTED' && u.meetingId) {
      const others = await prisma.baserowMeetingRow.findMany({ where: { tableId, meetingId: u.meetingId, rowId: { not: u.rowId }, status: { in: ['IMPORTED', 'DUPLICATE'] } }, orderBy: { rowId: 'asc' }, select: { rowId: true } });
      let heir: number | null = null;
      let unsure = false;
      for (const o of others) {
        const gone = listedSet.has(o.rowId) ? false : await rowGone(c, o.rowId, opts.fetchImpl);
        if (gone === false) { heir = o.rowId; break; }
        if (gone === null) unsure = true;
      }
      if (heir === null && unsure) continue;
      if (heir !== null) {
        // The row still there takes the meeting over: deleting that one deletes the meeting.
        await prisma.baserowMeetingRow.updateMany({ where: { tableId, rowId: heir, meetingId: u.meetingId }, data: { status: 'IMPORTED', reason: null, problem: false, lastCheckedAt: now } });
        reason = REASONS.deletedMeetingKept(heir);
      } else if (await deleteMeetingBy(u.meetingId, { system: BASEROW_ACTOR, details: { baserowRowId: u.rowId, baserowTableId: tableId, deletedInBaserow: true } })) {
        reason = REASONS.deletedWithMeeting;
      }
    }
    stats.skipped += (await prisma.baserowMeetingRow.updateMany({ where: { tableId, rowId: u.rowId, status: u.status }, data: { status: 'SKIPPED', reason, problem: false, meetingId: null, lastCheckedAt: now } })).count;
  }

  // Every row that is no longer held, however it got there, has its ticket closed with what became of it.
  await closeSettledRowTickets(now);
  stats.waiting = await prisma.baserowMeetingRow.count({ where: { tableId, status: 'WAITING' } });
  return finish(rowError, check.fields);
}

// ---------------------------------------------------------------------------
// For Settings
// ---------------------------------------------------------------------------

export type RowLine = Pick<BaserowMeetingRow, 'rowId' | 'status' | 'reason' | 'problem' | 'title' | 'meetingId' | 'firstSeenAt' | 'lastCheckedAt'> & { meetingTitle: string | null };
export type BaserowOverview = {
  status: BaserowStatus;
  counts: { waitingForForm: number; held: number; imported: number; duplicates: number; skipped: number };
  /** Open tickets Biz Ops work: one per held row, and the connection's, if open. */
  tickets: { rows: number; connectionId: string | null };
  /** The latest rows dealt with: added, already in Cadence, or skipped. */
  done: RowLine[];
};

/**
 * What the Settings card shows, from Cadence's own tables: Baserow is not asked. What is wrong is on
 * tickets (owner, 8 Dec 2026), so the card has counts and where things stand, not the reasons.
 */
export async function baserowOverview(tableId: number | null): Promise<BaserowOverview> {
  const status = await baserowStatus();
  const connection = await prisma.ticket.findFirst({ where: { kind: 'BASEROW_CONNECTION', open: true }, select: { id: true } });
  const rowTickets = await prisma.ticket.count({ where: { kind: 'BASEROW_ROW', open: true } });
  const tickets = { rows: rowTickets, connectionId: connection?.id ?? null };
  if (!tableId) return { status, counts: { waitingForForm: 0, held: 0, imported: 0, duplicates: 0, skipped: 0 }, tickets, done: [] };
  const select = { rowId: true, status: true, reason: true, problem: true, title: true, meetingId: true, firstSeenAt: true, lastCheckedAt: true, meeting: { select: { title: true } } } as const;
  const [groups, problems, done] = await Promise.all([
    prisma.baserowMeetingRow.groupBy({ by: ['status'], where: { tableId }, _count: { _all: true } }),
    prisma.baserowMeetingRow.count({ where: { tableId, status: 'WAITING', problem: true } }),
    prisma.baserowMeetingRow.findMany({ where: { tableId, status: { not: 'WAITING' } }, orderBy: [{ lastCheckedAt: 'desc' }, { rowId: 'desc' }], take: 50, select }),
  ]);
  const count = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
  const line = ({ meeting, ...r }: (typeof done)[number]): RowLine => ({ ...r, meetingTitle: meeting?.title ?? null });
  return { status, counts: { waitingForForm: count('WAITING') - problems, held: problems, imported: count('IMPORTED'), duplicates: count('DUPLICATE'), skipped: count('SKIPPED') }, tickets, done: done.map(line) };
}
