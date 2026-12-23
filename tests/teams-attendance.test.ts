import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { getSettings, invalidateSettingsCache, isExternalEmail, saveSettingsSection } from '@/lib/settings';
import { addTeamsAttendees, attendanceForFile, attendanceForLink, backfillTeamsAttendance, isNotetaker, recordsFrom, reportFor, teamsAttendanceStatus } from '@/lib/meetings/teams-attendance';
import { afterMeetingChange, attendanceSkip } from '@/lib/meetings/create';
import { resetGraphThrottle } from '@/lib/meetings/sharepoint-player';
import { triedLines, type AttendanceProblem } from '@/lib/meetings/teams-attendance-tickets';
import type { MatchNote } from '@/lib/meetings/teams-transcript';
import { env } from '@/lib/env';

/**
 * Who was there, from Teams' attendance list (owner, 15 December 2026): "auto filling the
 * participants who are external and people who are from our company", complementing what the
 * meeting has, never removing or replacing it; a guest not in the CRM is shown as such.
 */
const SHARING = 'https://glynac-my.sharepoint.com/:v:/g/personal/alisa_acumen-strategy_com/EYx1abc?e=Zt9q';
const SITE = 'https://glynac-my.sharepoint.com/personal/alisa_acumen-strategy_com';
const UNIQUE = '88a4d11b-3f06-4bff-a726-8576be121d20';
const FILE = { driveId: 'b!drive', createdAt: '2026-08-11T15:01:00Z', durationMs: 30 * 60_000 };
const item = { name: 'Alisa and Lloyd-20260811_150100-Meeting Recording.mp4', file: { mimeType: 'video/mp4' }, sharepointIds: { siteUrl: SITE, listItemUniqueId: UNIQUE }, createdDateTime: FILE.createdAt, video: { duration: FILE.durationMs }, parentReference: { driveId: FILE.driveId } };
const transcript = { createdDateTime: '2026-08-11T15:01:30Z', endDateTime: '2026-08-11T15:30:40Z', meetingId: 'm', transcriptContentUrl: 'https://graph.example/v1.0/users/owner-1/onlineMeetings/m/transcripts/this-call/content' };
const accessToken = (roles: string[]) => `h.${Buffer.from(JSON.stringify({ roles })).toString('base64url')}.s`;
const ALL = ['Files.Read.All', 'OnlineMeetingTranscript.Read.All', 'OnlineMeetingArtifact.Read.All'];
/** A call recorded without a transcript: Microsoft lists its recording, dated as the video is. */
const recording = { createdDateTime: '2026-08-11T15:01:05Z', endDateTime: '2026-08-11T15:31:02Z', meetingId: 'm', recordingContentUrl: 'https://graph.example/v1.0/users/owner-1/onlineMeetings/m/recordings/r1/content' };

// A weekly meeting: last week's occurrence and this one share the meeting id.
const REPORTS = { value: [
  { id: 'last-week', meetingStartDateTime: '2026-08-04T15:00:00Z', meetingEndDateTime: '2026-08-04T15:35:00Z' },
  { id: 'this-week', meetingStartDateTime: '2026-08-11T14:58:00Z', meetingEndDateTime: '2026-08-11T15:33:00Z' },
] };
const rec = (email: string | null, name: string, id: string | null = null) => ({ emailAddress: email, identity: { id, displayName: name }, role: 'Attendee', totalAttendanceInSeconds: 1800 });
const pageOne = (base: string) => ({
  value: [
    rec('alisa@acumen-strategy.com', 'Alisa Senior', 'owner-1'),
    rec('karson@cadence.local', 'Karson X', 'k-ms'),
    rec('sam@tbt.ai', 'Sam Colleague'),
    rec('Lloyd@HarborCap.com', 'Lloyd Banks'),
  ],
  '@odata.nextLink': `${base}/v1.0/users/owner-1/onlineMeetings/m/attendanceReports/this-week/attendanceRecords?$skiptoken=2`,
});
const PAGE_ONE = pageOne('https://graph.example');
const PAGE_TWO = { value: [rec('nina@otherfirm.com', 'Nina Guest'), rec(null, 'Dial-in Guest'), rec('', 'Fireflies.ai Notetaker'), rec('karson@cadence.local', 'Karson X', 'k-ms')] };

type Reply = { status?: number; body: unknown; text?: string };
/** Microsoft played here: each request answered by the first route whose key its URL contains. */
function microsoft(routes: Record<string, Reply>) {
  const asked: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response('{}', { status: 404 });
    const r = routes[key];
    return new Response(r.text ?? JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { impl, asked };
}
/**
 * Microsoft's answers. `extra` replaces an answer in place, so the more particular routes still match
 * first; a route of its own (a more particular address) is matched before all of them.
 */
const routes = (extra: Record<string, Reply> = {}, base = 'https://graph.example'): Record<string, Reply> => {
  const defaults: Record<string, Reply> = {
    '$skiptoken=2': { body: PAGE_TWO },
    '/attendanceReports/this-week/attendanceRecords': { body: pageOne(base) },
    '/onlineMeetings/m/attendanceReports': { body: REPORTS },
    '/drives/': { body: { owner: { user: { id: 'owner-1' } } } },
    getAllTranscripts: { body: { value: [transcript] } },
  };
  return { ...Object.fromEntries(Object.entries(extra).filter(([k]) => !(k in defaults))), ...defaults, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k in defaults)) };
};

