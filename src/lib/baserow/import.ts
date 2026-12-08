import type { BaserowMeetingRow, Prisma } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { addDays, startOfLocalDay, type LocalDate } from '../dates';
import { issueText } from '../form-errors';
import { externalPeopleWhere } from '../internal-organizations';
import { notify } from '../notifications';
import { getSettings, type BaserowSettings } from '../settings';
import { workspaceTimezone } from '../workspace';
import { microsoftConfig } from '../auth/microsoft';
import { DECLINED_WHERE } from '../meetings/approval';
import { createMeeting, MeetingSchema, type MeetingFields } from '../meetings/create';
import { linkKey, linkNeedle } from '../meetings/link-key';
import { extractRecordingUrl, parseMeetingLink } from '../meetings/providers';
import { currentToken, mayReadFiles } from '../meetings/sharepoint-player';
import { isRecapLink, parseRecapLink, recapRecording, type RecapIds } from '../meetings/teams-recap';
import { cleanBaserowUrl, listFields, listRows, type BaserowConnection, type Failed } from './client';
import { matchBooker, matchTeam, ownerAsBooker, type TeamUser } from './match';
import { FIELDS, ROW_ID_FIELD, parseRow, type FieldKey, type ListedPerson, type ParsedRow } from './parse';
import { REASONS, joinReasons, personWords } from './reasons';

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

export const BASEROW_ACTOR: AuditActor = { type: 'SYSTEM', label: 'Baserow' };
export const BASEROW_STATUS_KEY = 'baserowImportStatus';
export const WAIT_DAYS = 30;
/** Meetings made in one pass; the rest wait five minutes, so a backlog never holds up the worker. */
const MAX_IMPORTS = 10;

export type FieldCheck = { at: string; found: string[]; missing: string[]; rowIdField: boolean };
export type PassStats = { read: number; imported: number; duplicates: number; skipped: number; held: number; waiting: number };
/** What Settings shows of the connection: the last pass, its error, and the last field check. */
export type BaserowStatus = { at: string | null; error: string | null; stats: PassStats | null; fields: FieldCheck | null };

