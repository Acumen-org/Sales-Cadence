import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { getSettings, saveSettingsSection } from '@/lib/settings';
import { backfillTeamsTranscripts, closestTranscript, fetchMeetingTranscript, refusalText, teamsTranscriptStatus, transcriptForFile } from '@/lib/meetings/teams-transcript';
import { resetGraphThrottle } from '@/lib/meetings/sharepoint-player';

/**
 * A Teams recording's transcript comes from Microsoft (29 October 2026): the recording's file says
 * whose OneDrive it sits in and when it was made, and the organizer's transcript that started and
 * ended with it is the meeting's.
 */
const SHARING = 'https://glynac-my.sharepoint.com/:v:/g/personal/alisa_acumen-strategy_com/EYx1abc?e=Zt9q';
const SITE = 'https://glynac-my.sharepoint.com/personal/alisa_acumen-strategy_com';
const UNIQUE = '88a4d11b-3f06-4bff-a726-8576be121d20';
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Alisa Senior>Thanks for joining.\n';
const FILE = { driveId: 'b!drive', createdAt: '2026-08-11T15:01:00Z', durationMs: 30 * 60_000 };
const item = { name: 'Alisa and Lloyd-20260811_150100-Meeting Recording.mp4', file: { mimeType: 'video/mp4' }, sharepointIds: { siteUrl: SITE, listItemUniqueId: UNIQUE }, createdDateTime: FILE.createdAt, video: { duration: FILE.durationMs }, parentReference: { driveId: FILE.driveId } };
const listed = (from: string, to: string, id: string) => ({ createdDateTime: from, endDateTime: to, transcriptContentUrl: `https://graph.example/v1.0/users/owner-1/onlineMeetings/m/transcripts/${id}/content` });
const accessToken = (roles: string[]) => `h.${Buffer.from(JSON.stringify({ roles })).toString('base64url')}.s`;

type Reply = { status?: number; body: unknown; text?: string };
/** Microsoft played here: each request answered by the first route whose key its URL contains. */
function microsoft(routes: Record<string, Reply | ((init?: RequestInit) => Reply)>) {
  const asked: { url: string; accept: string | null }[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, accept: new Headers(init?.headers).get('accept') });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response('{}', { status: 404 });
    const route = routes[key];
    const r = typeof route === 'function' ? route(init) : route;
    return new Response(r.text ?? JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { impl, asked };
}