describe('reading an attendance list', () => {
  it('takes the occurrence the recording was made in, among a recurring meeting’s', () => {
    expect(reportFor(REPORTS.value, FILE.createdAt)).toBe('this-week');
    expect(reportFor(REPORTS.value, '2026-08-04T15:20:00Z')).toBe('last-week');
    // A recording made on a day the meeting did not run has no list.
    expect(reportFor(REPORTS.value, '2026-08-07T15:00:00Z')).toBeNull();
    expect(reportFor('nonsense', FILE.createdAt)).toBeNull();
  });

  it('keeps each person by name, lowercased address and Microsoft id, and knows a note-taking app', () => {
    const rows = recordsFrom([...PAGE_ONE.value, ...PAGE_TWO.value, { identity: null }, rec('not an address', '')]);
    expect(rows).toContainEqual({ name: 'Lloyd Banks', email: 'lloyd@harborcap.com', microsoftId: null });
    expect(rows).toContainEqual({ name: 'Dial-in Guest', email: null, microsoftId: null });
    expect(rows).toContainEqual({ name: 'Alisa Senior', email: 'alisa@acumen-strategy.com', microsoftId: 'owner-1' });
    expect(rows.filter(isNotetaker).map((r) => r.name)).toEqual(['Fireflies.ai Notetaker']);
    expect(rows.find((r) => r.name === 'Nina Guest') && isNotetaker(rows.find((r) => r.name === 'Nina Guest')!)).toBe(false);
  });

  it('knows a note-taking app that spells its name with look-alike letters', () => {
    const bot = (name: string) => isNotetaker({ name, email: null, microsoftId: null });
    // Seen on production, 24 Dec 2026: Cyrillic a, s, o and e.
    expect(bot("B\u0430rry'\u0455 N\u043et\u0435t\u0430k\u0435r")).toBe(true);
    expect(bot('\u{1d40d}\u{1d428}\u{1d42d}\u{1d41e}\u{1d42d}\u{1d41a}\u{1d424}\u{1d41e}\u{1d42b}')).toBe(true);
    expect(bot('Note\u200btaker')).toBe(true);
    expect(bot('\u0424\u0438\u0440\u0435\u0444\u043b\u0430\u0439')).toBe(false);
    expect(bot('\u0410\u043d\u043d\u0430 \u041f\u0435\u0442\u0440\u043e\u0432\u0430')).toBe(false);
    expect(bot('Ren\u00e9e Nakamura')).toBe(false);
  });

  it('follows the pages of a long list, and only to Graph', async () => {
    const ms = microsoft(routes());
    const got = await attendanceForFile(FILE, [], 'tok', ms.impl, 'https://graph.example');
    expect(got && 'records' in got ? got.records.length : null).toBe(8);
    expect(ms.asked.some((u) => u.includes('/attendanceReports/last-week'))).toBe(false);
    const elsewhere = microsoft(routes({ '/attendanceReports/this-week/attendanceRecords': { body: { ...PAGE_ONE, '@odata.nextLink': 'https://evil.example/steal?$skiptoken=2' } } }));
    const one = await attendanceForFile(FILE, [], 'tok', elsewhere.impl, 'https://graph.example');
    expect(one && 'records' in one ? one.records.length : null).toBe(4);
    expect(elsewhere.asked.some((u) => u.startsWith('https://evil.example'))).toBe(false);
  });

  it('hands the list to whoever asks: who is named only helps find the call (owner, 23 Dec 2026)', async () => {
    expect(await attendanceForFile(FILE, ['outsider-3'], 'tok', microsoft(routes()).impl, 'https://graph.example')).toMatchObject({ records: expect.any(Array) });
  });

  it('finds a call with no transcript through its recording, once the app may list recordings (owner, 23 Dec 2026)', async () => {
    const noTranscript = { getAllTranscripts: { body: { value: [] } }, getAllRecordings: { body: { value: [recording] } } };
    const ms = microsoft(routes(noTranscript));
    const got = await attendanceForFile(FILE, [], 'tok', ms.impl, 'https://graph.example', [], { recordings: true });
    expect(got && 'records' in got ? got.meeting : null).toEqual({ organizerId: 'owner-1', meetingId: 'm', transcriptUrl: null, owner: 'owner-1' });
    expect(ms.asked.find((u) => u.includes('getAllRecordings'))).toBe("https://graph.example/v1.0/users/owner-1/onlineMeetings/getAllRecordings(meetingOrganizerUserId='owner-1',startDateTime=2026-08-11T13:01:00Z,endDateTime=2026-08-11T17:31:00Z)");
    // Without the permission recordings are not asked: not found, as before.
    const without = microsoft(routes(noTranscript));
    expect(await attendanceForFile(FILE, [], 'tok', without.impl, 'https://graph.example')).toEqual({ missing: expect.stringContaining('no transcript that started'), cause: 'no_match' });
    expect(without.asked.some((u) => u.includes('getAllRecordings'))).toBe(false);
    // A refused recordings list is no refusal of the call: it is just not found that way.
    const refused = microsoft(routes({ ...noTranscript, getAllRecordings: { status: 403, body: { error: { message: 'No application access policy found for this app.' } } } }));
    const refusedNotes: MatchNote[] = [];
    expect(await attendanceForFile(FILE, [], 'tok', refused.impl, 'https://graph.example', refusedNotes, { recordings: true })).toEqual({ missing: expect.stringContaining('no transcript or recording'), cause: 'no_match' });
    // But said, for Activity and the ticket (24 Dec 2026).
    expect(refusedNotes).toContainEqual({ listed: 0, fitted: 0, of: 'recordings', refused: 403 });
    expect(triedLines({ cause: 'no_match', why: 'x', url: SHARING, since: FILE.createdAt, at: FILE.createdAt, organizers: [], widened: false, match: refusedNotes }, 1)).toEqual(expect.arrayContaining(['Microsoft would not list the recordings of 1 of the people asked (403).']));
    expect(triedLines({ cause: 'no_match', why: 'x', url: SHARING, since: FILE.createdAt, at: FILE.createdAt, organizers: [], widened: false, match: refusedNotes }, 1).some((l) => l.startsWith('Teams listed 0 recordings'))).toBe(false);
    const { describeAudit } = await import('@/lib/audit-format');
    expect(describeAudit('teams_attendance_fetch', { outcome: 'missing', match: [{ listed: 2, fitted: 0, nearestStartedAfterSavedS: 90, nearestLengthOffS: -75 }, { listed: 1, fitted: 0, of: 'recordings', nearestStartedAfterSavedS: -30, nearestLengthOffS: 400 }, { listed: 0, fitted: 0, of: 'recordings', refused: 403 }] }, 'Rahul', 'meeting').fields).toEqual([
      { label: 'Result', value: 'No attendance list' },
      { label: 'Transcripts', value: '2 transcripts, 0 fitted; nearest 1:15 shorter, started 1:30 after the recording' },
      { label: 'Recordings, organizer 1', value: '1 recording, 0 fitted; nearest 6:40 longer, started 0:30 before the recording' },
      { label: 'Recordings, organizer 2', value: 'Microsoft would not list them (403)' },
    ]);
    // A transcript found first is used, and recordings are not asked.
    const both = microsoft(routes({ getAllRecordings: { body: { value: [recording] } } }));
    const first = await attendanceForFile(FILE, [], 'tok', both.impl, 'https://graph.example', [], { recordings: true });
    expect(first && 'records' in first ? first.meeting.transcriptUrl : null).toBe(transcript.transcriptContentUrl);
    expect(both.asked.some((u) => u.includes('getAllRecordings'))).toBe(false);
  });

  it('says why when there is no list to take, and passes on a refusal', async () => {
    const none = await attendanceForFile(FILE, [], 'tok', microsoft(routes({ getAllTranscripts: { body: { value: [] } } })).impl, 'https://graph.example');
    expect(none).toEqual({ missing: expect.stringContaining('could not find the Teams meeting'), cause: 'no_match' });
    const notYet = await attendanceForFile(FILE, [], 'tok', microsoft(routes({ '/onlineMeetings/m/attendanceReports': { body: { value: [REPORTS.value[0]] } } })).impl, 'https://graph.example');
    expect(notYet).toEqual({ missing: expect.stringContaining('no attendance list for this meeting yet'), cause: 'no_list' });
    const refused = await attendanceForFile(FILE, [], 'tok', microsoft(routes({ '/onlineMeetings/m/attendanceReports': { status: 403, body: { error: { message: 'No application access policy found for this app.' } } } })).impl, 'https://graph.example');
    expect(refused).toEqual({ refused: 'No Teams application access policy lets the app read meetings', wide: false });
  });
});

