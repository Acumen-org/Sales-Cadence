import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { env } from '../env';
import { microsoftConfig } from '../auth/microsoft';
import { currentToken, graphThrottled, needsPlayer, noteFor, noteThrottle, sharePointRecording, standingRefusal, type AppToken, type RecordingFile } from './sharepoint-player';
import { detectTranscriptFormat, transcriptHasTimes } from './transcript';
import { pushMeetingToCrm } from './crm';

/**
 * A Teams recording's transcript, fetched from Microsoft instead of downloaded and pasted (owner,
 * 29 October 2026).
 *
 * Teams keeps the transcript with the meeting, not with the recording's file, so the file only says
 * where to look: whose OneDrive it sits in (Teams saves a recording to the organizer's) and when it
 * was made. Graph lists that organizer's transcripts around that time, and the one that started and
 * ended with the recording is the meeting's. Its WebVTT has the speakers, which the meeting page
 * already reads.
 *
 * Microsoft asks for three things before it answers, all on the same app registration the sign-in
 * uses: the OnlineMeetingTranscript.Read.All application permission, a Teams application access
 * policy for the app, and "Microsoft Graph access" to transcripts turned on in the Teams admin
 * center. Until then Cadence asks nothing; Settings > Sign-in says which is missing.
 *
 * Who gets it (owner, 23 December 2026: "anyone with Cadence can do it"): anyone who may add or edit
 * meetings, for any recording they paste. This replaces Audit S01, which handed a transcript over only
 * when someone the meeting named from our side was on the call. Every fetch, given or refused, is in
 * the audit log with who asked.
 */

const TRANSCRIPT_ROLE = 'OnlineMeetingTranscript.Read.All';
/**
 * Lets Cadence find a call that has no transcript, through Microsoft's list of the organizer's
 * recordings (owner, 23 Dec 2026). Not needed for anything else: without it a call is found through
 * its transcript only.
 */
const RECORDING_ROLE = 'OnlineMeetingRecording.Read.All';
const REFUSED = 'teamsTranscriptRefused';
const TIMEOUT_MS = 10_000;
/**
 * S05: a recording's transcript runs as long as its video. On production (9 Dec 2026) every right one
 * was within 10 seconds of its video, every wrong one 2 minutes or more off: a time window alone let
 * a call held just before or after by the same organizer stand in for a recording with no transcript.
 */
const LENGTH_WINDOW_MS = 60_000;
/**
 * S05: how far the transcript's start may sit from the recording file's date. Microsoft dates a Teams
 * recording's file when the recording starts: on production (9 Dec 2026) each right transcript began
 * within seconds of it and ran exactly the video's length.
 */
const START_WINDOW_MS = 5 * 60_000;
const HOUR = 3_600_000;

export const graphUrl = () => env().MICROSOFT_GRAPH_URL.replace(/\/+$/, '');
export const mayReadTranscripts = (roles: string[]) => roles.includes(TRANSCRIPT_ROLE);
export const mayListRecordings = (roles: string[]) => roles.includes(RECORDING_ROLE);
export const RECORDINGS_PERMISSION = RECORDING_ROLE;

/** `wide`: the refusal applies to every transcript (S04), not only to this recording or organizer. */
type Answer = { text: string } | { refused: string; wide: boolean } | null;
type GraphError = { error?: { code?: unknown; message?: unknown; innerError?: { code?: unknown } } };

/** Microsoft's reason, in the words an admin acts on. */
export function refusalText(body: GraphError, status: number): string {
  const inner = String(body.error?.innerError?.code ?? '');
  const message = String(body.error?.message ?? status).split(/\r?\n/)[0];
  if (inner === 'GraphAccessToTranscriptsDisabled') return 'Microsoft Graph access to transcripts is off in the Teams admin center';
  if (/application access policy/i.test(message)) return 'No Teams application access policy lets the app read meetings';
  return message;
}

/**
 * S04: whether a refusal stops every transcript. Only a tenant-wide switch or a token Microsoft will
 * not accept does; "forbidden" for one organizer (for example one the Teams application access
 * policy does not cover) is that recording's answer, and the others are still asked.
 */
export function refusalIsWide(body: GraphError, status: number): boolean {
  return status === 401 || String(body.error?.innerError?.code ?? '') === 'GraphAccessToTranscriptsDisabled';
}
const refusal = (body: GraphError, status: number) => ({ refused: refusalText(body, status), wide: refusalIsWide(body, status) });

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** One Graph read: null when throttled (S16), unreachable or timed out. */
export async function getJson(url: string, token: string, fetchImpl: typeof fetch): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (graphThrottled()) return null;
  try {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    // S16: a 429 stops this pass; Retry-After is kept.
    if (noteThrottle(res)) return null;
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  } catch {
    return null;
  }
}