describe('finding the transcript that goes with a recording', () => {
  it('takes the one that started and ended with the recording, and none that is far off', () => {
    const list = [
      listed('2026-08-11T13:00:00Z', '2026-08-11T13:30:00Z', 'earlier-call'),
      listed('2026-08-11T15:01:30Z', '2026-08-11T15:30:40Z', 'this-call'),
      listed('2026-08-11T15:45:00Z', '2026-08-11T16:20:00Z', 'next-call'),
    ];
    expect(closestTranscript(list, FILE)).toContain('/this-call/');
    expect(closestTranscript([list[0]], FILE)).toBeNull();
  });

  it('S05: without the video length nothing tells the call from a neighbouring one, so none is taken', () => {
    const list = [listed('2026-08-11T15:01:30Z', '2026-08-11T15:30:40Z', 'this-call')];
    expect(closestTranscript(list, { ...FILE, durationMs: null })).toBeNull();
  });

  it('S05: Microsoft dates the file when the recording starts, and the transcript runs its length (9 Dec 2026)', () => {
    // Production, 1 Dec meeting: one transcript listed, exactly the 23:41 video, ending 23:41 after
    // the file's date. Refused while the file's date was taken for the recording's end.
    const recording = { driveId: 'b!drive', createdAt: '2026-12-01T16:05:00Z', durationMs: (23 * 60 + 41) * 1000 };
    const own = listed('2026-12-01T16:05:04Z', '2026-12-01T16:28:45Z', 'own-call');
    expect(closestTranscript([own], recording)).toContain('/own-call/');
  });

  it("S05: a recording never takes a neighbouring call's transcript, and finds its own among them (9 Dec 2026)", () => {
    // Production: a 30:28 video was given the same organizer's 32:23 call held next to it; Microsoft
    // in fact listed its own as well (ending 30:35 after the file's date).
    const recording = { driveId: 'b!drive', createdAt: '2026-11-09T16:00:00Z', durationMs: (30 * 60 + 28) * 1000 };
    const before = listed('2026-11-09T15:27:30Z', '2026-11-09T15:59:53Z', 'call-before');
    const after = listed('2026-11-09T16:31:00Z', '2026-11-09T17:03:23Z', 'call-after');
    expect(closestTranscript([before, after], recording)).toBeNull();
    const own = listed('2026-11-09T16:00:07Z', '2026-11-09T16:30:35Z', 'own-call');
    expect(closestTranscript([before, own, after], recording)).toContain('/own-call/');
  });

  it("S05: a call of the video's length that started well before or after the recording is not taken", () => {
    const recording = { driveId: 'b!drive', createdAt: '2026-11-09T16:00:00Z', durationMs: 30 * 60_000 };
    expect(closestTranscript([listed('2026-11-09T15:30:00Z', '2026-11-09T16:00:05Z', 'before')], recording)).toBeNull();
    expect(closestTranscript([listed('2026-11-09T16:30:30Z', '2026-11-09T17:00:30Z', 'after')], recording)).toBeNull();
  });

  it("S05: two transcripts that both fit: neither is taken, as it cannot be told which", () => {
    const recording = { driveId: 'b!drive', createdAt: '2026-11-09T16:00:00Z', durationMs: 30 * 60_000 };
    const one = listed('2026-11-09T16:00:05Z', '2026-11-09T16:30:10Z', 'one');
    const two = listed('2026-11-09T16:02:00Z', '2026-11-09T16:32:05Z', 'two');
    expect(closestTranscript([one, two], recording)).toBeNull();
    expect(closestTranscript([two], recording)).toContain('/two/');
  });

  it('S05: a transcript much longer or shorter than the video is not taken, since it cannot follow it', () => {
    // Real cases on 9 Dec 2026: a 53:58 video given a 1:04:54 transcript, a 41:10 one given 14:52.
    const longer = listed('2026-08-11T14:55:00Z', '2026-08-11T15:30:40Z', 'longer');
    const shorter = listed('2026-08-11T15:05:00Z', '2026-08-11T15:30:40Z', 'shorter');
    expect(closestTranscript([longer, shorter], FILE)).toBeNull();
  });

  it('says what an admin has to change when Microsoft refuses', () => {
    expect(refusalText({ error: { message: 'Forbidden', innerError: { code: 'GraphAccessToTranscriptsDisabled' } } }, 403)).toBe('Microsoft Graph access to transcripts is off in the Teams admin center');
    expect(refusalText({ error: { message: 'No application access policy found for this app.' } }, 403)).toBe('No Teams application access policy lets the app read meetings');
    expect(refusalText({ error: { message: 'Something else\nTrace' } }, 403)).toBe('Something else');
  });

  it("asks the OneDrive's owner for their transcripts around the recording, and reads it without speakers when names are withheld", async () => {
    const ms = microsoft({
      '/drives/': { body: { owner: { user: { id: 'owner-1' } } } },
      'getAllTranscripts': { body: { value: [listed('2026-08-11T15:01:30Z', '2026-08-11T15:30:40Z', 'this-call')] } },
      '/this-call/content': (init) => new Headers(init?.headers).get('accept') === 'text/vtt'
        ? { status: 403, body: { error: { message: 'No speakers', innerError: { code: 'SpeakerAttributionNotAllowed' } } } }
        : { body: null, text: '0:00:01 Thanks for joining.' },
    });
    expect(await transcriptForFile(FILE, [], 'tok', [{ microsoftId: 'owner-1', name: 'Alisa Senior' }], ms.impl, 'https://graph.example')).toEqual({ text: '0:00:01 Thanks for joining.' });
    const list = ms.asked.find((a) => a.url.includes('getAllTranscripts'))!.url;
    expect(list).toBe("https://graph.example/v1.0/users/owner-1/onlineMeetings/getAllTranscripts(meetingOrganizerUserId='owner-1',startDateTime=2026-08-11T13:01:00Z,endDateTime=2026-08-11T17:31:00Z)");
    expect(ms.asked.filter((a) => a.url.includes('/content')).map((a) => a.accept)).toEqual(['text/vtt', 'application/vnd.microsoft.graph.transcript+text']);
  });

  it('asks the team on the call when the owner organized nothing then', async () => {
    const ms = microsoft({
      '/drives/': { body: { owner: { user: { id: 'owner-1' } } } },
      "users/owner-1/onlineMeetings/getAllTranscripts": { body: { value: [] } },
      "users/team-9/onlineMeetings/getAllTranscripts": { body: { value: [listed('2026-08-11T15:01:30Z', '2026-08-11T15:30:40Z', 'this-call')] } },
      '/this-call/content': { body: null, text: VTT },
    });
    expect(await transcriptForFile(FILE, ['team-9'], 'tok', [{ microsoftId: 'team-9', name: 'Team Nine' }], ms.impl, 'https://graph.example')).toEqual({ text: VTT.trim() });
  });

  it('S01: hands a transcript only to someone on the meeting: organizer, invitee Graph lists, or a named speaker', async () => {
    const routes = {
      '/drives/': { body: { owner: { user: { id: 'owner-1' } } } },
      'getAllTranscripts': { body: { value: [listed('2026-08-11T15:01:30Z', '2026-08-11T15:30:40Z', 'this-call')] } },
      'onlineMeetings/m?': { body: { participants: { organizer: { identity: { user: { id: 'owner-1' } } }, attendees: [{ identity: { user: { id: 'invitee-2' } } }] } } },
      '/this-call/content': { body: null, text: VTT },
    };
    const ask = (viewer: { microsoftId: string | null; name: string }) => transcriptForFile(FILE, ['stranger-7'], 'tok', [viewer], microsoft(routes).impl, 'https://graph.example');
    // Naming yourself among the possible organizers does not make you one: the owner's meeting answered.
    expect(await ask({ microsoftId: 'stranger-7', name: 'Eve Stranger' })).toEqual({ denied: expect.any(String) });
    expect(await ask({ microsoftId: 'owner-1', name: 'Alisa Senior' })).toEqual({ text: VTT.trim() });
    expect(await ask({ microsoftId: 'invitee-2', name: 'Ivy Invitee' })).toEqual({ text: VTT.trim() });
    expect(await ask({ microsoftId: null, name: 'Alisa Senior' })).toEqual({ text: VTT.trim() });
    expect(await ask({ microsoftId: 'outsider-3', name: 'Oscar Outsider' })).toEqual({ denied: expect.any(String) });
  });
});