export async function baserowStatus(): Promise<BaserowStatus> {
  const row = await prisma.setting.findUnique({ where: { key: BASEROW_STATUS_KEY } });
  const v = (row?.value ?? {}) as Partial<BaserowStatus>;
  return { at: v.at ?? null, error: v.error ?? null, stats: v.stats ?? null, fields: v.fields ?? null };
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
  | { status: 'WAITING'; reason: string; /** Something an admin should put right; false for what clears by itself. */ problem: boolean }
  | { status: 'SKIPPED'; reason: string }
  | { status: 'DUPLICATE'; reason: string; meetingId: string }
  | { status: 'READY'; ready: Ready };

type GraphAccess = { token: string } | { reason: string; problem: boolean };
export type PassContext = {
  users: TeamUser[];
  /** The form's "outside the team" rule for prospects (externalPeopleWhere). */
  notTeam: Prisma.PersonCacheWhereInput;
  /** Asked once a pass, and only when a row needs Microsoft. */
  graph: () => Promise<GraphAccess>;
};

const NETWORK = /fetch failed|timeout|timed out|abort|ECONN|ENOTFOUND|EAI_AGAIN|network|socket/i;

export async function passContext(): Promise<PassContext> {
  const [users, notTeam] = await Promise.all([
    prisma.user.findMany({ where: { active: true }, select: { id: true, name: true, email: true, aliases: true, role: true, twentyMemberId: true } }),
    externalPeopleWhere({ keepBlocked: true }),
  ]);
  let access: Promise<GraphAccess> | null = null;
  const graph = () => (access ??= (async (): Promise<GraphAccess> => {
    const c = await microsoftConfig();
    if (!c) return { reason: REASONS.microsoftNotSetUp, problem: true };
    const token = await currentToken(c);
    // A token Microsoft could not be reached for is asked for again; one it refused is a problem.
    if ('error' in token) return NETWORK.test(token.error) ? { reason: REASONS.microsoftBusy, problem: false } : { reason: REASONS.microsoftNoToken(token.error), problem: true };
    if (!mayReadFiles(token.roles)) return { reason: REASONS.microsoftNoPermission, problem: true };
    return { token: token.value };
  })());
  return { users, notTeam, graph };
}

/** Each listed attendee as a CRM person outside the team, by email; or why not. */
async function matchProspects(listed: ListedPerson[], ctx: PassContext): Promise<{ ids: string[]; problems: string[] }> {
  if (!listed.length) return { ids: [], problems: [REASONS.noProspects] };
  const emails = listed.flatMap((p) => (p.email ? [p.email] : []));
  // By any address the CRM holds for them, as mail is matched: the main one or an additional one.
  const people = emails.length ? await prisma.personCache.findMany({ where: { deletedAt: null, OR: [{ email: { in: emails, mode: 'insensitive' } }, { emailNorm: { in: emails } }, { additionalEmailsNorm: { hasSome: emails } }] }, select: { id: true, email: true, emailNorm: true, additionalEmailsNorm: true } }) : [];
  const outside = new Set(people.length ? (await prisma.personCache.findMany({ where: { AND: [{ id: { in: people.map((p) => p.id) } }, ctx.notTeam] }, select: { id: true } })).map((p) => p.id) : []);
  const ids: string[] = [];
  const problems: string[] = [];
  for (const p of listed) {
    const who = personWords(p);
    if (!p.email) { problems.push(REASONS.prospectNoEmail(who)); continue; }
    const hits = people.filter((x) => x.email?.trim().toLowerCase() === p.email || x.emailNorm === p.email || x.additionalEmailsNorm.includes(p.email!));
    if (!hits.length) { problems.push(REASONS.prospectNotInCrm(who)); continue; }
    const prospects = hits.filter((h) => outside.has(h.id));
    if (!prospects.length) problems.push(REASONS.prospectInternal(who));
    else if (prospects.length > 1) problems.push(REASONS.prospectTwice(who, prospects.length));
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

/** A meeting Cadence already has with this recording: its link, or its copy in the library (as inspectMeetingLinkAction looks). */
async function sameRecordingMeeting(url: string): Promise<string | null> {
  const needle = linkNeedle(url);
  if (!linkKey(url) || !needle) return null;
  const candidates = await prisma.meeting.findMany({
    where: { AND: [{ OR: [LIVE, DECLINED_WHERE] }, { OR: [{ sourceUrl: { contains: needle, mode: 'insensitive' } }, { libraryUrl: { contains: needle, mode: 'insensitive' } }] }] },
    orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, sourceUrl: true, libraryUrl: true },
  });
  return candidates.find((m) => sameRecording(m.sourceUrl, url) || (m.libraryUrl ? sameRecording(m.libraryUrl, url) : false))?.id ?? null;
}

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
  const hold = (reasons: string[]): Decision => ({ status: 'WAITING', reason: joinReasons(reasons), problem: true });
  if ('unknown' in row.outcome) return hold([REASONS.unknownOutcome(row.outcome.unknown)]);
  const outcome = row.outcome.outcome;
  if (outcome === 'did_not_happen') return { status: 'SKIPPED', reason: REASONS.didNotHappen };
  // The row was made at booking; the form fills the rest in later. Normal, not a problem.
  if (outcome === '') return { status: 'WAITING', reason: REASONS.formNotIn, problem: false };

  const problems: string[] = [];
  if (!row.title) problems.push(REASONS.noTitle);
  if (!row.dateText) problems.push(REASONS.noDate);
  else if (!row.day) problems.push(REASONS.badDate(row.dateText));
  const prospects = await matchProspects(row.attendees, ctx);
  // Biz Ops who set the meeting up is not its booker: the prospects' owner in the CRM is. Asked only
  // once every prospect is found, so a row held for a prospect is not also held for their owner.
  const named = matchBooker(row.bookedBy, ctx.users);
  let booker: TeamUser | null = null;
  if ('user' in named) booker = named.user;
  else if ('reason' in named) problems.push(named.reason);
  else if (prospects.ids.length && !prospects.problems.length) {
    const owners = await prisma.personCache.findMany({ where: { id: { in: prospects.ids } }, select: { ownerMemberId: true } });
    const owner = ownerAsBooker(named.scheduler, owners.map((p) => p.ownerMemberId), ctx.users);
    if ('user' in owner) booker = owner.user; else problems.push(owner.reason);
  }
  const team = matchTeam(row.team, ctx.users);
  if (!row.team.length) problems.push(REASONS.noTeam);
  else if (!team.userIds.length) problems.push(REASONS.teamUnknown(row.team.map((p) => p.name || p.email || '')));
  problems.push(...prospects.problems);

  // Already in Cadence, whatever else the row lacks: same prospects, same day.
  if (row.day && prospects.ids.length && !prospects.problems.length) {
    const twin = await sameDayMeeting(prospects.ids, row.day);
    if (twin) return { status: 'DUPLICATE', meetingId: twin.id, reason: twin.declined ? REASONS.duplicateDeclined : REASONS.duplicateDay };
  }

  if (!row.productsText) problems.push(REASONS.noProduct);
  else if (!row.products.known.length) problems.push(REASONS.productUnknown(row.productsText));
  const notRecorded = outcome === 'no_recording';
  const link: Link = notRecorded ? { kind: 'empty' } : classifyRecordingLink(row.recordingLink);
  if (!notRecorded && link.kind === 'empty') problems.push(REASONS.noRecording);
  if (link.kind === 'bad') problems.push(REASONS.notRecording);
  // A booker left unknown always comes with a reason: a prospect's, or its own.
  if (problems.length || !booker || !row.day) return hold(problems);

  let sourceUrl = link.kind === 'url' ? link.url : '';
  let lookedUp: Ready['lookedUp'] = null;
  if (link.kind === 'recap') {
    const access = await ctx.graph();
    if ('reason' in access) return { status: 'WAITING', reason: access.reason, problem: access.problem };
    const answer = await recapRecording(link.ids, access.token, graphFetch);
    if (!answer) return { status: 'WAITING', reason: REASONS.microsoftBusy, problem: false };
    if ('refused' in answer) return hold([REASONS.microsoftRefused(answer.refused)]);
    if ('gone' in answer) return hold([REASONS.microsoftGone]);
    if ('notRecording' in answer) return hold([REASONS.notRecording]);
    sourceUrl = answer.webUrl;
    lookedUp = { ...link.ids, name: answer.name };
  }
  if (sourceUrl) {
    const meetingId = await sameRecordingMeeting(sourceUrl);
    if (meetingId) return { status: 'DUPLICATE', meetingId, reason: REASONS.duplicateRecording };
  }
  // The form's own validation, on the same fields.
  const parsed = MeetingSchema.safeParse({ title: row.title.slice(0, 200), sourceUrl, bookedById: booker.id, occurredAt: row.day, products: row.products.known, transcript: null, notRecorded });
  if (!parsed.success) return hold([REASONS.notSaved(issueText(parsed.error.issues))]);
  return { status: 'READY', ready: { fields: parsed.data, teamIds: team.userIds, prospectIds: prospects.ids, guests: team.guests, lookedUp, scheduledBy: 'scheduler' in named ? named.scheduler.name : null } };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

export type PassResult = PassStats & { ran: boolean; error: string | null; /** Something to log: a row moved, or the error changed. */ changed: boolean };

class AlreadyTaken extends Error {}

/** Admins and Biz Ops: told once when a row is first held for something that needs putting right. */
async function heldRecipients(): Promise<string[]> {
  return (await prisma.user.findMany({ where: { active: true, role: { in: ['ADMIN', 'BIZ_OPS'] } }, select: { id: true } })).map((u) => u.id);
}

/**
 * One pass over the table. Never throws for what Baserow does (a timeout, a refused token, a missing
 * table): that is recorded as the connection's last error. Does nothing at all while switched off.
 */
export async function runBaserowImport(opts: { now?: Date; fetchImpl?: typeof fetch; graphFetch?: typeof fetch; maxImports?: number } = {}): Promise<PassResult> {
  const now = opts.now ?? new Date();
  const stats: PassStats = { read: 0, imported: 0, duplicates: 0, skipped: 0, held: 0, waiting: 0 };
  const settings = (await getSettings()).baserow;
  if (!settings.enabled) return { ...stats, ran: false, error: null, changed: false };
  const before = await baserowStatus();
  const finish = async (error: string | null, fields?: FieldCheck): Promise<PassResult> => {
    await saveBaserowStatus({ at: now.toISOString(), error, stats, ...(fields ? { fields } : {}) });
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
  const [lowestWaiting, highestSeen] = await Promise.all([
    prisma.baserowMeetingRow.aggregate({ where: { tableId, status: 'WAITING' }, _min: { rowId: true } }),
    prisma.baserowMeetingRow.aggregate({ where: { tableId }, _max: { rowId: true } }),
  ]);
  const above = Math.max(watermark, lowestWaiting._min.rowId !== null ? lowestWaiting._min.rowId - 1 : highestSeen._max.rowId ?? 0);
  const listed = await listRows(c, { above, rowIdFieldId: check.rowIdFieldId }, opts.fetchImpl);
  if (!listed.ok) return finish(listed.error, check.fields);
  const rows = listed.rows.filter((r) => r.id > watermark);
  stats.read = rows.length;

  await prisma.baserowMeetingRow.createMany({ data: rows.map((r) => ({ tableId, rowId: r.id, firstSeenAt: now, lastCheckedAt: now })), skipDuplicates: true });
  const states = new Map((await prisma.baserowMeetingRow.findMany({ where: { tableId, rowId: { in: rows.map((r) => r.id) } } })).map((s) => [s.rowId, s]));
  const expiry = new Date(now.getTime() - WAIT_DAYS * 86_400_000);
  const ctx = await passContext();
  let recipients: string[] | null = null;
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
        decision = { status: 'WAITING', reason: REASONS.notSaved(saved.error), problem: true };
      }
      if (decision.status === 'WAITING' && state.firstSeenAt <= expiry) decision = { status: 'SKIPPED', reason: REASONS.expired(decision.reason) };
      if (decision.status === 'WAITING') {
        const { reason, problem } = decision;
        if (problem && (!state.problem || state.reason !== reason)) stats.held++;
        const ring = problem && !state.notifiedAt;
        if (ring) recipients ??= await heldRecipients();
        await prisma.$transaction(async (tx) => {
          // Only a row still waiting, and rung only if nobody was: two passes at once tell admins once.
          const kept = await tx.baserowMeetingRow.updateMany({ where: { ...still, ...(ring ? { notifiedAt: null } : {}) }, data: { reason, problem, title, lastCheckedAt: now, ...(ring ? { notifiedAt: now } : {}) } });
          if (ring && kept.count) await notify(recipients!, { kind: 'baserow_row_held', payload: { rowId: row.id, tableId, title, reason } }, tx);
        });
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
  /** Held rows first (those with something to put right before those waiting for the form), then the latest of the rest. */
  held: RowLine[];
  done: RowLine[];
};

/** What the Settings card shows, from Cadence's own tables: Baserow is not asked. */
export async function baserowOverview(tableId: number | null): Promise<BaserowOverview> {
  const status = await baserowStatus();
  const empty = { status, counts: { waitingForForm: 0, held: 0, imported: 0, duplicates: 0, skipped: 0 }, held: [], done: [] };
  if (!tableId) return empty;
  const select = { rowId: true, status: true, reason: true, problem: true, title: true, meetingId: true, firstSeenAt: true, lastCheckedAt: true, meeting: { select: { title: true } } } as const;
  const [groups, problems, held, done] = await Promise.all([
    prisma.baserowMeetingRow.groupBy({ by: ['status'], where: { tableId }, _count: { _all: true } }),
    prisma.baserowMeetingRow.count({ where: { tableId, status: 'WAITING', problem: true } }),
    prisma.baserowMeetingRow.findMany({ where: { tableId, status: 'WAITING' }, orderBy: [{ problem: 'desc' }, { rowId: 'desc' }], take: 200, select }),
    prisma.baserowMeetingRow.findMany({ where: { tableId, status: { not: 'WAITING' } }, orderBy: [{ lastCheckedAt: 'desc' }, { rowId: 'desc' }], take: 50, select }),
  ]);
  const count = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
  const line = ({ meeting, ...r }: (typeof held)[number]): RowLine => ({ ...r, meetingTitle: meeting?.title ?? null });
  return { status, counts: { waitingForForm: count('WAITING') - problems, held: problems, imported: count('IMPORTED'), duplicates: count('DUPLICATE'), skipped: count('SKIPPED') }, held: held.map(line), done: done.map(line) };
}