/** Whose OneDrive the recording sits in: the meeting's organizer, as Teams saves it. */
export async function driveOwner(driveId: string, token: string, fetchImpl: typeof fetch = fetch, base = graphUrl()): Promise<string | null> {
  const answer = await getJson(`${base}/v1.0/drives/${encodeURIComponent(driveId)}?$select=owner`, token, fetchImpl);
  const owner = (answer?.body.owner as { user?: { id?: unknown } } | undefined)?.user?.id;
  return answer?.status === 200 && typeof owner === 'string' ? owner : null;
}

type Listed = { createdDateTime?: unknown; endDateTime?: unknown; transcriptContentUrl?: unknown; recordingContentUrl?: unknown; meetingId?: unknown };
/** Which of Microsoft's lists an entry came from: a transcript's, or (for a call with none) a recording's. */
type Kind = 'transcripts' | 'recordings';

/** The transcript that started and ended with the recording, among one organizer's. */
export function closestTranscript(list: Listed[], file: RecordingFile): string | null {
  return closestEntry(list, file)?.url ?? null;
}

/** The online meeting a transcript or a recording belongs to: Graph says so, or its content address does. */
const meetingIdOf = (t: { url: string; meetingId: unknown }) => (typeof t.meetingId === 'string' && t.meetingId ? t.meetingId : /\/onlineMeetings\/([^/]+)\/(?:transcripts|recordings)\//.exec(t.url)?.[1] ?? null);

/**
 * What the match saw, for the audit (and so Activity): how many transcripts Microsoft listed, how many
 * fitted, and for the nearest in length how long after the file's date it started and how far its
 * length was from the video's. `of`: recordings, when the list was of recordings (a call with no transcript).
 * `refused`: Microsoft's status when it would not list them (recordings only: a transcript refusal is the answer).
 */
export type MatchNote = { listed: number; fitted: number; nearestStartedAfterSavedS?: number; nearestLengthOffS?: number; of?: 'recordings'; refused?: number };

function closestEntry(list: Listed[], file: RecordingFile, notes: MatchNote[] = [], kind: Kind = 'transcripts'): { url: string; meetingId: unknown } | null {
  const saved = new Date(file.createdAt).getTime();
  const fits: { url: string; meetingId: unknown }[] = [];
  let nearest: { startedAfter: number; lengthOff: number } | null = null;
  for (const t of list) {
    const from = new Date(String(t.createdDateTime ?? '')).getTime();
    const to = new Date(String(t.endDateTime ?? t.createdDateTime ?? '')).getTime();
    const url = kind === 'recordings' ? t.recordingContentUrl : t.transcriptContentUrl;
    if (typeof url !== 'string' || !Number.isFinite(from) || !Number.isFinite(to)) continue;
    const startedAfter = from - saved;
    const lengthOff = file.durationMs ? (to - from) - file.durationMs : Number.NaN;
    if (!nearest || (Number.isFinite(lengthOff) && Math.abs(lengthOff) < Math.abs(nearest.lengthOff))) nearest = { startedAfter, lengthOff };
    // S05: without the video's length nothing tells this call from a neighbouring one.
    if (!file.durationMs || Math.abs(lengthOff) > LENGTH_WINDOW_MS) continue;
    if (Math.abs(startedAfter) > START_WINDOW_MS) continue;
    fits.push({ url, meetingId: t.meetingId });
  }
  const sec = (ms: number) => (Number.isFinite(ms) ? Math.round(ms / 1000) : undefined);
  notes.push({ listed: list.length, fitted: fits.length, ...(nearest ? { nearestStartedAfterSavedS: sec(nearest.startedAfter), nearestLengthOffS: sec(nearest.lengthOff) } : {}), ...(kind === 'recordings' ? { of: 'recordings' as const } : {}) });
  // S05: two calls of the same length around the recording: which one is it cannot be told, so neither.
  return fits.length === 1 ? fits[0] : null;
}

/** The transcript's text: WebVTT with speakers, or without them when the tenant withholds names. */
async function transcriptContent(url: string, token: string, fetchImpl: typeof fetch): Promise<Answer> {
  for (const accept of ['text/vtt', 'application/vnd.microsoft.graph.transcript+text']) {
    let res: Response;
    if (graphThrottled()) return null;
    try { res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept }, signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch { return null; }
    if (noteThrottle(res)) return null;
    if (res.ok) {
      const text = (await res.text()).trim();
      return text ? { text } : null;
    }
    const body = (await res.json().catch(() => ({}))) as GraphError;
    if (res.status === 403 && String(body.error?.innerError?.code ?? '') === 'SpeakerAttributionNotAllowed') continue;
    return res.status === 401 || res.status === 403 ? refusal(body, res.status) : null;
  }
  return null;
}

/**
 * The Teams meeting a recording was made in, found through its transcript (S05): its organizer (the
 * one whose transcripts listed it), its online meeting id, the transcript's address, and whose
 * OneDrive the recording sits in. The attendance list is found the same way (teams-attendance.ts).
 * `transcriptUrl` is null for a call found through its recording: it has no transcript.
 */
export type TeamsMeeting = { organizerId: string; meetingId: string | null; transcriptUrl: string | null; owner: string | null };

/**
 * Asked of the recording's OneDrive owner first, then of anyone else who may have organized it (the
 * team on the call). `recordings`: when no transcript matches, the same people's recordings are
 * asked too (the app holds OnlineMeetingRecording.Read.All), so a call recorded without a transcript
 * is found as well. A recordings answer that is not a list is no refusal: the call is simply not
 * found that way.
 */
export async function findTeamsMeeting(file: RecordingFile, organizers: string[], token: string, fetchImpl: typeof fetch = fetch, base = graphUrl(), notes: MatchNote[] = [], opts: { recordings?: boolean } = {}): Promise<TeamsMeeting | { refused: string; wide: boolean } | null> {
  const owner = await driveOwner(file.driveId, token, fetchImpl, base);
  const ids = [...new Set([owner, ...organizers].filter((id): id is string => Boolean(id)))];
  // The file is dated when the recording starts (S05): look two hours either side of the call.
  const begun = new Date(file.createdAt).getTime();
  if (!Number.isFinite(begun)) return null;
  const from = iso(begun - 2 * HOUR);
  const to = iso(begun + (file.durationMs ?? 0) + 2 * HOUR);
  let lastRefusal: { refused: string; wide: boolean } | null = null;
  for (const id of ids) {
    const user = encodeURIComponent(id);
    const listed = await getJson(`${base}/v1.0/users/${user}/onlineMeetings/getAllTranscripts(meetingOrganizerUserId='${user}',startDateTime=${from},endDateTime=${to})`, token, fetchImpl);
    if (!listed) continue;
    if (listed.status === 401 || listed.status === 403) {
      const no = refusal(listed.body as GraphError, listed.status);
      // S04: one organizer refused is not every organizer refused.
      if (no.wide) return no;
      lastRefusal = no;
      continue;
    }
    if (listed.status !== 200) continue;
    const found = closestEntry((listed.body.value as Listed[] | undefined) ?? [], file, notes);
    if (!found) continue;
    return { organizerId: id, meetingId: meetingIdOf(found), transcriptUrl: found.url, owner };
  }
  if (opts.recordings) {
    for (const id of ids) {
      const user = encodeURIComponent(id);
      const listed = await getJson(`${base}/v1.0/users/${user}/onlineMeetings/getAllRecordings(meetingOrganizerUserId='${user}',startDateTime=${from},endDateTime=${to})`, token, fetchImpl);
      if (!listed) continue;
      // Not a refusal of the call, but said in Activity and on the ticket (24 Dec 2026: it was silent).
      if (listed.status !== 200) { notes.push({ listed: 0, fitted: 0, of: 'recordings', refused: listed.status }); continue; }
      const found = closestEntry((listed.body.value as Listed[] | undefined) ?? [], file, notes, 'recordings');
      const meetingId = found ? meetingIdOf(found) : null;
      if (meetingId) return { organizerId: id, meetingId, transcriptUrl: null, owner };
    }
  }
  return lastRefusal;
}

/**
 * The meeting's transcript, for a recording file: asked of its OneDrive's owner first, then of
 * anyone else who may have organized it (the team on the call). Who they are only finds the call:
 * the transcript is for whoever asked (owner, 23 Dec 2026).
 */
export async function transcriptForFile(file: RecordingFile, organizers: string[], token: string, fetchImpl: typeof fetch = fetch, base = graphUrl(), notes: MatchNote[] = []): Promise<Answer> {
  const found = await findTeamsMeeting(file, organizers, token, fetchImpl, base, notes);
  if (!found || 'refused' in found) return found;
  return found.transcriptUrl ? transcriptContent(found.transcriptUrl, token, fetchImpl) : null;
}

/**
 * A refusal for every transcript stops Cadence asking for this long, then one ask goes out again:
 * the switch in the Teams admin center changes none of the app's permissions, so nothing else would
 * tell Cadence it was turned on (3 Dec 2026). A little under the worker's hourly pass, so the refusal
 * noted during one pass has lapsed by the next and the ask really goes out every hour, not every two.
 */
export const ASK_AGAIN_MS = 50 * 60_000;

/** May Cadence ask Microsoft for transcripts now: the permission granted, and no fresh refusal standing. */
async function transcriptToken(now = Date.now()): Promise<AppToken | null> {
  const c = await microsoftConfig();
  if (!c) return null;
  const token = await currentToken(c);
  if ('error' in token || !mayReadTranscripts(token.roles) || (await standingRefusal(token.roles, REFUSED, true, ASK_AGAIN_MS, now)) !== null) return null;
  return token;
}

/** The Microsoft object ids of team members, for asking whose meeting it was. */
export async function organizerIds(userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const users = await prisma.user.findMany({ where: { id: { in: userIds }, microsoftId: { not: null } }, select: { microsoftId: true } });
  return users.map((u) => u.microsoftId!);
}

export type TranscriptAsk = { actor: AuditActor; /** The users the meeting names, for the audit log. */ viewerIds: string[]; meetingId?: string | null };

/**
 * The transcript of the recording behind a pasted SharePoint link, or null. `teamUserIds` are the
 * people who may have organized the meeting, asked after the recording's own OneDrive owner.
 */
export async function teamsTranscript(raw: string, teamUserIds: string[], ask: TranscriptAsk): Promise<string | null> {
  if (!needsPlayer(raw) || !(await transcriptToken())) return null;
  const found = await sharePointRecording(raw);
  return transcriptForRecording(found?.recording.file ?? null, teamUserIds, ask);
}

/** The transcript for a recording already looked up (the link was read for its player too). Logged, given or refused. */
export async function transcriptForRecording(file: RecordingFile | null, teamUserIds: string[], ask: TranscriptAsk): Promise<string | null> {
  return (await askForRecording(file, teamUserIds, ask)).text;
}

/** `refused`: Microsoft would not answer, which says nothing about this recording's transcript. */
async function askForRecording(file: RecordingFile | null, teamUserIds: string[], ask: TranscriptAsk): Promise<{ text: string | null; refused: boolean }> {
  if (!file) return { text: null, refused: false };
  const token = await transcriptToken();
  if (!token) return { text: null, refused: false };
  const notes: MatchNote[] = [];
  const answer = await transcriptForFile(file, await organizerIds(teamUserIds), token.value, fetch, graphUrl(), notes);
  await noteFor(REFUSED, answer, token.roles);
  const outcome = !answer ? 'none' : 'text' in answer ? 'given' : 'refused';
  await logAudit({ entityType: 'meeting', entityId: ask.meetingId ?? 'pasted-link', action: 'teams_transcript_fetch', actor: ask.actor, details: { outcome, viewers: ask.viewerIds, driveId: file.driveId, recordedAt: file.createdAt, videoS: file.durationMs ? Math.round(file.durationMs / 1000) : null, match: notes } });
  return { text: answer && 'text' in answer ? answer.text : null, refused: outcome === 'refused' };
}

export type TranscriptStatus = { fetches: true } | { fetches: false; why: string };

/** For Settings > Sign-in: whether Teams transcripts arrive on their own, and if not, why. */
export async function teamsTranscriptStatus(): Promise<TranscriptStatus | null> {
  const c = await microsoftConfig();
  if (!c) return null;
  const token = await currentToken(c, true);
  if ('error' in token) return { fetches: false, why: `Microsoft gave Cadence no token: ${token.error}` };
  if (!mayReadTranscripts(token.roles)) return { fetches: false, why: 'The app needs the OnlineMeetingTranscript.Read.All application permission' };
  const refused = await standingRefusal(token.roles, REFUSED);
  if (refused === null) return { fetches: true };
  // Only a refusal for every transcript stops the asking; that one is tried again each hour.
  const wide = (await standingRefusal(token.roles, REFUSED, true)) !== null;
  return { fetches: false, why: `Microsoft refused: ${refused}${wide ? '. Cadence asks again every hour.' : ''}` };
}

/**
 * Fetch one saved meeting's transcript, when it has none yet. True when one arrived.
 *
 * The call is looked for among the meetings of the recording's owner, whoever booked it and the team
 * listed on the call (owner, 3 Dec 2026: "it should be automatic"). Since 23 Dec 2026 nobody named
 * has to have been on the call for the transcript to be kept: anyone with Cadence may have it.
 */
export async function fetchMeetingTranscript(meetingId: string, by: { id: string; name?: string | null } | null = null): Promise<boolean> {
  const meeting = await prisma.meeting.findUnique({ where: { id: meetingId }, select: { id: true, sourceUrl: true, transcript: true, transcriptFormat: true, bookedById: true, createdById: true, attendees: { where: { userId: { not: null } }, select: { userId: true } } } });
  if (!meeting || !needsPlayer(meeting.sourceUrl)) return false;
  // Not allowed to ask is not an ask: the meeting is not marked as tried, and is asked once it is.
  if (!(await transcriptToken())) return false;
  // A transcript with times stays. One pasted as plain text cannot follow the recording, so Teams'
  // own (which can) may take its place (3 Dec 2026); the pass is told it was looked at either way.
  if (meeting.transcript && transcriptHasTimes(meeting.transcript, meeting.transcriptFormat)) {
    await prisma.meeting.update({ where: { id: meetingId }, data: { transcriptTriedAt: new Date() } });
    return false;
  }
  const team = [...new Set([meeting.bookedById, ...meeting.attendees.map((a) => a.userId)].filter((id): id is string => Boolean(id)))];
  const viewerIds = [...new Set([...team, meeting.createdById, by?.id].filter((id): id is string => Boolean(id)))];
  const found = await sharePointRecording(meeting.sourceUrl);
  const { text, refused } = await askForRecording(found?.recording.file ?? null, team, { actor: by ? { type: 'USER', id: by.id, label: by.name ?? by.id } : { type: 'SYSTEM', label: 'Cadence' }, viewerIds, meetingId });
  // S16: a throttled ask was not an answer: the meeting is asked again at the next pass.
  if (!text && graphThrottled()) return false;
  // A refusal is no answer either: it is marked, so the recording is asked again whatever its age.
  await prisma.meeting.update({ where: { id: meetingId }, data: { transcriptTriedAt: new Date(), transcriptRefusedAt: refused ? new Date() : null } });
  if (!text) return false;
  // In place of an untimed one only when Teams' has times; otherwise the pasted words stay.
  if (meeting.transcript && !transcriptHasTimes(text)) return false;
  // Only into the meeting as it was read: a transcript someone saved meanwhile stays.
  const { count } = await prisma.meeting.updateMany({ where: { id: meetingId, transcript: meeting.transcript, sourceUrl: meeting.sourceUrl }, data: { transcript: text, transcriptFormat: detectTranscriptFormat(text) } });
  return count > 0;
}

/**
 * The worker's hourly pass: recent meetings with a SharePoint recording and no transcript yet,
 * each asked again at most every six hours (Teams can take a while to finish one). Null while
 * Microsoft does not let Cadence ask.
 */
export async function backfillTeamsTranscripts(now = new Date()): Promise<number | null> {
  if (!(await transcriptToken())) return null;
  const meetings = await prisma.meeting.findMany({
    where: {
      review: 'APPROVED', provider: 'SHAREPOINT',
      // None yet, or one pasted as plain text, which Teams' timed one may replace.
      AND: [{ OR: [{ transcript: null }, { transcriptFormat: 'text' }] }],
      sourceUrl: { contains: '.sharepoint.com', mode: 'insensitive' },
      // S17: Teams finishes a transcript within hours or never: every six hours for the first two
      // days, then once a day, and not again after thirty. One never asked is asked once whatever
      // its age, so the recordings from before Microsoft allowed it get theirs too.
      OR: [
        { transcriptTriedAt: null },
        { occurredAt: { gte: new Date(now.getTime() - 2 * 24 * HOUR) }, transcriptTriedAt: { lt: new Date(now.getTime() - 6 * HOUR) } },
        { occurredAt: { gte: new Date(now.getTime() - 30 * 24 * HOUR) }, transcriptTriedAt: { lt: new Date(now.getTime() - 24 * HOUR) } },
        // Refused last time (a switch or a policy an admin still has to set): every six hours, at any age.
        { transcriptRefusedAt: { not: null }, transcriptTriedAt: { lt: new Date(now.getTime() - 6 * HOUR) } },
      ],
    },
    orderBy: { occurredAt: 'desc' }, take: 25, select: { id: true },
  });
  let found = 0;
  for (const m of meetings) {
    // S16: Microsoft asked Cadence to slow down; the rest wait for the next pass.
    if (graphThrottled()) break;
    // Refused for every transcript a moment ago: the rest keep their turn for the next pass.
    if (!(await transcriptToken())) break;
    if (!(await fetchMeetingTranscript(m.id))) continue;
    found++;
    // Twenty keeps the transcript too.
    await pushMeetingToCrm(m.id);
  }
  return found;
}