describe('a saved meeting gets its Teams transcript once Microsoft allows it', () => {
  let b: Basics;
  beforeEach(async () => {
    await resetDb(); b = await seedBasics();
    const { signIn } = await getSettings();
    await saveSettingsSection('signIn', { ...signIn, microsoftClientId: '11111111-1111-4111-8111-111111111111', microsoftTenantId: '22222222-2222-4222-8222-222222222222', microsoftClientSecret: `secret-${Math.random()}` });
  });
  afterEach(() => { vi.unstubAllGlobals(); resetGraphThrottle(); });

  const meeting = () => prisma.meeting.create({ data: { title: 'Alisa and Lloyd', provider: 'SHAREPOINT', sourceUrl: SHARING, occurredAt: new Date('2026-08-11T17:00:00Z'), bookedById: b.users.alisa.id } });
  const graph = (roles: string[], extra: Record<string, Reply> = {}) => microsoft({
    '/oauth2/v2.0/token': { body: { access_token: accessToken(roles) } },
    '/v1.0/shares/': { body: item },
    '/drives/': { body: { owner: { user: { id: 'owner-1' } } } },
    'getAllTranscripts': { body: { value: [listed('2026-08-11T15:01:30Z', '2026-08-11T15:30:40Z', 'this-call')] } },
    '/this-call/content': { body: null, text: VTT },
    ...extra,
  });

  it('asks nothing while the app lacks the permission, and Settings says which one', async () => {
    const ms = graph(['Files.Read.All']);
    vi.stubGlobal('fetch', ms.impl);
    const m = await meeting();
    expect(await fetchMeetingTranscript(m.id)).toBe(false);
    expect(ms.asked.some((a) => a.url.includes('getAllTranscripts'))).toBe(false);
    expect(await teamsTranscriptStatus()).toEqual({ fetches: false, why: 'The app needs the OnlineMeetingTranscript.Read.All application permission' });
  });

  it('stores the transcript, and shows a refusal in Settings until the app is granted something else', async () => {
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']).impl);
    // The recording is in Alisa's own OneDrive: she organized it (S01).
    await prisma.user.update({ where: { id: b.users.alisa.id }, data: { microsoftId: 'owner-1' } });
    const m = await meeting();
    expect(await fetchMeetingTranscript(m.id)).toBe(true);
    expect(await prisma.auditLog.count({ where: { entityId: m.id, action: 'teams_transcript_fetch' } })).toBe(1);
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ transcript: VTT.trim(), transcriptFormat: 'vtt' });
    expect(await teamsTranscriptStatus()).toEqual({ fetches: true });

    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { getAllTranscripts: { status: 403, body: { error: { message: 'Forbidden', innerError: { code: 'GraphAccessToTranscriptsDisabled' } } } } }).impl);
    const other = await prisma.meeting.create({ data: { title: 'Another', provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=2`, occurredAt: new Date('2026-08-12T17:00:00Z'), bookedById: b.users.alisa.id } });
    expect(await fetchMeetingTranscript(other.id)).toBe(false);
    expect(await teamsTranscriptStatus()).toEqual({ fetches: false, why: 'Microsoft refused: Microsoft Graph access to transcripts is off in the Teams admin center. Cadence asks again every hour.' });

    // Within the hour nothing more is asked, and a meeting that was not asked about is not marked as tried.
    const working = graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']);
    vi.stubGlobal('fetch', working.impl);
    const third = await prisma.meeting.create({ data: { title: 'Third', provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=3`, occurredAt: new Date('2026-08-13T17:00:00Z'), bookedById: b.users.alisa.id } });
    expect(await fetchMeetingTranscript(third.id)).toBe(false);
    expect(working.asked.some((a) => a.url.includes('getAllTranscripts'))).toBe(false);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: third.id } })).transcriptTriedAt).toBeNull();

    // An hour on Cadence asks again by itself: the admin turned the switch on, which changes no permission.
    const noted = await prisma.setting.findUniqueOrThrow({ where: { key: 'teamsTranscriptRefused' } });
    await prisma.setting.update({ where: { key: 'teamsTranscriptRefused' }, data: { value: { ...(noted.value as object), at: new Date(Date.now() - 61 * 60_000).toISOString() } } });
    expect(await fetchMeetingTranscript(third.id)).toBe(true);
    expect(await teamsTranscriptStatus()).toEqual({ fetches: true });
  });

  it('a recording never asked about is asked once whatever its age, and a refusal for every transcript ends the pass', async () => {
    await prisma.user.update({ where: { id: b.users.alisa.id }, data: { microsoftId: 'owner-1' } });
    const now = new Date('2026-12-03T12:00:00Z');
    const old = await prisma.meeting.create({ data: { title: 'From August', provider: 'SHAREPOINT', sourceUrl: SHARING, occurredAt: new Date('2026-08-11T17:00:00Z'), bookedById: b.users.alisa.id } });
    const older = await prisma.meeting.create({ data: { title: 'From July', provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=2`, occurredAt: new Date('2026-07-11T17:00:00Z'), bookedById: b.users.alisa.id } });
    const off = graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { getAllTranscripts: { status: 403, body: { error: { message: 'Forbidden', innerError: { code: 'GraphAccessToTranscriptsDisabled' } } } } });
    vi.stubGlobal('fetch', off.impl);
    expect(await backfillTeamsTranscripts(now)).toBe(0);
    // One ask was refused; the other meeting was not asked about and keeps its turn.
    expect(off.asked.filter((a) => a.url.includes('getAllTranscripts')).length).toBe(1);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: older.id } })).transcriptTriedAt).toBeNull();

    // The refused one is marked, and is asked again six hours on, old as it is: both get theirs.
    const refusedOne = await prisma.meeting.findUniqueOrThrow({ where: { id: old.id } });
    expect(refusedOne.transcriptRefusedAt).not.toBeNull();
    const back = (ids: string[]) => prisma.meeting.updateMany({ where: { id: { in: ids } }, data: { transcriptTriedAt: new Date(now.getTime() - 7 * 3_600_000) } });
    await back([old.id]);
    await prisma.setting.deleteMany({ where: { key: 'teamsTranscriptRefused' } });
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']).impl);
    expect(await backfillTeamsTranscripts(now)).toBe(2);
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ transcript: VTT.trim(), transcriptRefusedAt: null });

    // The same with no Teams application access policy, which is one organizer's refusal: every
    // meeting is asked, none loses its turn, and all get theirs once the policy is there.
    await prisma.meeting.updateMany({ data: { transcript: null, transcriptFormat: null, transcriptTriedAt: null } });
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { getAllTranscripts: { status: 403, body: { error: { message: 'No application access policy found for this app.' } } } }).impl);
    expect(await backfillTeamsTranscripts(now)).toBe(0);
    expect(await prisma.meeting.count({ where: { transcriptRefusedAt: { not: null } } })).toBe(2);
    expect(await backfillTeamsTranscripts(now)).toBe(0);
    await back([old.id, older.id]);
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']).impl);
    expect(await backfillTeamsTranscripts(now)).toBe(2);
  });

  it('S01: a meeting whose recording belongs to a meeting of someone else gets no transcript, and the refusal is logged', async () => {
    // Neither the booker nor whoever saves it was on that meeting, and the transcript names neither.
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { '/this-call/content': { body: null, text: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Someone Else>Thanks for joining.\n' } }).impl);
    const m = await meeting();
    expect(await fetchMeetingTranscript(m.id, { id: b.users.karson.id, name: 'Karson' })).toBe(false);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).transcript).toBeNull();
    expect(await prisma.auditLog.findFirst({ where: { entityId: m.id, action: 'teams_transcript_fetch' } })).toEqual(expect.objectContaining({ details: expect.objectContaining({ outcome: 'denied' }) }));
  });

  it('S01: every meeting is asked for its booker and its team on the call, however it was added', async () => {
    // Nobody seeded is named as a speaker, so only Microsoft's own list of who was there counts.
    const quiet = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Someone Else>Thanks for joining.\n';
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { '/this-call/content': { body: null, text: quiet } }).impl);
    // Alisa booked it and was not there; Karson held it, and the recording is in his OneDrive.
    await prisma.user.update({ where: { id: b.users.alisa.id }, data: { microsoftId: 'booker-9' } });
    await prisma.user.update({ where: { id: b.users.karson.id }, data: { microsoftId: 'owner-1' } });
    const withKarson = (n: number, createdById: string | null) => prisma.meeting.create({ data: { title: `Call ${n}`, provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=${n}`, occurredAt: new Date('2026-08-11T17:00:00Z'), bookedById: b.users.alisa.id, createdById, attendees: { create: [{ userId: b.users.karson.id, name: 'Karson' }] } } });
    const outcome = async (id: string) => (await prisma.auditLog.findFirst({ where: { entityId: id, action: 'teams_transcript_fetch' } }))?.details;

    const imported = await withKarson(1, null);
    await prisma.baserowMeetingRow.create({ data: { tableId: 2847, rowId: 1, status: 'IMPORTED', meetingId: imported.id } });
    expect(await fetchMeetingTranscript(imported.id)).toBe(true);
    expect(await outcome(imported.id)).toEqual(expect.objectContaining({ outcome: 'given', viewers: expect.arrayContaining([b.users.alisa.id, b.users.karson.id]) }));

    // The same meeting added by hand by someone who was not on it (owner, 3 Dec 2026: "it should be
    // automatic"): Karson, listed on the call, was there, so it arrives all the same.
    const byHand = await withKarson(2, b.users.alisa.id);
    expect(await fetchMeetingTranscript(byHand.id)).toBe(true);
    expect(await outcome(byHand.id)).toEqual(expect.objectContaining({ outcome: 'given', viewers: expect.arrayContaining([b.users.alisa.id, b.users.karson.id]) }));

    // And when someone else saves it later: they, the booker and the team are all asked for.
    await prisma.meeting.update({ where: { id: byHand.id }, data: { transcript: null, transcriptFormat: null } });
    expect(await fetchMeetingTranscript(byHand.id, { id: b.users.leigh.id, name: 'Leigh' })).toBe(true);

    // Nobody listed was on that meeting: nothing is handed over, as before.
    const strangers = await prisma.meeting.create({ data: { title: 'Call 3', provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=3`, occurredAt: new Date('2026-08-11T17:00:00Z'), bookedById: b.users.alisa.id, createdById: b.users.alisa.id, attendees: { create: [{ userId: b.users.leigh.id, name: 'Leigh' }] } } });
    expect(await fetchMeetingTranscript(strangers.id)).toBe(false);
    expect(await outcome(strangers.id)).toEqual(expect.objectContaining({ outcome: 'denied' }));
  });

  it('S04: Microsoft refusing one organizer does not stop transcripts for the other meetings', async () => {
    await prisma.user.update({ where: { id: b.users.alisa.id }, data: { microsoftId: 'owner-1' } });
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { getAllTranscripts: { status: 403, body: { error: { message: 'No application access policy found for this app.' } } } }).impl);
    const first = await meeting();
    expect(await fetchMeetingTranscript(first.id)).toBe(false);
    // Settings still says what Microsoft answered.
    expect(await teamsTranscriptStatus()).toEqual({ fetches: false, why: 'Microsoft refused: No Teams application access policy lets the app read meetings' });
    const ms = graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']);
    vi.stubGlobal('fetch', ms.impl);
    const other = await prisma.meeting.create({ data: { title: 'Another', provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=2`, occurredAt: new Date('2026-08-12T17:00:00Z'), bookedById: b.users.alisa.id } });
    expect(await fetchMeetingTranscript(other.id)).toBe(true);
    expect(await teamsTranscriptStatus()).toEqual({ fetches: true });
  });

  it('S16, S17: a 429 stops the pass and is not counted as an answer; an old recording is asked once a day, not every six hours', async () => {
    await prisma.user.update({ where: { id: b.users.alisa.id }, data: { microsoftId: 'owner-1' } });
    const now = new Date('2026-08-20T12:00:00Z');
    const recent = await prisma.meeting.create({ data: { title: 'Recent', provider: 'SHAREPOINT', sourceUrl: SHARING, occurredAt: new Date('2026-08-19T17:00:00Z'), bookedById: b.users.alisa.id } });
    const older = await prisma.meeting.create({ data: { title: 'Older', provider: 'SHAREPOINT', sourceUrl: `${SHARING}&x=3`, occurredAt: new Date('2026-08-11T17:00:00Z'), bookedById: b.users.alisa.id, transcriptTriedAt: new Date(now.getTime() - 7 * 3_600_000) } });
    const throttled = graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All'], { '/drives/': { status: 429, body: {} } });
    vi.stubGlobal('fetch', throttled.impl);
    expect(await backfillTeamsTranscripts(now)).toBe(0);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: recent.id } })).transcriptTriedAt).toBeNull();
    // The older one was tried 7 hours ago: not yet.
    expect(throttled.asked.filter((a) => a.url.includes('/drives/')).length).toBe(1);
    resetGraphThrottle();
    const ms = graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']);
    vi.stubGlobal('fetch', ms.impl);
    await backfillTeamsTranscripts(now);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: older.id } })).transcriptTriedAt?.getTime()).toBe(now.getTime() - 7 * 3_600_000);
  });

  it('never replaces a transcript someone already added', async () => {
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']).impl);
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: { transcript: 'Pasted by hand' } });
    expect(await fetchMeetingTranscript(m.id)).toBe(false);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).transcript).toBe('Pasted by hand');
  });
});

describe('Activity says what the transcript match saw', () => {
  it('S05: the result, the video length and the nearest transcript', async () => {
    const { describeAudit } = await import('@/lib/audit-format');
    const words = describeAudit('teams_transcript_fetch', { outcome: 'none', videoS: 1828, match: [{ listed: 3, fitted: 0, nearestStartedAfterSavedS: -1950, nearestLengthOffS: 115 }] }, 'Cadence', 'meeting');
    expect(words.title).toBe('Teams transcript asked of Microsoft by Cadence');
    expect(words.fields).toEqual([
      { label: 'Result', value: 'No matching transcript' },
      { label: 'Video', value: '30:28' },
      { label: 'Teams listed', value: '3 transcripts, 0 fitted; nearest 1:55 longer, started 32:30 before the recording' },
    ]);
  });
});