describe('a saved meeting gets who was there from Teams', () => {
  let b: Basics;
  const signIn = async () => {
    const { signIn } = await getSettings();
    // A new secret is a new token, so the roles below are read afresh.
    await saveSettingsSection('signIn', { ...signIn, microsoftClientId: '11111111-1111-4111-8111-111111111111', microsoftTenantId: '22222222-2222-4222-8222-222222222222', microsoftClientSecret: `secret-${Math.random()}` });
  };
  beforeEach(async () => {
    await resetDb(); b = await seedBasics();
    await signIn();
    // The recording is in Alisa's own OneDrive: she organized it.
    await prisma.user.update({ where: { id: b.users.alisa.id }, data: { microsoftId: 'owner-1' } });
    await prisma.personCache.create({ data: { id: 'p-lloyd', firstName: 'Lloyd', lastName: 'Banks', email: 'lloyd@harborcap.com', companyName: 'Harbor Capital' } });
  });
  afterEach(() => { vi.unstubAllGlobals(); resetGraphThrottle(); });

  const graph = (roles: string[], extra: Record<string, Reply> = {}) => microsoft({
    '/oauth2/v2.0/token': { body: { access_token: accessToken(roles) } },
    '/v1.0/shares/': { body: item },
    ...routes(extra, env().MICROSOFT_GRAPH_URL.replace(/\/+$/, '')),
  });
  const meeting = (data: { sourceUrl?: string; occurredAt?: Date; bookedById?: string; withAlisa?: boolean } = {}) => prisma.meeting.create({ data: {
    title: 'Alisa and Lloyd', provider: 'SHAREPOINT', sourceUrl: data.sourceUrl ?? SHARING, occurredAt: data.occurredAt ?? new Date('2026-08-11T17:00:00Z'), bookedById: data.bookedById ?? b.users.alisa.id,
    attendees: data.withAlisa === false ? undefined : { create: [{ userId: b.users.alisa.id, name: 'Alisa Senior', email: b.users.alisa.email, external: false }] },
  } });
  const people = async (id: string) => (await prisma.meetingAttendee.findMany({ where: { meetingId: id }, orderBy: { name: 'asc' } })).map((a) => ({ name: a.name, user: a.userId, person: a.personId, prospect: a.prospect, external: a.external }));

  it('takes off guests the look-alike note-taker got onto (migration 20261224120000)', async () => {
    const m = await meeting();
    const guest = (name: string, more: { email?: string; prospect?: boolean } = {}) => prisma.meetingAttendee.create({ data: { meetingId: m.id, name, external: true, ...more } });
    await guest("Bаrry'ѕ Nоtеtаkеr");
    await guest('Анна Петрова');
    // Plain Latin is left alone: typed by someone, or from before; the fill already keeps such apps out.
    await guest('Fireflies.ai Notetaker');
    await guest('Nоtetaker with an address', { email: 'x@harborcap.com' });
    const dir = fs.readdirSync(path.join(process.cwd(), 'prisma/migrations')).find((d) => d.startsWith('20261224120000_'))!;
    await prisma.$executeRawUnsafe(fs.readFileSync(path.join(process.cwd(), 'prisma/migrations', dir, 'migration.sql'), 'utf8'));
    expect((await people(m.id)).map((p) => p.name ?? '').sort()).toEqual(['Alisa Senior', 'Fireflies.ai Notetaker', 'Nоtetaker with an address', 'Анна Петрова'].sort());
  });

  it('adds the team, the prospects and the guests it lacks, keeps whoever is there, and leaves out note-takers', async () => {
    const ms = graph(ALL);
    vi.stubGlobal('fetch', ms.impl);
    const m = await meeting();
    const r = await addTeamsAttendees(m.id);
    // A colleague is named as Cadence knows them, not as Teams shows them.
    expect(r).toEqual({ ok: true, added: ['Karson Reed', 'Sam Colleague', 'Lloyd Banks', 'Nina Guest', 'Dial-in Guest'], listed: 7 });
    expect(await people(m.id)).toEqual([
      { name: 'Alisa Senior', user: b.users.alisa.id, person: null, prospect: false, external: false },
      { name: 'Dial-in Guest', user: null, person: null, prospect: false, external: true },
      { name: 'Karson Reed', user: b.users.karson.id, person: null, prospect: false, external: false },
      { name: 'Lloyd Banks', user: null, person: 'p-lloyd', prospect: true, external: true },
      { name: 'Nina Guest', user: null, person: null, prospect: false, external: true },
      // tbt.ai is one of our own domains: a colleague without Cadence access stays on our side.
      { name: 'Sam Colleague', user: null, person: null, prospect: false, external: false },
    ]);
    const saved = await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } });
    expect(saved.teamsAttendanceAt).not.toBeNull();
    expect(saved.teamsAttendanceUrl).toBe(SHARING);
    // The prospect's company becomes the meeting's account, since it had none.
    expect(saved.companyName).toBe('Harbor Capital');
    expect(await prisma.auditLog.count({ where: { entityId: m.id, action: 'teams_attendance_fetch' } })).toBe(1);
    expect(await prisma.auditLog.findFirst({ where: { entityId: m.id, action: 'teams_attendees_added' } })).toMatchObject({ details: expect.objectContaining({ added: 5, prospects: 1, team: 1, guests: 3 }) });
  });

  it('adds a recording’s list once: someone taken off stays off, and the button adds them back', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const m = await meeting();
    await addTeamsAttendees(m.id, null, { onlyIfNotDone: true });
    await prisma.meetingAttendee.deleteMany({ where: { meetingId: m.id, name: 'Nina Guest' } });
    // After a save, and in the worker's pass: done already.
    expect(await addTeamsAttendees(m.id, null, { onlyIfNotDone: true })).toEqual({ ok: true, added: [], listed: 0 });
    expect((await people(m.id)).some((p) => p.name === 'Nina Guest')).toBe(false);
    // "Check Teams attendance": whoever is missing now.
    expect(await addTeamsAttendees(m.id, { id: b.users.alisa.id, name: 'Alisa' })).toEqual({ ok: true, added: ['Nina Guest'], listed: 7 });
    expect(await addTeamsAttendees(m.id, { id: b.users.alisa.id, name: 'Alisa' })).toEqual({ ok: true, added: [], listed: 7 });
    // A new recording link is a new list.
    await prisma.meeting.update({ where: { id: m.id }, data: { sourceUrl: `${SHARING}&x=2` } });
    await prisma.meetingAttendee.deleteMany({ where: { meetingId: m.id, name: 'Nina Guest' } });
    expect(await addTeamsAttendees(m.id, null, { onlyIfNotDone: true })).toEqual({ ok: true, added: ['Nina Guest'], listed: 7 });
  });

  it('fills the form when the link is pasted: our team and the prospects, the rest named for the save', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const r = await attendanceForLink(SHARING, { by: { id: b.users.alisa.id, name: 'Alisa' }, bookedById: null, teamIds: [] });
    expect(r).toMatchObject({ ok: true, listed: 7 });
    if (!r.ok) throw new Error('no list');
    expect(r.team.map((t) => t.name).sort()).toEqual(['Alisa Marsh', 'Karson Reed']);
    expect(r.prospects).toEqual([expect.objectContaining({ personId: 'p-lloyd', name: 'Lloyd Banks', companyName: 'Harbor Capital' })]);
    expect(r.others.sort()).toEqual(['Dial-in Guest', 'Nina Guest', 'Sam Colleague']);
    // Nothing is saved but the ask itself.
    expect(await prisma.meeting.count()).toBe(0);
    expect(await prisma.auditLog.findFirst({ where: { entityId: 'pasted-link', action: 'teams_attendance_fetch' } })).toMatchObject({ details: expect.objectContaining({ outcome: 'given', people: 8 }) });
  });

  it('says why the form gets nobody from Teams', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    // Leigh was not on the call and nobody else is named yet: the list is hers all the same (owner, 23 Dec 2026).
    expect(await attendanceForLink(SHARING, { by: { id: b.users.leigh.id, name: 'Leigh' }, bookedById: null, teamIds: [] })).toMatchObject({ ok: true, prospects: [expect.objectContaining({ personId: 'p-lloyd' })] });
    // Not found among the meetings of whoever is named so far: the form asks again when Booked by or the team changes.
    vi.stubGlobal('fetch', graph(ALL, { getAllTranscripts: { body: { value: [] } } }).impl);
    expect(await attendanceForLink(SHARING, { by: { id: b.users.alisa.id, name: 'Alisa' }, bookedById: null, teamIds: [] })).toEqual({ ok: false, why: expect.stringContaining('looks again when you pick who booked it'), again: true });
    // No list yet is not about who is named: nothing to ask again for.
    vi.stubGlobal('fetch', graph(ALL, { '/onlineMeetings/m/attendanceReports': { body: { value: [REPORTS.value[0]] } } }).impl);
    expect(await attendanceForLink(SHARING, { by: { id: b.users.alisa.id, name: 'Alisa' }, bookedById: null, teamIds: [] })).toEqual({ ok: false, why: expect.stringContaining('asks again after you save') });
    // Not allowed to ask: Settings says why, the form says nothing.
    await signIn();
    vi.stubGlobal('fetch', graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']).impl);
    expect(await attendanceForLink(SHARING, { by: { id: b.users.alisa.id, name: 'Alisa' }, bookedById: null, teamIds: [] })).toEqual({ ok: false, why: null });
  });

  it('leaves off after the save whoever the form showed from Teams and was taken off; the button adds them back', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: attendanceSkip(SHARING, { userIds: [b.users.karson.id], personIds: ['p-lloyd'] }) });
    expect(await addTeamsAttendees(m.id, null, { onlyIfNotDone: true })).toEqual({ ok: true, added: ['Sam Colleague', 'Nina Guest', 'Dial-in Guest'], listed: 7 });
    expect(await addTeamsAttendees(m.id, { id: b.users.alisa.id, name: 'Alisa' })).toEqual({ ok: true, added: ['Karson Reed', 'Lloyd Banks'], listed: 7 });
    // Kept for the link it was read for: a new link's list is read whole.
    const other = await meeting({ sourceUrl: `${SHARING}&x=2` });
    await prisma.meeting.update({ where: { id: other.id }, data: attendanceSkip(SHARING, { userIds: [b.users.karson.id], personIds: [] }) });
    expect((await addTeamsAttendees(other.id, null, { onlyIfNotDone: true }))).toMatchObject({ ok: true, added: expect.arrayContaining(['Karson Reed']) });
    expect(attendanceSkip(SHARING, { userIds: [], personIds: [] })).toEqual({});
  });

  it('runs after a meeting is saved', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const m = await meeting();
    await afterMeetingChange(m.id, []);
    expect((await people(m.id)).length).toBe(6);
  });

  it('asks nothing while the app lacks the permission, and Settings says which one', async () => {
    const ms = graph(['Files.Read.All', 'OnlineMeetingTranscript.Read.All']);
    vi.stubGlobal('fetch', ms.impl);
    const m = await meeting();
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: false, why: expect.stringContaining('Settings > Sign-in') });
    expect(ms.asked.some((u) => u.includes('attendanceReports'))).toBe(false);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).teamsAttendanceTriedAt).toBeNull();
    expect(await teamsAttendanceStatus()).toEqual({ fills: false, why: 'The app needs the OnlineMeetingArtifact.Read.All application permission' });
    await signIn();
    vi.stubGlobal('fetch', graph(ALL).impl);
    expect(await teamsAttendanceStatus()).toEqual({ fills: true, note: 'Calls recorded without a Teams transcript are not found until the app holds the OnlineMeetingRecording.Read.All application permission.' });
    await signIn();
    vi.stubGlobal('fetch', graph([...ALL, 'OnlineMeetingRecording.Read.All']).impl);
    expect(await teamsAttendanceStatus()).toEqual({ fills: true, note: null });
  });

  it('fills a saved call recorded without a transcript once the app may list recordings, and the ticket says what was listed', async () => {
    const noTranscript = { getAllTranscripts: { body: { value: [] } }, getAllRecordings: { body: { value: [recording] } } };
    vi.stubGlobal('fetch', graph(ALL, noTranscript).impl);
    const m = await meeting();
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: false, why: expect.stringContaining('no transcript that started') });
    await signIn();
    vi.stubGlobal('fetch', graph([...ALL, 'OnlineMeetingRecording.Read.All'], noTranscript).impl);
    expect(await addTeamsAttendees(m.id)).toMatchObject({ ok: true, added: expect.arrayContaining(['Karson Reed', 'Lloyd Banks']) });
    // Nothing near it in either list: the ticket names both.
    const other = await meeting({ sourceUrl: `${SHARING}&x=2` });
    vi.stubGlobal('fetch', graph([...ALL, 'OnlineMeetingRecording.Read.All'], { getAllTranscripts: { body: { value: [] } }, getAllRecordings: { body: { value: [] } } }).impl);
    expect(await addTeamsAttendees(other.id)).toEqual({ ok: false, why: expect.stringContaining('no transcript or recording') });
    const problem = (await prisma.meeting.findUniqueOrThrow({ where: { id: other.id } })).teamsAttendanceProblem as { match: { of?: string }[] };
    expect(problem.match.map((n) => n.of ?? 'transcripts')).toEqual(expect.arrayContaining(['transcripts', 'recordings']));
    expect(triedLines(problem as unknown as AttendanceProblem, 1)).toEqual(expect.arrayContaining(['Teams listed 0 transcripts around the recording; none started and ended with it.', 'Teams listed 0 recordings around the recording; none started and ended with it.']));
  });

  it('fills the list though nobody the meeting names was on the call (owner, 23 Dec 2026)', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    // Booked by Leigh, who was not on the call; Alisa (the organizer) is not on this meeting in Cadence.
    const m = await meeting({ bookedById: b.users.leigh.id, withAlisa: false });
    expect(await addTeamsAttendees(m.id)).toMatchObject({ ok: true, added: expect.arrayContaining(['Alisa Marsh', 'Lloyd Banks']) });
    expect(await prisma.auditLog.findFirst({ where: { entityId: m.id, action: 'teams_attendance_fetch' } })).toMatchObject({ details: expect.objectContaining({ outcome: 'given', viewers: [b.users.leigh.id] }) });
  });

  it("keeps the meeting's account: someone in the CRM at another firm comes in as a person, not a prospect", async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const [harbor, smith] = await Promise.all([
      prisma.companyCache.create({ data: { id: 'co-harbor', name: 'Harbor Capital' } }),
      prisma.companyCache.create({ data: { id: 'co-smith', name: 'Smith LLP' } }),
    ]);
    await prisma.personCache.update({ where: { id: 'p-lloyd' }, data: { companyId: smith.id, companyName: smith.name } });
    await prisma.personCache.create({ data: { id: 'p-alice', firstName: 'Alice', lastName: 'Harbor', email: 'alice@harbor.example', companyId: harbor.id, companyName: harbor.name } });
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: { companyId: harbor.id, companyName: harbor.name, attendees: { create: [{ personId: 'p-alice', name: 'Alice Harbor', email: 'alice@harbor.example', external: true, prospect: true }] } } });
    await addTeamsAttendees(m.id);
    expect((await people(m.id)).find((p) => p.name === 'Lloyd Banks')).toMatchObject({ person: 'p-lloyd', prospect: false });
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ companyId: harbor.id, companyName: 'Harbor Capital' });
    // The ten-minute check works the account out from the prospects: still Harbor Capital.
    const { refreshMeetingAccounts } = await import('@/lib/meetings/account');
    await refreshMeetingAccounts();
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ companyId: harbor.id });
  });

  it('a colleague without Cadence access is never made one of the team, so later saves still work', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    // The CRM sync makes an inactive account for every workspace member.
    await prisma.user.create({ data: { email: 'sam@tbt.ai', name: 'Sam Colleague', role: 'JUNIOR_FO', active: false, passwordHash: '' } });
    const m = await meeting();
    await addTeamsAttendees(m.id);
    expect((await people(m.id)).find((p) => p.name === 'Sam Colleague')).toMatchObject({ user: null, external: false });
    // Kept as a guest by every save after, not linked to the inactive account.
    const { resolveAttendees } = await import('@/lib/meetings/attendees');
    expect((await resolveAttendees([{ name: 'Sam Colleague', email: 'sam@tbt.ai' }], null))[0]).toMatchObject({ userId: null, external: false });
  });

  it("finds a colleague by their one exact name when Teams shows an address Cadence does not know, and adds nobody twice", async () => {
    vi.stubGlobal('fetch', graph(ALL, { '/attendanceReports/this-week/attendanceRecords': { body: { value: [
      rec('alisa@acumen-strategy.com', 'Alisa Senior', 'owner-1'),
      // Karson's mailbox, which is neither his login nor an alias, and twice.
      rec('karson.reed@acumen-strategy.com', 'Karson Reed'),
      rec('kreed@acumen-strategy.com', 'Karson Reed'),
      // On the meeting already by name only (an import's guest).
      rec('nina@otherfirm.com', 'Nina Guest'),
      rec('bot@fireflies.ai', 'Alisa’s assistant'),
    ] } } }).impl);
    const m = await meeting();
    await prisma.meetingAttendee.create({ data: { meetingId: m.id, name: 'Nina Guest', external: true } });
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: true, added: ['Karson Reed'], listed: 4 });
    expect((await people(m.id)).find((p) => p.name === 'Karson Reed')).toMatchObject({ user: b.users.karson.id });
  });

  it('a save worked out before Teams added people is refused instead of saving over them', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const m = await meeting();
    const { AttendeesChanged, attendeesKey, holdAttendees } = await import('@/lib/meetings/attendees');
    const read = await prisma.meetingAttendee.findMany({ where: { meetingId: m.id } });
    const opened = attendeesKey(read);
    // The same people saved again as new rows (a save that changed only the title) is the same list.
    expect(attendeesKey(read.map((a) => ({ ...a, id: 'new-row' })))).toBe(opened);
    await addTeamsAttendees(m.id);
    expect(attendeesKey(await prisma.meetingAttendee.findMany({ where: { meetingId: m.id } }))).not.toBe(opened);
    // Inside the save, with the meeting's row held: nothing is deleted.
    await expect(prisma.$transaction(async (tx) => { await holdAttendees(tx, m.id, read); await tx.meetingAttendee.deleteMany({ where: { meetingId: m.id } }); })).rejects.toBeInstanceOf(AttendeesChanged);
    expect(await prisma.meetingAttendee.count({ where: { meetingId: m.id } })).toBe(6);
  });

  it('a meeting with an account and no prospect yet keeps it: only people from that firm become prospects', async () => {
    vi.stubGlobal('fetch', graph(ALL, { '/attendanceReports/this-week/attendanceRecords': { body: { value: [
      rec('alisa@acumen-strategy.com', 'Alisa Senior', 'owner-1'),
      rec('lloyd@harborcap.com', 'Lloyd Banks'),
      rec('una@nofirm.example', 'Una Known'),
      rec('hal@harbor.example', 'Hal Harbor'),
    ] } } }).impl);
    const harbor = await prisma.companyCache.create({ data: { id: 'co-harbor', name: 'Harbor Capital' } });
    const smith = await prisma.companyCache.create({ data: { id: 'co-smith', name: 'Smith LLP' } });
    await prisma.personCache.update({ where: { id: 'p-lloyd' }, data: { companyId: smith.id, companyName: smith.name } });
    await prisma.personCache.create({ data: { id: 'p-una', firstName: 'Una', lastName: 'Known', email: 'una@nofirm.example' } });
    await prisma.personCache.create({ data: { id: 'p-hal', firstName: 'Hal', lastName: 'Harbor', email: 'hal@harbor.example', companyId: harbor.id, companyName: harbor.name } });
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: { companyId: harbor.id, companyName: harbor.name } });
    await addTeamsAttendees(m.id);
    const all = await people(m.id);
    expect(all.filter((p) => p.prospect).map((p) => p.name)).toEqual(['Hal Harbor']);
    expect(all.find((p) => p.name === 'Una Known')).toMatchObject({ person: 'p-una', prospect: false });
    const { refreshMeetingAccounts } = await import('@/lib/meetings/account');
    await refreshMeetingAccounts();
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ companyId: harbor.id });
  });

  it('adds someone Teams lists with and without an address once, and a colleague already there under their Teams address once', async () => {
    vi.stubGlobal('fetch', graph(ALL, { '/attendanceReports/this-week/attendanceRecords': { body: { value: [
      rec('alisa@acumen-strategy.com', 'Alisa Senior', 'owner-1'),
      rec(null, 'Jane Roe'),
      rec('jane@roe.example', 'Jane Roe'),
      rec('karson.reed@acumen-strategy.com', 'Karson Reed'),
    ] } } }).impl);
    const m = await meeting();
    // Karson was added as a guest under his mailbox while he had no access to Cadence.
    await prisma.meetingAttendee.create({ data: { meetingId: m.id, name: 'Karson Reed', email: 'karson.reed@acumen-strategy.com', external: false } });
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: true, added: ['Jane Roe'], listed: 4 });
  });

  it('fixes it first: a call organized by a pod colleague not named on the meeting is found by asking the pod', async () => {
    // Karson (Alisa's pod) organized it; only Alisa, who booked it, is on the meeting.
    await prisma.user.update({ where: { id: b.users.karson.id }, data: { microsoftId: 'karson-ms' } });
    const ms = graph(ALL, {
      'users/owner-1/onlineMeetings/getAllTranscripts': { body: { value: [] } },
      'users/karson-ms/onlineMeetings/getAllTranscripts': { body: { value: [transcript] } },
    });
    vi.stubGlobal('fetch', ms.impl);
    const m = await meeting();
    const r = await addTeamsAttendees(m.id);
    expect(r).toMatchObject({ ok: true });
    expect(ms.asked.some((u) => u.includes('users/karson-ms/onlineMeetings/getAllTranscripts'))).toBe(true);
    expect(await prisma.auditLog.findFirst({ where: { entityId: m.id, action: 'teams_attendance_fetch' } })).toMatchObject({ details: expect.objectContaining({ outcome: 'given', podAsked: true }) });
  });

  it("still not filled after Cadence's tries: one ticket for Biz Ops that says what is wrong, what was tried and what to do", async () => {
    vi.stubGlobal('fetch', graph(ALL, { getAllTranscripts: { body: { value: [] } } }).impl);
    const m = await meeting();
    // The first two tries: counted, no ticket yet.
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: false, why: expect.stringContaining('could not find the Teams meeting') });
    await addTeamsAttendees(m.id);
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE' } })).toBe(0);
    const saved = await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } });
    expect(saved.teamsAttendanceTries).toBe(2);
    expect(saved.teamsAttendanceProblem).toMatchObject({ cause: 'no_match', url: SHARING });
    // A third try, half a day after the first: the ticket.
    await prisma.meeting.update({ where: { id: m.id }, data: { teamsAttendanceProblem: { ...(saved.teamsAttendanceProblem as object), since: new Date(Date.now() - 13 * 3_600_000).toISOString() } } });
    await addTeamsAttendees(m.id);
    const ticket = await prisma.ticket.findFirstOrThrow({ where: { kind: 'TEAMS_ATTENDANCE' } });
    expect(ticket).toMatchObject({ open: true, meetingId: m.id });
    expect(ticket.details).toMatchObject({ scope: 'teams', cause: 'no_match', title: 'Alisa and Lloyd', tries: 3, fix: expect.stringContaining('Edit who was there') });
    expect((ticket.details as { tried: string[] }).tried).toEqual(expect.arrayContaining([expect.stringMatching(/^Asked Microsoft 3 times/), expect.stringContaining('Alisa'), expect.stringContaining('none started and ended with it')]));
    // Biz Ops and admins hear of it in the bell.
    expect(await prisma.notification.count({ where: { kind: 'teams_attendance', userId: b.users.ria.id } })).toBe(1);
    // A fourth try brings the same ticket up to date: still one.
    await addTeamsAttendees(m.id);
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE' } })).toBe(1);
    // Fixed (the transcript is found now): the list is added and the ticket closes itself.
    vi.stubGlobal('fetch', graph(ALL).impl);
    expect(await addTeamsAttendees(m.id)).toMatchObject({ ok: true });
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ open: false, outcome: 'filled', resolution: expect.stringContaining('Filled in from Teams') });
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ teamsAttendanceTries: 0, teamsAttendanceProblem: null });
  });

  it('a ticket Biz Ops close by hand does not open again for that recording', async () => {
    vi.stubGlobal('fetch', graph(ALL, { '/onlineMeetings/m/attendanceReports': { status: 404, body: {} } }).impl);
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: { teamsAttendanceTries: 2, teamsAttendanceProblem: { cause: 'no_list', why: 'x', url: SHARING, since: new Date(Date.now() - 13 * 3_600_000).toISOString(), at: new Date().toISOString(), organizers: [], widened: false, match: [] } } });
    await addTeamsAttendees(m.id);
    const ticket = await prisma.ticket.findFirstOrThrow({ where: { kind: 'TEAMS_ATTENDANCE', meetingId: m.id } });
    expect(ticket.details).toMatchObject({ cause: 'no_list', fix: expect.stringContaining('attendance reports turned off') });
    const { closeTicket } = await import('@/lib/tickets');
    const ria = { id: b.users.ria.id, name: 'Ria', role: 'ADMIN' as const, podIds: [] };
    expect(await closeTicket(ticket.id, { note: 'Added the people by hand.', lift: false }, ria, { type: 'USER', id: ria.id, label: 'Ria' })).toMatchObject({ ok: true });
    await addTeamsAttendees(m.id);
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE', meetingId: m.id } })).toBe(1);
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).toMatchObject({ open: false, outcome: 'by_hand' });
  });

  it('something going wrong in Cadence itself is counted, and a list naming nobody is not Who was there', async () => {
    vi.stubGlobal('fetch', graph(ALL, { '/attendanceReports/this-week/attendanceRecords': { body: { value: [rec(null, 'Fireflies.ai Notetaker')] } } }).impl);
    const m = await meeting();
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: false, why: expect.stringContaining('names nobody') });
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).teamsAttendanceProblem).toMatchObject({ cause: 'empty' });
    const spy = vi.spyOn(prisma.personCache, 'findMany').mockRejectedValueOnce(new Error('database went away'));
    vi.stubGlobal('fetch', graph(ALL).impl);
    expect(await addTeamsAttendees(m.id)).toEqual({ ok: false, why: expect.stringContaining('Something went wrong in Cadence') });
    spy.mockRestore();
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ teamsAttendanceTries: 2, teamsAttendanceProblem: expect.objectContaining({ cause: 'error', why: expect.stringContaining('database went away') }) });
  });

  it('a refusal for every meeting is one ticket for Teams attendance, never a try against each meeting', async () => {
    const off = { error: { message: 'Forbidden', innerError: { code: 'GraphAccessToTranscriptsDisabled' } } };
    vi.stubGlobal('fetch', graph(ALL, { getAllTranscripts: { status: 403, body: off } }).impl);
    const m = await meeting();
    const t0 = new Date();
    expect(await addTeamsAttendees(m.id)).toMatchObject({ ok: false, why: expect.stringContaining('Microsoft refused') });
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ teamsAttendanceTries: 0 });
    await backfillTeamsAttendance(t0);
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE' } })).toBe(0);
    // Two hours on, still refused (Cadence's hourly re-ask was refused again): the one ticket.
    await backfillTeamsAttendance(new Date(t0.getTime() + 2 * 3_600_000 + 60_000));
    const down = await prisma.ticket.findFirstOrThrow({ where: { kind: 'TEAMS_ATTENDANCE' } });
    expect(down).toMatchObject({ open: true, meetingId: null, details: expect.objectContaining({ scope: 'teams-connection' }) });
    // Microsoft answers again (an hour after the refusal Cadence asks again): it closes, and the meeting is filled.
    const noted = await prisma.setting.findUniqueOrThrow({ where: { key: 'teamsAttendanceRefused' } });
    await prisma.setting.update({ where: { key: 'teamsAttendanceRefused' }, data: { value: { ...(noted.value as object), at: new Date(Date.now() - 61 * 60_000).toISOString() } } });
    vi.stubGlobal('fetch', graph(ALL).impl);
    expect(await addTeamsAttendees(m.id)).toMatchObject({ ok: true });
    await backfillTeamsAttendance(new Date(t0.getTime() + 3 * 3_600_000));
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: down.id } })).toMatchObject({ open: false, outcome: 'working' });
  });

  it("a new recording link closes the old link's ticket and starts counting afresh; a deleted meeting's ticket closes", async () => {
    vi.stubGlobal('fetch', graph(ALL, { getAllTranscripts: { body: { value: [] } } }).impl);
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: { teamsAttendanceTries: 2, teamsAttendanceProblem: { cause: 'no_match', why: 'x', url: SHARING, since: new Date(Date.now() - 13 * 3_600_000).toISOString(), at: new Date().toISOString(), organizers: [], widened: true, match: [] } } });
    await addTeamsAttendees(m.id);
    const first = await prisma.ticket.findFirstOrThrow({ where: { kind: 'TEAMS_ATTENDANCE', meetingId: m.id } });
    await prisma.meeting.update({ where: { id: m.id }, data: { sourceUrl: `${SHARING}&x=2` } });
    await addTeamsAttendees(m.id);
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ open: false, outcome: 'link_changed' });
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE', open: true } })).toBe(0);
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ teamsAttendanceTries: 1 });
    // Its ticket after all, then the meeting is deleted: the ticket closes, and it is never taken for the Teams-wide one.
    await prisma.meeting.update({ where: { id: m.id }, data: { teamsAttendanceTries: 2, teamsAttendanceProblem: { cause: 'no_match', why: 'x', url: `${SHARING}&x=2`, since: new Date(Date.now() - 13 * 3_600_000).toISOString(), at: new Date().toISOString(), organizers: [], widened: true, match: [] } } });
    await addTeamsAttendees(m.id);
    const second = await prisma.ticket.findFirstOrThrow({ where: { kind: 'TEAMS_ATTENDANCE', open: true } });
    await prisma.meeting.delete({ where: { id: m.id } });
    await backfillTeamsAttendance();
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ open: false, outcome: 'meeting_gone' });
  });

  it('a ticket Cadence closed itself (the link changed and changed back) opens again; an outage is no answer, not "no meeting"', async () => {
    vi.stubGlobal('fetch', graph(ALL, { getAllTranscripts: { body: { value: [] } } }).impl);
    const m = await meeting();
    const aged = (url: string) => prisma.meeting.update({ where: { id: m.id }, data: { teamsAttendanceTries: 2, teamsAttendanceProblem: { cause: 'no_match', why: 'x', url, since: new Date(Date.now() - 13 * 3_600_000).toISOString(), at: new Date().toISOString(), organizers: [], widened: true, match: [] } } });
    await aged(SHARING);
    await addTeamsAttendees(m.id);
    await prisma.meeting.update({ where: { id: m.id }, data: { sourceUrl: `${SHARING}&x=2` } });
    await addTeamsAttendees(m.id);
    await prisma.meeting.update({ where: { id: m.id }, data: { sourceUrl: SHARING } });
    await aged(SHARING);
    await addTeamsAttendees(m.id);
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE', meetingId: m.id, open: true } })).toBe(1);
    // Microsoft down: every organizer's list times out or fails. No answer, so no "no meeting matches" try.
    vi.stubGlobal('fetch', graph(ALL, { getAllTranscripts: { status: 503, body: {} } }).impl);
    const other = await meeting({ sourceUrl: `${SHARING}&x=9` });
    resetGraphThrottle();
    const r = await addTeamsAttendees(other.id);
    expect(r).toEqual({ ok: false, why: expect.stringContaining('did not answer') });
    resetGraphThrottle();
  });

  it("the pod's answer is the meeting's when the pod found the call", async () => {
    await prisma.user.update({ where: { id: b.users.karson.id }, data: { microsoftId: 'karson-ms' } });
    vi.stubGlobal('fetch', graph(ALL, {
      'users/owner-1/onlineMeetings/getAllTranscripts': { body: { value: [] } },
      'users/karson-ms/onlineMeetings/getAllTranscripts': { body: { value: [transcript] } },
      '/onlineMeetings/m/attendanceReports': { status: 404, body: {} },
    }).impl);
    const m = await meeting();
    await addTeamsAttendees(m.id);
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).teamsAttendanceProblem).toMatchObject({ cause: 'no_list', widened: false });
  });

  it('never fills in a declined meeting', async () => {
    vi.stubGlobal('fetch', graph(ALL).impl);
    const m = await meeting();
    await prisma.meeting.update({ where: { id: m.id }, data: { approval: 'DECLINED' } });
    expect(await addTeamsAttendees(m.id)).toMatchObject({ ok: false });
    expect(await prisma.meetingAttendee.count({ where: { meetingId: m.id } })).toBe(1);
  });

  it("the worker's pass: the last thirty days, never asked first, each asked again only after a while", async () => {
    const ms = graph(ALL);
    vi.stubGlobal('fetch', ms.impl);
    const now = new Date('2026-08-12T12:00:00Z');
    const fresh = await meeting();
    const done = await meeting({ sourceUrl: `${SHARING}&x=2` });
    await prisma.meeting.update({ where: { id: done.id }, data: { teamsAttendanceAt: now, teamsAttendanceUrl: `${SHARING}&x=2` } });
    const triedJustNow = await meeting({ sourceUrl: `${SHARING}&x=3` });
    await prisma.meeting.update({ where: { id: triedJustNow.id }, data: { teamsAttendanceTriedAt: new Date(now.getTime() - 60 * 60_000) } });
    const old = await meeting({ sourceUrl: `${SHARING}&x=4`, occurredAt: new Date('2026-06-01T17:00:00Z') });
    expect(await backfillTeamsAttendance(now)).toBe(1);
    expect(ms.asked.filter((u) => u.endsWith('/onlineMeetings/m/attendanceReports')).length).toBe(1);
    expect((await people(fresh.id)).length).toBe(6);
    for (const id of [done.id, triedJustNow.id, old.id]) expect(await prisma.meetingAttendee.count({ where: { meetingId: id } })).toBe(1);
  });
});

describe('Teams attendance stopping for every meeting', () => {
  beforeEach(async () => { await resetDb(); await seedBasics(); });

  it('is one ticket once it has lasted two hours, which Biz Ops cannot close and which closes itself', async () => {
    const { teamsDownTicket } = await import('@/lib/meetings/teams-attendance-tickets');
    const t0 = new Date('2026-12-17T08:00:00Z');
    const why = 'The app needs the OnlineMeetingArtifact.Read.All application permission';
    await teamsDownTicket(why, t0);
    await teamsDownTicket(why, new Date(t0.getTime() + 3_600_000));
    expect(await prisma.ticket.count({ where: { kind: 'TEAMS_ATTENDANCE' } })).toBe(0);
    await teamsDownTicket(why, new Date(t0.getTime() + 2 * 3_600_000));
    await teamsDownTicket(why, new Date(t0.getTime() + 3 * 3_600_000));
    const t = await prisma.ticket.findFirstOrThrow({ where: { kind: 'TEAMS_ATTENDANCE' } });
    expect(t).toMatchObject({ open: true, meetingId: null, details: expect.objectContaining({ scope: 'teams-connection', fix: expect.stringContaining('admin of Microsoft 365') }) });
    const { closeTicket } = await import('@/lib/tickets');
    const admin = await prisma.user.findFirstOrThrow({ where: { role: 'ADMIN' } });
    expect(await closeTicket(t.id, { note: 'x', lift: false }, { id: admin.id, name: admin.name, role: 'ADMIN', podIds: [] }, { type: 'USER', id: admin.id, label: admin.name })).toMatchObject({ ok: false });
    await teamsDownTicket(null, new Date(t0.getTime() + 4 * 3_600_000));
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ open: false, outcome: 'working' });
  });
});

describe('tbt.ai is one of our own domains', () => {
  beforeEach(async () => { await resetDb(); });

  it('in a new install', async () => {
    const { rules } = await getSettings();
    expect(rules.internalDomains).toContain('tbt.ai');
    expect(isExternalEmail('sam@tbt.ai', rules.internalDomains)).toBe(false);
  });

  it('is added once to a saved list, which keeps everything else', async () => {
    const { rules } = await getSettings();
    await prisma.setting.create({ data: { key: 'rules', value: { ...rules, internalDomains: ['acumen-strategy.com', 'example.org'] } } });
    const sql = fs.readFileSync(path.join(process.cwd(), 'prisma/migrations/20261215120000_teams_attendance/migration.sql'), 'utf8');
    const update = sql.slice(sql.indexOf('UPDATE "Setting"'));
    await prisma.$executeRawUnsafe(update);
    await prisma.$executeRawUnsafe(update);
    invalidateSettingsCache();
    expect((await getSettings()).rules.internalDomains).toEqual(['acumen-strategy.com', 'example.org', 'tbt.ai']);
  });
});
