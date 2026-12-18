import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSettings, saveSettingsSection } from '@/lib/settings';
import { baserowOverview, baserowStatus, classifyRecordingLink, runBaserowImport } from '@/lib/baserow/import';
import { saveBaserowConnection, startBaserowFromNow } from '@/lib/baserow/setup';
import { matchBooker, matchTeam, ownerAsBooker, type TeamUser } from '@/lib/baserow/match';
import { cellText, parseAttendees, parseMeetingDate, parseOutcome, parseProducts, parseRow, parseTeam, MAPPED_FIELDS } from '@/lib/baserow/parse';
import { FIXES, REASONS, problem } from '@/lib/baserow/reasons';
import { CONNECTION_GRACE_MS, connectionFix } from '@/lib/baserow/tickets';
import { closeTicket, listTickets } from '@/lib/tickets';
import { NOT_EMAILED_KINDS } from '@/lib/bell-email/run';
import { bellWords } from '@/lib/notifications';
import { parseRecapLink } from '@/lib/meetings/teams-recap';
import { resetGraphThrottle } from '@/lib/meetings/sharepoint-player';
import { pushMeetingToCrm, removeMeetingFromCrm } from '@/lib/meetings/crm';
import { meetingDay } from '@/lib/meetings/day';
import { resetDb, seedBasics, type Basics } from './helpers/db';

vi.mock('@/lib/meetings/crm', async (orig) => ({ ...(await orig<typeof import('@/lib/meetings/crm')>()), pushMeetingToCrm: vi.fn(async () => undefined), removeMeetingFromCrm: vi.fn(async () => undefined) }));
// The recording's page is not read here: no test reaches the network.
vi.mock('@/lib/meetings/resolve-media', async (orig) => ({ ...(await orig<typeof import('@/lib/meetings/resolve-media')>()), inspectLink: vi.fn(async () => ({ title: null, description: null, date: null, mediaUrl: null })) }));

/**
 * Meetings from Baserow (owner, 2 Dec 2026): the table an n8n workflow fills is read every five
 * minutes, and a row becomes a meeting once every field the meeting form asks for resolves. It ships
 * switched off and never imports a row that was in the table when it was first turned on. The names
 * and addresses here are made up, in the shapes the real table holds.
 */

const BASE = 'https://baserow.test';
const TABLE = 2847;
const DRIVE = 'b!Qm9ndXNEcml2ZUlk';
const ITEM = '013T65BOGUSITEMID';
const RECAP = `https://teams.microsoft.com/l/meetingrecap?driveId=${encodeURIComponent(DRIVE)}&driveItemId=${ITEM}&sitePath=x&fileUrl=y&threadId=19%3ameeting_abc%40thread.v2`;
const WEB_URL = 'https://glynac-my.sharepoint.com/personal/pia_jalan_acumen_example/Documents/Recordings/Intro%20with%20Acme-20261130_140512-Meeting%20Recording.mp4';
const UNIQUE = '88a4d11b-3f06-4bff-a726-8576be121d20';
const JOIN = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d';
const N8N = 'https://n8n.acumen.example/workflow/Ab12Cd34';
const accessToken = (roles: string[]) => `header.${Buffer.from(JSON.stringify({ roles })).toString('base64url')}.signature`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Row = { id: number } & Record<string, unknown>;

/** Baserow played here: the field listing, and rows by page, with the "Baserow Id" filter. */
function baserow(opts: { rows?: Row[]; fields?: string[]; rowIdField?: boolean; status?: number; fail?: 'timeout' | 'network'; oneRow?: number } = {}) {
  const state = { rows: opts.rows ?? [], calls: [] as { url: string; auth: string | null }[] };
  const names = opts.fields ?? [...MAPPED_FIELDS, 'Meeting ID', 'Meeting Link', 'Created on', 'Post Meeting Submitted At'];
  const fields = [...names.map((name, i) => ({ id: 100 + i, name, type: 'text', table_id: TABLE })), ...(opts.rowIdField === false ? [] : [{ id: 77, name: 'Baserow Id', type: 'formula', table_id: TABLE }])];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    state.calls.push({ url: url.toString(), auth: new Headers(init?.headers).get('authorization') });
    if (opts.fail === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    if (opts.fail === 'network') throw new TypeError('fetch failed');
    if (opts.status) return json({ error: 'ERROR', detail: 'no' }, opts.status);
    if (url.pathname === `/api/database/fields/table/${TABLE}/`) return json(fields);
    if (url.pathname === `/api/database/rows/table/${TABLE}/`) {
      const above = Number(url.searchParams.get('filter__field_77__higher_than') ?? 0);
      const size = Number(url.searchParams.get('size')), page = Number(url.searchParams.get('page'));
      const all = state.rows.filter((r) => r.id > above).sort((a, b) => a.id - b.id);
      const results = all.slice((page - 1) * size, page * size);
      return json({ count: all.length, next: page * size < all.length ? 'more' : null, previous: null, results });
    }
    // One row by its id: there, or Baserow's own "does not exist" (deleted, or in its trash).
    const one = new RegExp(`^/api/database/rows/table/${TABLE}/(\\d+)/$`).exec(url.pathname);
    if (one) {
      if (opts.oneRow) return json({ error: 'ERROR', detail: 'no' }, opts.oneRow);
      const found = state.rows.find((r) => r.id === Number(one[1]));
      return found ? json(found) : json({ error: 'ERROR_ROW_DOES_NOT_EXIST', detail: `The row ${one[1]} does not exist.` }, 404);
    }
    return json({ error: 'ERROR_TABLE_DOES_NOT_EXIST' }, 404);
  }) as typeof fetch;
  return { impl, state };
}

/** Microsoft played here, on the global fetch: the app token, the recap link's file, and its player. */
const SHARE_ERRORS: Record<number, { code: string; message: string }> = {
  // What Microsoft gives for a sharing link to no file (production, 9 Dec 2026: a link cut at 150 characters).
  403: { code: 'accessDenied', message: 'The system cannot find the file specified. (Exception from HRESULT: 0x80070002)' },
  401: { code: 'InvalidAuthenticationToken', message: 'Access token has expired or is not yet valid.' },
  404: { code: 'itemNotFound', message: 'The resource could not be found.' },
  503: { code: 'serviceNotAvailable', message: 'Service unavailable' },
};
function microsoft(opts: { roles?: string[]; item?: number | Record<string, unknown>; share?: number | Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/oauth2/v2.0/token')) return json({ access_token: accessToken(opts.roles ?? ['Files.Read.All']) });
    if (url.includes(`/v1.0/drives/${encodeURIComponent(DRIVE)}/items/${ITEM}`)) {
      if (typeof opts.item === 'number') return json({ error: opts.item === 404 ? { code: 'itemNotFound', message: 'The resource could not be found.' } : { message: 'Access denied' } }, opts.item);
      return json({ name: 'Intro with Acme-20261130_140512-Meeting Recording.mp4', file: { mimeType: 'video/mp4' }, webUrl: WEB_URL, createdDateTime: '2026-11-30T20:35:12Z', parentReference: { driveId: DRIVE }, sharepointIds: { siteUrl: 'https://glynac-my.sharepoint.com/personal/pia_jalan_acumen_example', listItemUniqueId: UNIQUE }, ...(opts.item ?? {}) });
    }
    if (url.includes('/v1.0/shares/')) {
      if (typeof opts.share === 'number') return json({ error: SHARE_ERRORS[opts.share] }, opts.share);
      return json({ id: ITEM, name: 'Intro with Acme-20261130_140512-Meeting Recording.mp4', file: { mimeType: 'video/mp4' }, createdDateTime: '2026-11-30T20:35:12Z', parentReference: { driveId: DRIVE }, sharepointIds: { siteUrl: 'https://glynac-my.sharepoint.com/personal/pia_jalan_acumen_example', listItemUniqueId: UNIQUE }, ...(opts.share ?? {}) });
    }
    return json({ error: { message: `unexpected ${url}` } }, 404);
  });
  vi.stubGlobal('fetch', impl);
  return { impl, calls };
}

let b: Basics;
let pia: User; // Junior FO; her username in Baserow is "pia.jalan"
let alina: User; // Sales Leader of Pod Alisa
let alya: User; // known by her first name alone
let cs: User; // known by initials; his email spells his name
let brij: User;
let bea: User; // Biz Ops
let nina: { id: string; email: string; name: string };
let otto: { id: string; email: string; name: string };

/** A row as the workflow leaves it after the post-meeting form. */
const row = (id: number, over: Record<string, unknown> = {}): Row => ({
  id, order: `${id}.00000000000000000000`, 'Baserow Id': String(id),
  'Meeting Subject': 'Intro with Acme', 'Meeting Date': 'Monday, November 30, 2026 at 2:05 PM CT', 'Booked By': 'pia.jalan',
  'Our Team in a Call': 'Alina Kolodny', 'External Attendee': `Halvorsen, Nina (${nina.email.replace('nina', 'Nina')})`, Product: 'PHH',
  'Meeting Outcome': 'recording_available', 'Recording Link': RECAP, 'Meeting ID': 'AAMkAGI2bogus', 'Meeting Link': JOIN, 'Created on': '2026-11-24T15:00:00Z', 'Post Meeting Submitted At': '2026-11-30T21:00:00Z',
  ...over,
});
const stateOf = (rowId: number) => prisma.baserowMeetingRow.findUnique({ where: { tableId_rowId: { tableId: TABLE, rowId } } });
async function signedIn() {
  const { signIn } = await getSettings();
  await saveSettingsSection('signIn', { ...signIn, microsoftClientId: '11111111-1111-4111-8111-111111111111', microsoftTenantId: '22222222-2222-4222-8222-222222222222', microsoftClientSecret: `secret-${Math.random()}` });
}
/** Switched on over a table that holds `existing` rows already. */
async function switchOn(existing: Row[] = []) {
  const bs = baserow({ rows: existing });
  expect(await saveBaserowConnection({ enabled: true, baseUrl: `${BASE}/`, tableId: TABLE, token: 'database-token' }, bs.impl)).toMatchObject({ ok: true });
  return bs;
}
const pass = (bs: ReturnType<typeof baserow>, now = new Date('2026-12-01T16:00:00Z')) => runBaserowImport({ now, fetchImpl: bs.impl });

beforeEach(async () => {
  await resetDb();
  b = await seedBasics();
  resetGraphThrottle();
  vi.mocked(pushMeetingToCrm).mockClear();
  const mk = (name: string, email: string, role: User['role'], pod = true) => prisma.user.create({ data: { name, email, role, passwordHash: 'x', pods: pod ? { create: [{ podId: b.pods.Alisa.id }] } : undefined } });
  pia = await mk('Pia Jalan', 'pia.jalan@acumen.example', 'JUNIOR_FO');
  alina = await mk('Alina Kolodny', 'alina@acumen.example', 'SALES_LEADER');
  alya = await mk('Alya', 'alya.reyes@acumen.example', 'SENIOR_FO');
  cs = await mk('CS', 'chandan.shah@acumen.example', 'SENIOR_FO');
  brij = await mk('Brij Mehra', 'brij.mehra@acumen.example', 'JUNIOR_FO');
  bea = await mk('Bea Ops', 'bea.ops@acumen.example', 'BIZ_OPS', false);
  const person = async (id: string) => { const p = await prisma.personCache.findUniqueOrThrow({ where: { id }, select: { id: true, email: true, firstName: true, lastName: true } }); return { id: p.id, email: p.email!, name: `${p.firstName} ${p.lastName}` }; };
  nina = await person('person-01');
  otto = await person('person-02');
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('reading a row', () => {
  it('takes the calendar day as written, whatever the clock after it says', () => {
    expect(parseMeetingDate('Monday, November 30, 2026 at 2:05 PM CT')).toBe('2026-11-30');
    expect(parseMeetingDate('Tuesday, December 1, 2026 at 11:45 PM CT')).toBe('2026-12-01');
    expect(parseMeetingDate('3 Dec 2026')).toBe('2026-12-03');
    expect(parseMeetingDate('2026-11-30')).toBe('2026-11-30');
    expect(parseMeetingDate('11/30/2026')).toBe('2026-11-30');
    expect(parseMeetingDate('February 30, 2026')).toBeNull();
    expect(parseMeetingDate('next Tuesday')).toBeNull();
    expect(parseMeetingDate('')).toBeNull();
  });

  it('reads each attendee as an email with the name before it, a comma in the name included', () => {
    expect(parseAttendees('Fairman, Curtis (Curtis.Fairman@Schwarz-Bank.example)')).toEqual([{ name: 'Curtis Fairman', email: 'curtis.fairman@schwarz-bank.example' }]);
    expect(parseAttendees('Nolan J. Hawes (nolan.hawes@bipc-law.example)')).toEqual([{ name: 'Nolan J. Hawes', email: 'nolan.hawes@bipc-law.example' }]);
    expect(parseAttendees('Dummy')).toEqual([{ name: 'Dummy', email: null }]);
    expect(parseAttendees('Fairman, Curtis (curtis.fairman@schwarz-bank.example), Nolan J. Hawes (nolan.hawes@bipc-law.example); Dummy')).toEqual([
      { name: 'Curtis Fairman', email: 'curtis.fairman@schwarz-bank.example' }, { name: 'Nolan J. Hawes', email: 'nolan.hawes@bipc-law.example' }, { name: 'Dummy', email: null },
    ]);
    expect(parseAttendees('Rae Stone <rae@stone.example>, rae@stone.example')).toEqual([{ name: 'Rae Stone', email: 'rae@stone.example' }]);
    expect(parseAttendees('')).toEqual([]);
  });

  it('reads the team as a list of names, a bracket cut off mid-way dropped', () => {
    const names = (text: string) => parseTeam(text).map((p) => p.name);
    expect(names('Alya')).toEqual(['Alya']);
    expect(names('Alina Kolodny')).toEqual(['Alina Kolodny']);
    expect(names('Brij Mehra, Gurpreet Khanna, CS (Chandan')).toEqual(['Brij Mehra', 'Gurpreet Khanna', 'CS']);
    expect(names('CS (Chandan Shah); Alya and Brij Mehra')).toEqual(['CS', 'Alya', 'Brij Mehra']);
    expect(parseTeam('Alina Kolodny (alina@acumen.example), Alya')).toEqual([{ name: 'Alina Kolodny', email: 'alina@acumen.example' }, { name: 'Alya', email: null }]);
    expect(names('')).toEqual([]);
  });

  it('knows the products whatever their case, and the four outcomes', () => {
    expect(parseProducts('PHH')).toEqual({ known: ['PHH'], unknown: [] });
    expect(parseProducts('Acubooth')).toEqual({ known: ['ACUBOOTH'], unknown: [] });
    expect(parseProducts('glynac, phh; Tollbooth')).toEqual({ known: ['PHH', 'GLYNAC'], unknown: ['Tollbooth'] });
    expect(parseOutcome('recording_available')).toEqual({ outcome: 'recording_available' });
    expect(parseOutcome('did_not_happen')).toEqual({ outcome: 'did_not_happen' });
    expect(parseOutcome('no_recording')).toEqual({ outcome: 'no_recording' });
    expect(parseOutcome('')).toEqual({ outcome: '' });
    expect(parseOutcome('rescheduled')).toEqual({ unknown: 'rescheduled' });
  });

  it('reads null and "" alike, and a richer Baserow cell by its value', () => {
    expect(cellText(null)).toBe('');
    expect(cellText('')).toBe('');
    expect(cellText('  PHH ')).toBe('PHH');
    expect(cellText({ id: 3, value: 'no_recording', color: 'red' })).toBe('no_recording');
    expect(cellText([{ id: 1, value: 'PHH' }, { id: 2, value: 'Glynac' }])).toBe('PHH, Glynac');
    const parsed = parseRow({ id: 9, 'Meeting Subject': null, 'Meeting Date': '', 'Booked By': null, 'Our Team in a Call': '', 'External Attendee': null, Product: null, 'Meeting Outcome': null, 'Recording Link': '' });
    expect(parsed).toMatchObject({ id: 9, title: '', day: null, bookedBy: '', team: [], attendees: [], recordingLink: '', outcome: { outcome: '' } });
  });

  it('tells a Teams recap link, a recording, a join link and a workflow address apart', () => {
    expect(parseRecapLink(RECAP)).toEqual({ driveId: DRIVE, itemId: ITEM });
    expect(classifyRecordingLink(RECAP)).toEqual({ kind: 'recap', ids: { driveId: DRIVE, itemId: ITEM } });
    expect(classifyRecordingLink('https://teams.microsoft.com/l/meetingrecap?threadId=19%3ameeting_abc')).toEqual({ kind: 'bad' });
    expect(classifyRecordingLink(WEB_URL)).toEqual({ kind: 'url', url: WEB_URL });
    expect(classifyRecordingLink('https://glynac-my.sharepoint.com/:v:/g/personal/pia_jalan/EYx1abc?e=Zt9q')).toMatchObject({ kind: 'url' });
    expect(classifyRecordingLink(JOIN)).toEqual({ kind: 'bad' });
    expect(classifyRecordingLink(N8N)).toEqual({ kind: 'bad' });
    expect(classifyRecordingLink('see the email')).toEqual({ kind: 'bad' });
    expect(classifyRecordingLink('')).toEqual({ kind: 'empty' });
  });
});

describe('matching Baserow names to Cadence users', () => {
  const users = (): TeamUser[] => [pia, alina, alya, cs, brij, bea].map((u) => ({ id: u.id, name: u.name, email: u.email, aliases: u.aliases, role: u.role }));

  it('finds the booker by username, and keeps the form\'s rule on who can book', () => {
    expect(matchBooker('pia.jalan', users())).toMatchObject({ user: { id: pia.id } });
    expect(matchBooker('PIA.JALAN', users())).toMatchObject({ user: { id: pia.id } });
    expect(matchBooker('brij.mehra@acumen.example', users())).toMatchObject({ user: { id: brij.id } });
    expect(matchBooker('Alina Kolodny', users())).toMatchObject({ user: { id: alina.id } });
    // A full name the email spells out, where Cadence knows them by less ("CS" is chandan.shah@).
    expect(matchBooker('Chandan Shah', users())).toMatchObject({ user: { id: cs.id } });
    // Biz Ops set the meeting up; they are not its booker, so the CRM owner is asked (ownerAsBooker).
    expect(matchBooker('bea.ops', users())).toMatchObject({ scheduler: { id: bea.id } });
    expect(matchBooker('Bea Ops', users())).toMatchObject({ scheduler: { id: bea.id } });
    expect(matchBooker('gone.person', users())).toEqual({ problem: { text: 'Booked By "gone.person" is not an active Cadence user', fix: FIXES.bookerUnknown } });
    expect(matchBooker('', users())).toEqual({ problem: { text: 'Booked By is empty', fix: FIXES.noBooker } });
    // A full name two addresses spell is nobody's.
    const twins = [...users(), { id: 'u-3', name: 'Chandan S', email: 'chandan.shah@other.example', aliases: [], role: 'JUNIOR_FO' as const }];
    expect(matchBooker('Chandan Shah', twins)).toEqual({ problem: problem('bookerAmbiguous', 'Chandan Shah', ['CS', 'Chandan S']) });
  });

  it('takes the booker from the prospects\' owner in the CRM when Biz Ops set the meeting up', () => {
    const member: Record<string, string> = { [pia.id]: 'm-pia', [brij.id]: 'm-brij', [bea.id]: 'm-bea' };
    const us = users().map((u) => ({ ...u, twentyMemberId: member[u.id] ?? null }));
    const scheduler = us.find((u) => u.id === bea.id)!;
    expect(ownerAsBooker(scheduler, ['m-pia'], us)).toMatchObject({ user: { id: pia.id } });
    // The same owner twice, beside a prospect with none, is one booker.
    expect(ownerAsBooker(scheduler, ['m-pia', null, 'm-pia'], us)).toMatchObject({ user: { id: pia.id } });
    // An owner who does not book (Biz Ops), or who is not an active user, is nobody's booker.
    expect(ownerAsBooker(scheduler, ['m-bea', 'm-gone', null], us)).toEqual({ problem: { text: REASONS.bookerNoOwner('Bea Ops', 'Biz Ops'), fix: FIXES.bookerNoOwner } });
    expect(ownerAsBooker(scheduler, ['m-pia', 'm-brij'], us)).toEqual({ problem: { text: REASONS.bookerOwnersDiffer('Bea Ops', 'Biz Ops', ['Brij Mehra', 'Pia Jalan']), fix: FIXES.bookerOwnersDiffer } });
  });

  it('finds the team by full name, first name, initials or a cut-off name, and keeps the rest as guests', () => {
    expect(matchTeam(parseTeam('Alya'), users())).toEqual({ userIds: [alya.id], guests: [] });
    expect(matchTeam(parseTeam('Alina Kolodny'), users())).toEqual({ userIds: [alina.id], guests: [] });
    expect(matchTeam(parseTeam('Brij Mehra, Gurpreet Khanna, CS (Chandan'), users())).toEqual({ userIds: [brij.id, cs.id], guests: [{ name: 'Gurpreet Khanna', email: null }] });
    // A first name, a name spelled out in the email, and the same person twice.
    expect(matchTeam(parseTeam('Brij; Chandan Shah; brij mehra'), users())).toEqual({ userIds: [brij.id, cs.id], guests: [] });
    // A name two people share is nobody's.
    const twins = [...users(), { id: 'u-2', name: 'Alya Stone', email: 'alya.stone@acumen.example', aliases: [], role: 'JUNIOR_FO' as const }];
    expect(matchTeam([{ name: 'Stone', email: null }], twins).userIds).toEqual(['u-2']);
    expect(matchTeam([{ name: 'Alya', email: null }], twins).userIds).toEqual([alya.id]);
    expect(matchTeam([{ name: 'A', email: null }], twins)).toEqual({ userIds: [], guests: [{ name: 'A', email: null }] });
  });
});

describe('switched off', () => {
  it('ships off, and a pass asks nobody and imports nothing', async () => {
    expect((await getSettings()).baserow).toMatchObject({ enabled: false, watermark: null, token: '' });
    const bs = baserow({ rows: [row(1), row(2)] });
    const ms = microsoft();
    // Even with everything saved, off is off.
    expect(await saveBaserowConnection({ enabled: false, baseUrl: BASE, tableId: TABLE, token: 'database-token' }, bs.impl)).toMatchObject({ ok: true });
    bs.state.calls.length = 0;
    expect(await pass(bs)).toMatchObject({ ran: false, imported: 0, changed: false });
    expect(bs.state.calls).toHaveLength(0);
    expect(ms.impl).not.toHaveBeenCalled();
    expect(await prisma.meeting.count()).toBe(0);
    expect(await prisma.baserowMeetingRow.count()).toBe(0);
    expect((await baserowStatus()).at).toBeNull();
  });

  it('imports nothing without a starting point, even when switched on by other means', async () => {
    await saveSettingsSection('baserow', { enabled: true, baseUrl: BASE, tableId: TABLE, token: 'database-token', watermark: null, turnedOnAt: null });
    const bs = baserow({ rows: [row(1)] });
    expect(await pass(bs)).toMatchObject({ ran: true, imported: 0, error: expect.stringContaining('Start from now') });
    expect(bs.state.calls).toHaveLength(0);
    expect(await prisma.meeting.count()).toBe(0);
  });
});

describe('the starting point', () => {
  it('turning it on keeps the table\'s highest row id, and no row at or below it is ever imported', async () => {
    microsoft(); await signedIn();
    const bs = await switchOn([row(1), row(2), row(7)]);
    expect((await getSettings()).baserow).toMatchObject({ enabled: true, watermark: 7, token: 'database-token', baseUrl: BASE });
    expect(bs.state.calls.every((c) => c.auth === 'Token database-token')).toBe(true);
    expect(await pass(bs)).toMatchObject({ ran: true, read: 0, imported: 0, error: null });
    expect(await prisma.meeting.count()).toBe(0);
    expect(await prisma.baserowMeetingRow.count()).toBe(0);

    // A row added after the switch is read; Baserow is asked only for rows above the starting point.
    bs.state.rows.push(row(8));
    bs.state.calls.length = 0;
    expect(await pass(bs)).toMatchObject({ read: 1, imported: 1 });
    expect(bs.state.calls.some((c) => c.url.includes('filter__field_77__higher_than=7'))).toBe(true);
    expect(await stateOf(8)).toMatchObject({ status: 'IMPORTED' });
    expect(await stateOf(7)).toBeNull();
  });

  it('refuses to turn on when Baserow cannot be read, and an empty table starts at 0', async () => {
    expect(await saveBaserowConnection({ enabled: true, baseUrl: BASE, tableId: TABLE, token: 'wrong' }, baserow({ status: 401 }).impl)).toMatchObject({ ok: false, error: expect.stringContaining('refused the token') });
    expect((await getSettings()).baserow).toMatchObject({ enabled: false, watermark: null, token: '' });
    expect(await saveBaserowConnection({ enabled: true, baseUrl: BASE, tableId: TABLE, token: 't' }, baserow({ fields: MAPPED_FIELDS.filter((f) => f !== 'Product') }).impl)).toMatchObject({ ok: false, error: expect.stringContaining('"Product"') });
    expect(await saveBaserowConnection({ enabled: true, baseUrl: 'ftp://baserow.test', tableId: TABLE, token: 't' }, baserow().impl)).toMatchObject({ ok: false });
    await switchOn([]);
    expect((await getSettings()).baserow.watermark).toBe(0);
  });

  it('reads the whole table when it has no "Baserow Id" field, and still skips what is below the starting point', async () => {
    microsoft(); await signedIn();
    const bs = baserow({ rows: [row(1), row(2)], rowIdField: false });
    expect(await saveBaserowConnection({ enabled: true, baseUrl: BASE, tableId: TABLE, token: 't' }, bs.impl)).toMatchObject({ ok: true });
    expect((await getSettings()).baserow.watermark).toBe(2);
    expect((await baserowStatus()).fields).toMatchObject({ rowIdField: false, missing: [] });
    bs.state.rows.push(row(3));
    expect(await pass(bs)).toMatchObject({ read: 1, imported: 1 });
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('"Start from now" moves the point and sets aside the rows still waiting below it', async () => {
    const bs = await switchOn([row(1)]);
    bs.state.rows.push(row(2, { 'Meeting Outcome': '' }), row(3, { 'Meeting Outcome': null }));
    await pass(bs);
    expect(await stateOf(2)).toMatchObject({ status: 'WAITING', reason: REASONS.formNotIn });
    expect(await startBaserowFromNow(bs.impl)).toMatchObject({ ok: true, settings: { watermark: 3, enabled: true } });
    expect(await stateOf(2)).toMatchObject({ status: 'SKIPPED', reason: REASONS.beforeStart });
    // Filled in afterwards, they still never come in.
    bs.state.rows[1] = row(2); bs.state.rows[2] = row(3);
    microsoft(); await signedIn();
    expect(await pass(bs)).toMatchObject({ imported: 0 });
    expect(await prisma.meeting.count()).toBe(0);
  });

  it('first turned on after "Start from now" was pressed while off, it still leaves out every row there at that moment', async () => {
    microsoft(); await signedIn();
    const bs = baserow({ rows: [row(1), row(2)] });
    expect(await saveBaserowConnection({ enabled: false, baseUrl: BASE, tableId: TABLE, token: 'database-token' }, bs.impl)).toMatchObject({ ok: true });
    expect(await startBaserowFromNow(bs.impl)).toMatchObject({ ok: true, settings: { watermark: 2, enabled: false, turnedOnAt: null } });
    // A week of rows arrives while it is still off.
    bs.state.rows.push(row(3), row(4));
    expect(await saveBaserowConnection({ enabled: true, baseUrl: BASE, tableId: TABLE, token: '' }, bs.impl)).toMatchObject({ ok: true, settings: { watermark: 4, enabled: true } });
    expect((await getSettings()).baserow.turnedOnAt).not.toBeNull();
    expect(await pass(bs)).toMatchObject({ read: 0, imported: 0 });
    expect(await prisma.meeting.count()).toBe(0);

    // Off and on again later is not the first time: it carries on, and what arrived meanwhile comes in.
    expect(await saveBaserowConnection({ enabled: false, baseUrl: BASE, tableId: TABLE, token: '' }, bs.impl)).toMatchObject({ ok: true });
    bs.state.rows.push(row(5));
    expect(await pass(bs)).toMatchObject({ ran: false });
    expect(await saveBaserowConnection({ enabled: true, baseUrl: BASE, tableId: TABLE, token: '' }, bs.impl)).toMatchObject({ ok: true, settings: { watermark: 4 } });
    expect(await pass(bs)).toMatchObject({ read: 1, imported: 1 });
    expect(await stateOf(5)).toMatchObject({ status: 'IMPORTED' });
  });

  it('a different table starts over, with its own starting point', async () => {
    await switchOn([row(1), row(2)]);
    const other = baserow({ rows: [] });
    other.impl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/database/fields/table/99/') return json([...MAPPED_FIELDS.map((name, i) => ({ id: i + 1, name, type: 'text' }))]);
      if (url.pathname === '/api/database/rows/table/99/') return json({ count: 1, next: null, results: [{ id: 41 }] });
      return json({}, 404);
    }) as typeof fetch;
    expect(await saveBaserowConnection({ enabled: true, baseUrl: BASE, tableId: 99, token: '' }, other.impl)).toMatchObject({ ok: true });
    expect((await getSettings()).baserow).toMatchObject({ tableId: 99, watermark: 41, token: 'database-token' });
  });
});

describe('when a row is ready', () => {
  beforeEach(async () => { await signedIn(); });

  it('makes the meeting the form would have made, from a Teams recap link', async () => {
    const ms = microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(11, { 'Our Team in a Call': 'Alina Kolodny, Gurpreet Khanna, CS (Chandan', 'External Attendee': `Halvorsen, Nina (${nina.email.toUpperCase()}), ${otto.name} (${otto.email})`, Product: 'Acubooth, phh' }));
    expect(await pass(bs)).toMatchObject({ ran: true, read: 1, imported: 1, held: 0, error: null, changed: true });

    const m = await prisma.meeting.findFirstOrThrow({ include: { attendees: true } });
    // The file's own SharePoint address is kept, so the player, the library copy and the transcript work as for a pasted link.
    expect(m).toMatchObject({ title: 'Intro with Acme', sourceUrl: WEB_URL, provider: 'SHAREPOINT', notRecorded: false, libraryStatus: 'PENDING', bookedById: pia.id, createdById: null, approval: null, products: ['PHH', 'ACUBOOTH'] });
    expect(m.embedUrl).toContain(`UniqueId=${UNIQUE}`);
    expect(meetingDay(m.occurredAt)).toBe('2026-11-30');
    expect(ms.calls.some((u) => u.includes(`/v1.0/drives/${encodeURIComponent(DRIVE)}/items/${ITEM}?$select=name,file,sharepointIds,createdDateTime,video,parentReference,webUrl`))).toBe(true);
    expect(m.attendees.filter((a) => a.prospect).map((a) => a.personId).sort()).toEqual([nina.id, otto.id].sort());
    expect(m.attendees.filter((a) => a.userId).map((a) => a.userId).sort()).toEqual([alina.id, cs.id].sort());
    // Someone on the call who is not a Cadence user stays, by name.
    expect(m.attendees.filter((a) => !a.userId && !a.personId)).toMatchObject([{ name: 'Gurpreet Khanna', prospect: false }]);
    expect(m.attendees.find((a) => a.personId === nina.id)?.meetingNumber).toBe(1);
    expect(pushMeetingToCrm).toHaveBeenCalledWith(m.id);

    expect(await stateOf(11)).toMatchObject({ status: 'IMPORTED', meetingId: m.id, reason: null, title: 'Intro with Acme' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'meeting', entityId: m.id, action: 'created' } });
    expect(audit).toMatchObject({ actorType: 'SYSTEM', actorLabel: 'Baserow', actorId: null });
    expect(audit.details).toMatchObject({ baserowRowId: 11, baserowTableId: TABLE, prospects: 2 });
    // S01: the look-up with Cadence's own Microsoft permission is logged.
    expect(await prisma.auditLog.count({ where: { entityId: m.id, action: 'recording_looked_up', actorLabel: 'Baserow' } })).toBe(1);

    // The next pass lists it again, to notice it if it is deleted in Baserow (owner, 9 Dec 2026), but
    // does not work it through again, and makes no second meeting.
    bs.state.calls.length = 0;
    expect(await pass(bs)).toMatchObject({ read: 1, imported: 0, changed: false });
    expect(bs.state.calls.some((c) => c.url.includes('filter__field_77__higher_than=10'))).toBe(true);
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('a meeting with no recording waits for approval exactly as the form\'s does', async () => {
    const ms = microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(12, { 'Meeting Outcome': 'no_recording', 'Recording Link': N8N }));
    expect(await pass(bs)).toMatchObject({ imported: 1 });
    const m = await prisma.meeting.findFirstOrThrow();
    expect(m).toMatchObject({ notRecorded: true, sourceUrl: '', approval: 'WAITING', approvalById: null, createdById: null, meetingNumber: null });
    // Pia's Sales Leader is asked, and the bell names where it came from.
    const asked = await prisma.notification.findMany({ where: { kind: 'meeting_approval' } });
    expect(asked).toMatchObject([{ userId: alina.id, fromUserId: null }]);
    expect(asked[0].payload).toMatchObject({ meetingId: m.id, from: 'Baserow', bookedBy: 'Pia Jalan' });
    expect(bellWords(asked[0], { people: new Map(), contacts: new Map(), users: new Map() }).title).toContain('Baserow added a meeting with no recording');
    // Microsoft was not asked for anything.
    expect(ms.impl).not.toHaveBeenCalled();
  });

  it('holds a row until the post-meeting form is in, without telling anyone, and skips one that did not happen', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(13, { 'Meeting Outcome': '', 'Recording Link': null, Product: null, 'Our Team in a Call': null }), row(14, { 'Meeting Outcome': 'did_not_happen' }));
    expect(await pass(bs)).toMatchObject({ imported: 0, skipped: 1, held: 0, waiting: 1 });
    expect(await stateOf(13)).toMatchObject({ status: 'WAITING', reason: 'Post-meeting form not in yet', problem: false, notifiedAt: null });
    expect(await stateOf(14)).toMatchObject({ status: 'SKIPPED', reason: 'Did not happen' });
    expect(await prisma.notification.count()).toBe(0);
    // The form comes in: the same row is read again and becomes the meeting.
    bs.state.rows[0] = row(13);
    expect(await pass(bs)).toMatchObject({ read: 2, imported: 1 });
    expect(await stateOf(13)).toMatchObject({ status: 'IMPORTED' });
    // The row that did not happen is never looked at again.
    bs.state.rows[1] = row(14);
    await pass(bs);
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('names exactly what is wrong, each thing, and holds the row', async () => {
    microsoft();
    // Nina has no owner in the CRM, so a row Biz Ops set up has no booker.
    await prisma.personCache.update({ where: { id: nina.id }, data: { ownerMemberId: null } });
    const bs = await switchOn();
    const held = async (id: number, over: Record<string, unknown>) => { bs.state.rows.push(row(id, over)); await pass(bs); const s = await stateOf(id); expect(s?.status).toBe('WAITING'); return s!.reason; };
    expect(await held(20, { 'Meeting Subject': '  ' })).toBe('Meeting Subject is empty');
    expect(await held(21, { 'Meeting Date': 'sometime soon' })).toBe('Meeting Date "sometime soon" is not a date Cadence can read');
    expect(await held(22, { 'Booked By': 'bea.ops' })).toBe('Booked By is Bea Ops, who is Biz Ops, so the booker is the prospect\'s owner in the CRM, and no prospect here has an owner there who is a Junior FO, Senior FO, Sales Leader or Pod Manager');
    expect(await held(23, { 'Booked By': 'nobody.here' })).toBe('Booked By "nobody.here" is not an active Cadence user');
    expect(await held(24, { 'Our Team in a Call': 'Gurpreet Khanna' })).toBe('Nobody in Our Team in a Call (Gurpreet Khanna) is an active Cadence user');
    expect(await held(25, { 'External Attendee': 'Fairman, Curtis (Curtis.Fairman@Schwarz-Bank.example)' })).toBe('Curtis Fairman (curtis.fairman@schwarz-bank.example) is not in the CRM');
    expect(await held(26, { 'External Attendee': 'Dummy' })).toBe('"Dummy" in External Attendee has no email address');
    expect(await held(27, { 'External Attendee': `Alina Kolodny (${alina.email})` })).toBe(`Alina Kolodny (${alina.email}) is not in the CRM`);
    expect(await held(28, { Product: 'Tollbooth' })).toBe('Product "Tollbooth" is not one of PHH, Acubooth, Glynac');
    expect(await held(29, { 'Recording Link': N8N })).toBe('Recording Link is not a meeting recording');
    expect(await held(30, { 'Recording Link': JOIN })).toBe('Recording Link is not a meeting recording');
    expect(await held(31, { 'Recording Link': '' })).toBe('Recording Link is empty');
    expect(await held(32, { 'Meeting Outcome': 'rescheduled' })).toContain('Meeting Outcome "rescheduled" is not one Cadence knows');
    // Everything wrong at once is listed at once.
    expect(await held(33, { 'Meeting Subject': null, 'Booked By': '', Product: '', 'External Attendee': '', 'Our Team in a Call': '' })).toBe('Meeting Subject is empty; Booked By is empty; Our Team in a Call is empty; External Attendee is empty; Product is empty');
    expect(await prisma.meeting.count()).toBe(0);
  });

  it('a meeting Biz Ops set up is booked by the prospect\'s owner in the CRM (production, 8 Dec 2026)', async () => {
    microsoft();
    await prisma.user.update({ where: { id: pia.id }, data: { twentyMemberId: 'm-pia' } });
    await prisma.user.update({ where: { id: brij.id }, data: { twentyMemberId: 'm-brij' } });
    // Known in Cadence by her first name; the workflow writes her full name, which her email spells.
    await prisma.user.update({ where: { id: bea.id }, data: { name: 'Bea', twentyMemberId: 'm-bea' } });
    await prisma.personCache.update({ where: { id: nina.id }, data: { ownerMemberId: 'm-brij' } });
    // A second prospect owned by Biz Ops does not change who booked it.
    await prisma.personCache.update({ where: { id: otto.id }, data: { ownerMemberId: 'm-bea' } });
    const bs = await switchOn();
    const both = `${nina.name} (${nina.email}), ${otto.name} (${otto.email})`;
    bs.state.rows.push(row(60, { 'Booked By': 'Bea Ops', 'External Attendee': both }));
    expect(await pass(bs)).toMatchObject({ imported: 1, held: 0, error: null });
    const m = await prisma.meeting.findFirstOrThrow();
    expect(m).toMatchObject({ bookedById: brij.id, createdById: null });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'meeting', entityId: m.id, action: 'created' } });
    expect(audit.details).toMatchObject({ baserowRowId: 60, bookerFrom: 'CRM owner', baserowBookedBy: 'Bea' });

    // Prospects owned by two people who book: held, and the reason names both.
    await prisma.personCache.update({ where: { id: otto.id }, data: { ownerMemberId: 'm-pia' } });
    bs.state.rows.push(row(61, { 'Booked By': 'bea.ops', 'Meeting Date': 'December 1, 2026', 'External Attendee': both }));
    await pass(bs);
    expect(await stateOf(61)).toMatchObject({ status: 'WAITING', problem: true, reason: REASONS.bookerOwnersDiffer('Bea', 'Biz Ops', ['Brij Mehra', 'Pia Jalan']) });
    // A row that names someone who books keeps them, whoever owns the prospect.
    bs.state.rows.push(row(62, { 'Meeting Date': 'December 1, 2026', 'External Attendee': both, 'Meeting Outcome': 'no_recording', 'Recording Link': '' }));
    expect(await pass(bs)).toMatchObject({ imported: 1 });
    const named = await prisma.baserowMeetingRow.findUniqueOrThrow({ where: { tableId_rowId: { tableId: TABLE, rowId: 62 } }, include: { meeting: true } });
    expect(named.meeting).toMatchObject({ bookedById: pia.id });
    const namedAudit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'meeting', entityId: named.meetingId!, action: 'created' } });
    expect(namedAudit.details).not.toHaveProperty('bookerFrom');
  });

  it('finds a prospect listed under an additional address the CRM holds for them', async () => {
    microsoft();
    await prisma.personCache.update({ where: { id: nina.id }, data: { additionalEmailsNorm: ['nina.h@personal.example'] } });
    const bs = await switchOn();
    bs.state.rows.push(row(35, { 'External Attendee': 'Nina Halvorsen (Nina.H@personal.example)' }));
    expect(await pass(bs)).toMatchObject({ imported: 1 });
    expect((await prisma.meetingAttendee.findMany({ where: { prospect: true } })).map((a) => a.personId)).toEqual([nina.id]);
  });

  it('holds a prospect who is on our own team, by the form\'s rule', async () => {
    microsoft();
    // In the CRM (the mailbox sync makes colleagues people too), but one of us.
    await prisma.personCache.create({ data: { id: 'person-colleague', firstName: 'Alina', lastName: 'Kolodny', email: alina.email } });
    const bs = await switchOn();
    bs.state.rows.push(row(34, { 'External Attendee': `Alina Kolodny (${alina.email})` }));
    await pass(bs);
    expect(await stateOf(34)).toMatchObject({ status: 'WAITING', reason: `Alina Kolodny (${alina.email}) is on our team or at one of our own companies, not a prospect` });
  });

  it('holds a recap link when Microsoft cannot be asked or refuses, and says which', async () => {
    const bs = await switchOn();
    const reasonAfter = async (id: number) => { bs.state.rows.push(row(id)); await pass(bs); return (await stateOf(id))!; };
    // No Microsoft app saved.
    await saveSettingsSection('signIn', { ...(await getSettings()).signIn, microsoftClientId: '', microsoftTenantId: '', microsoftClientSecret: '' });
    microsoft();
    expect(await reasonAfter(40)).toMatchObject({ status: 'WAITING', reason: REASONS.microsoftNotSetUp, problem: true });
    await signedIn(); microsoft({ roles: [] });
    expect(await reasonAfter(41)).toMatchObject({ reason: REASONS.microsoftNoPermission, problem: true });
    await signedIn(); microsoft({ item: 403 });
    expect(await reasonAfter(42)).toMatchObject({ reason: 'Microsoft refused Cadence the recording behind the Teams recap link: Access denied', problem: true });
    await signedIn(); microsoft({ item: 404 });
    expect(await reasonAfter(43)).toMatchObject({ reason: REASONS.microsoftGone('404 itemNotFound The resource could not be found.', RECAP), problem: true });
    expect((await stateOf(43))!.reason).toContain("Microsoft's answer: 404 itemNotFound The resource could not be found.");
    await signedIn(); microsoft({ item: { name: 'Agenda.docx', file: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } } });
    expect(await reasonAfter(44)).toMatchObject({ reason: 'Recording Link is not a meeting recording', problem: true });
    // Microsoft says slow down: held, nobody rung, asked again later.
    await signedIn(); microsoft({ item: 429 });
    const before = await prisma.notification.count({ where: { kind: 'baserow_row_held' } });
    expect(await reasonAfter(45)).toMatchObject({ reason: REASONS.microsoftBusy, problem: false, notifiedAt: null });
    expect(await prisma.notification.count({ where: { kind: 'baserow_row_held' } })).toBe(before);
    expect(await prisma.meeting.count()).toBe(0);
  });

  it('gives up on a row after 30 days of waiting', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(50, { 'Meeting Outcome': '' }), row(51, { Product: '' }));
    await pass(bs, new Date('2026-12-01T16:00:00Z'));
    await pass(bs, new Date('2026-12-30T16:00:00Z'));
    expect(await stateOf(50)).toMatchObject({ status: 'WAITING' });
    // Row 51 is gone from Baserow by then; it is given up on all the same.
    bs.state.rows.pop();
    expect(await pass(bs, new Date('2026-12-31T16:05:00Z'))).toMatchObject({ skipped: 2, waiting: 0 });
    expect(await stateOf(50)).toMatchObject({ status: 'SKIPPED', reason: 'Waited 30 days without becoming ready. Last reason: Post-meeting form not in yet' });
    expect(await stateOf(51)).toMatchObject({ status: 'SKIPPED', reason: 'Waited 30 days without becoming ready. Last reason: Product is empty' });
    bs.state.rows[0] = row(50);
    expect(await pass(bs, new Date('2027-01-02T16:00:00Z'))).toMatchObject({ imported: 0 });
  });
});

describe('a meeting Cadence already has', () => {
  beforeEach(async () => { await signedIn(); });
  const existing = (data: Record<string, unknown> = {}) => prisma.meeting.create({ data: { title: 'Added by hand', sourceUrl: '', occurredAt: new Date('2026-11-30T18:00:00Z'), bookedById: pia.id, attendees: { create: [{ personId: nina.id, prospect: true, email: nina.email, name: nina.name }] }, ...data } });

  it('links a row to the meeting with the same prospects on the same day, instead of making a second', async () => {
    microsoft();
    const m = await existing();
    const bs = await switchOn();
    // Even with something else missing: it is in Cadence already.
    bs.state.rows.push(row(60, { Product: '' }), row(61, { 'Meeting Date': 'Tuesday, December 1, 2026 at 9:00 AM CT', 'Meeting Outcome': 'no_recording' }));
    expect(await pass(bs)).toMatchObject({ duplicates: 1, imported: 1 });
    // It brings the recording and the team the meeting lacked: they are added to it (owner, 9 Dec 2026).
    expect(await stateOf(60)).toMatchObject({ status: 'DUPLICATE', meetingId: m.id, reason: 'Cadence already had this meeting; added to it from this row: the recording; Alina Kolodny to our team' });
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ title: 'Added by hand', sourceUrl: WEB_URL });
    // Another day is another meeting.
    expect(await stateOf(61)).toMatchObject({ status: 'IMPORTED' });
    expect(await prisma.meeting.count()).toBe(2);
  });

  it('links a row to the meeting with the same recording and one of its prospects', async () => {
    microsoft();
    // Another day, so only the recording tells them apart.
    const m = await existing({ sourceUrl: WEB_URL.replace('%20', ' ').toUpperCase().replace('HTTPS', 'https'), occurredAt: new Date('2026-11-29T18:00:00Z') });
    const bs = await switchOn();
    bs.state.rows.push(row(62));
    expect(await pass(bs)).toMatchObject({ duplicates: 1, imported: 0 });
    expect(await stateOf(62)).toMatchObject({ status: 'DUPLICATE', meetingId: m.id, reason: 'Cadence already has a meeting with this recording' });
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('holds a row whose recording belongs to a meeting with other prospects, made another day, or whose meeting has not happened (production, 8 Dec 2026)', async () => {
    // Rows 455 and 456 on production: two prospects' rows, both carrying a team meeting's recording made
    // two days before, with the post-meeting form filled in a day before the meeting.
    const reasonOf = async (bs: ReturnType<typeof baserow>, id: number, over: Record<string, unknown>, now?: Date) => { bs.state.rows.push(row(id, over)); await pass(bs, now); const s = (await stateOf(id))!; expect(s).toMatchObject({ status: 'WAITING', problem: true }); return s.reason; };
    microsoft();
    const other = await existing({ title: 'Jeff Story - Acubooth Meeting with Alisa', sourceUrl: WEB_URL, occurredAt: new Date('2026-11-30T18:00:00Z'), attendees: { create: [{ personId: otto.id, prospect: true, email: otto.email, name: otto.name }] } });
    const bs = await switchOn();
    expect(await reasonOf(bs, 93, {})).toBe(REASONS.recordingTaken('Jeff Story - Acubooth Meeting with Alisa', 'Mon, 30 Nov 2026'));
    expect((await prisma.ticket.findFirstOrThrow({ where: { baserowRow: { is: { rowId: 93 } } } })).details).toMatchObject({ problems: [{ fix: FIXES.recordingTaken }] });
    await prisma.meeting.delete({ where: { id: other.id } });

    // A recording made on 27 Nov for a meeting on 30 Nov. Microsoft is asked only once nothing else is wrong.
    microsoft({ item: { name: 'Tech Operation, Biz-ops and Data Squad deliverables-20261127_140057UTC-Meeting Recording.mp4', createdDateTime: '2026-11-27T14:35:12Z' } });
    expect(await reasonOf(bs, 94, {})).toBe(REASONS.recordingOtherDay('Tech Operation, Biz-ops and Data Squad deliverables-20261127_140057UTC-Meeting Recording.mp4', 'Fri, 27 Nov 2026', 'Mon, 30 Nov 2026'));
    // The day before the meeting is never its recording (production, 8 Dec 2026: 7 Dec's team meeting on a row of 8 Dec).
    microsoft({ item: { createdDateTime: '2026-11-29T22:00:00Z' } });
    expect(await reasonOf(bs, 97, {})).toBe(REASONS.recordingOtherDay('Intro with Acme-20261130_140512-Meeting Recording.mp4', 'Sun, 29 Nov 2026', 'Mon, 30 Nov 2026'));
    // The next day is a meeting that ran past midnight: added.
    microsoft({ item: { createdDateTime: '2026-12-01T07:10:00Z' } });
    bs.state.rows.push(row(95, { 'External Attendee': `${otto.name} (${otto.email})` }));
    expect(await pass(bs)).toMatchObject({ imported: 1 });

    // The post-meeting form is in for a meeting tomorrow.
    microsoft();
    expect(await reasonOf(bs, 96, { 'Meeting Date': 'Wednesday, December 2, 2026 at 11:00 AM CT', 'Recording Link': N8N, 'Meeting Outcome': 'no_recording' })).toBe('Meeting Date is Wed, 2 Dec 2026, which has not come yet, but the post-meeting form is in');
    // That day come, and nothing else wrong, it is added and its ticket closes.
    expect(await pass(bs, new Date('2026-12-02T20:00:00Z'))).toMatchObject({ imported: 1 });
    expect(await prisma.ticket.findFirstOrThrow({ where: { details: { path: ['rowId'], equals: 96 } } })).toMatchObject({ open: false, outcome: 'added' });
  });

  // Production, 9 Dec 2026: row 493's SharePoint link reached Cadence cut at 150 characters and became a
  // meeting whose recording never played; a long link must come through whole.
  const LONG = 'https://glynac-my.sharepoint.com/:v:/r/personal/vibin_krishna_acumen-strategy_com/Documents/Recordings/Intro%20with%20Acme-20261130_140512-Meeting%20Recording.mp4?csf=1&web=1&e=AbCdEf&nav=eyJyZWZlcnJhbEluZm8iOnsicmVmZXJyYWxBcHAiOiJTdHJlYW1XZWJBcHAiLCJyZWZlcnJhbFZpZXciOiJTaGFyZURpYWxvZy1MaW5rIn19';
  const CUT = LONG.slice(0, 150);

  it('holds a SharePoint link to no file, and shows the link as read with its length', async () => {
    microsoft({ share: 403 });
    const bs = await switchOn();
    bs.state.rows.push(row(120, { 'Recording Link': CUT }));
    await pass(bs);
    const held = (await stateOf(120))!;
    expect(held).toMatchObject({ status: 'WAITING', problem: true });
    expect(held.reason).toBe(REASONS.linkNotFound('403 The system cannot find the file specified. (Exception from HRESULT: 0x80070002)', CUT));
    expect(held.reason).toContain(`(150 characters): ${CUT}`);
    expect((await prisma.ticket.findFirstOrThrow({ where: { baserowRow: { is: { rowId: 120 } } } })).details).toMatchObject({ problems: [{ fix: FIXES.linkNotFound }] });
    expect(await prisma.meeting.count()).toBe(0);
  });

  it("holds a SharePoint link to another day's recording, as for a recap link", async () => {
    microsoft({ share: { name: 'Tech Operation, Biz-ops and Data Squad deliverables-20261127_140057UTC-Meeting Recording.mp4', createdDateTime: '2026-11-27T14:35:12Z' } });
    const bs = await switchOn();
    bs.state.rows.push(row(121, { 'Recording Link': LONG }));
    await pass(bs);
    expect(await stateOf(121)).toMatchObject({ status: 'WAITING', problem: true, reason: REASONS.recordingOtherDay('Tech Operation, Biz-ops and Data Squad deliverables-20261127_140057UTC-Meeting Recording.mp4', 'Fri, 27 Nov 2026', 'Mon, 30 Nov 2026') });
    expect(await prisma.meeting.count()).toBe(0);
  });

  it('adds a SharePoint link Microsoft finds with its link whole; waits when Microsoft does not answer; adds when Microsoft refuses', async () => {
    const bs = await switchOn();
    microsoft({ share: 503 });
    bs.state.rows.push(row(122, { 'Recording Link': LONG }));
    await pass(bs);
    expect(await stateOf(122)).toMatchObject({ status: 'WAITING', problem: false, reason: REASONS.microsoftBusy });
    resetGraphThrottle(); // Microsoft's back-off past
    microsoft();
    expect(await pass(bs)).toMatchObject({ imported: 1 });
    const made = await prisma.meeting.findFirstOrThrow({ where: { baserowRows: { some: { rowId: 122 } } } });
    expect(made.sourceUrl).toBe(LONG);
    // A refusal is not a missing file: the meeting is made with its link, as before.
    microsoft({ share: 401 });
    bs.state.rows.push(row(123, { 'Recording Link': LONG.replace('Intro%20with%20Acme', 'Call%20with%20Otto'), 'External Attendee': `${otto.name} (${otto.email})` }));
    expect(await pass(bs)).toMatchObject({ imported: 1 });
  });

  // Owner, 9 Dec 2026: "If there is extra info, then merge." Production: row 491 (no recording) was
  // added, then row 492 sent the same meeting with its recording, which was dropped.
  it('merges a second row for a meeting into it: the recording it lacked, our team and products it brings', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(130, { 'Meeting Outcome': 'no_recording', 'Recording Link': '' }));
    expect(await pass(bs)).toMatchObject({ imported: 1 });
    const made = await prisma.meeting.findFirstOrThrow({ include: { attendees: true } });
    expect(made).toMatchObject({ sourceUrl: '', notRecorded: true, products: ['PHH'] });
    bs.state.rows.push(row(131, { 'Our Team in a Call': 'Alina Kolodny, Pia Jalan', Product: 'PHH, Glynac' }));
    expect(await pass(bs)).toMatchObject({ imported: 0, duplicates: 1 });
    expect(await prisma.meeting.count()).toBe(1);
    const merged = await prisma.meeting.findUniqueOrThrow({ where: { id: made.id }, include: { attendees: true } });
    expect(merged).toMatchObject({ sourceUrl: WEB_URL, notRecorded: false, products: ['PHH', 'GLYNAC'], approval: null });
    expect(merged.attendees.filter((a) => a.userId).map((a) => a.userId).sort()).toEqual([alina.id, pia.id].sort());
    expect(await stateOf(131)).toMatchObject({ status: 'DUPLICATE', meetingId: made.id, reason: REASONS.merged(['the recording', 'Pia Jalan to our team', 'product Glynac']) });
    expect(await prisma.auditLog.findFirst({ where: { entityId: made.id, action: 'updated' } })).toMatchObject({ details: { baserowRowId: 131, changes: { sourceUrl: { from: '', to: WEB_URL } } } });
    // A third row with nothing new is a plain duplicate, and never replaces the recording.
    bs.state.rows.push(row(132, { 'Recording Link': 'https://glynac-my.sharepoint.com/:v:/g/personal/pia_jalan/EYx1abc?e=Zt9q' }));
    await pass(bs);
    expect(await stateOf(132)).toMatchObject({ status: 'DUPLICATE', meetingId: made.id, reason: REASONS.duplicateDay });
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: made.id } })).sourceUrl).toBe(WEB_URL);
  });

  it('holds a second row whose recording needs putting right, and leaves the meeting as it is', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(133, { 'Meeting Outcome': 'no_recording', 'Recording Link': '' }));
    await pass(bs);
    microsoft({ share: 403 });
    const CUT_LINK = 'https://glynac-my.sharepoint.com/:v:/r/personal/vibin_krishna_acumen-strategy_com/Documents/Recordings/Tech%20Operation,%20Biz-ops%20and%20Data%20Squa';
    bs.state.rows.push(row(134, { 'Recording Link': CUT_LINK }));
    await pass(bs);
    expect(await stateOf(134)).toMatchObject({ status: 'WAITING', problem: true });
    expect((await stateOf(134))!.reason).toContain(`(${CUT_LINK.length} characters)`);
    expect(await prisma.meeting.findFirstOrThrow()).toMatchObject({ sourceUrl: '', notRecorded: true });
  });

  // Owner, 9 Dec 2026: "delete in baserow means delete in cadence too".
  it('deletes the meeting made from a row deleted in Baserow, from Cadence and the CRM', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(140), row(141, { 'External Attendee': `${otto.name} (${otto.email})`, 'Recording Link': 'https://glynac-my.sharepoint.com/:v:/g/personal/pia_jalan/EYotto?e=Ab12' }));
    expect(await pass(bs)).toMatchObject({ imported: 2 });
    const first = (await stateOf(140))!.meetingId!;
    const before = await prisma.meeting.findUniqueOrThrow({ where: { id: first } });
    vi.mocked(removeMeetingFromCrm).mockClear();
    bs.state.rows.splice(bs.state.rows.findIndex((r) => r.id === 140), 1);
    await pass(bs);
    expect(await prisma.meeting.findUnique({ where: { id: first } })).toBeNull();
    expect(vi.mocked(removeMeetingFromCrm)).toHaveBeenCalledWith(expect.objectContaining({ twentyMeetingId: before.twentyMeetingId }));
    expect(await stateOf(140)).toMatchObject({ status: 'SKIPPED', reason: REASONS.deletedWithMeeting, meetingId: null });
    expect(await prisma.auditLog.findFirst({ where: { entityId: first, action: 'deleted' } })).toMatchObject({ details: { baserowRowId: 140, deletedInBaserow: true } });
    // The row still there keeps its meeting.
    expect(await stateOf(141)).toMatchObject({ status: 'IMPORTED' });
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('deletes nothing when Baserow does not say the row is gone', async () => {
    microsoft();
    const bs = baserow({ oneRow: 500 });
    expect(await saveBaserowConnection({ enabled: true, baseUrl: `${BASE}/`, tableId: TABLE, token: 'database-token' }, bs.impl)).toMatchObject({ ok: true });
    bs.state.rows.push(row(150));
    await pass(bs);
    bs.state.rows.length = 0;
    await pass(bs);
    expect(await stateOf(150)).toMatchObject({ status: 'IMPORTED' });
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('keeps a meeting a deleted row was only linked to (already in Cadence)', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(150));
    await pass(bs);
    const m = (await prisma.meeting.findFirstOrThrow()).id;
    bs.state.rows.push(row(151));
    await pass(bs);
    expect(await stateOf(151)).toMatchObject({ status: 'DUPLICATE', meetingId: m, reason: REASONS.duplicateDay });
    bs.state.rows.splice(bs.state.rows.findIndex((r) => r.id === 151), 1);
    await pass(bs);
    expect(await stateOf(151)).toMatchObject({ status: 'DUPLICATE' });
    expect(await prisma.meeting.findUnique({ where: { id: m } })).not.toBeNull();
  });

  // Tidying up after a resend: the first row is deleted as the duplicate, the second still stands.
  it('keeps the meeting when another row sent for it is still in Baserow, and that row takes it over', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(170, { 'Meeting Outcome': 'no_recording', 'Recording Link': '' }));
    await pass(bs);
    const m = (await stateOf(170))!.meetingId!;
    bs.state.rows.push(row(171));
    await pass(bs);
    expect(await stateOf(171)).toMatchObject({ status: 'DUPLICATE', meetingId: m });
    bs.state.rows.splice(bs.state.rows.findIndex((r) => r.id === 170), 1);
    await pass(bs);
    expect(await prisma.meeting.findUnique({ where: { id: m } })).toMatchObject({ sourceUrl: WEB_URL });
    expect(await stateOf(170)).toMatchObject({ status: 'SKIPPED', reason: REASONS.deletedMeetingKept(171) });
    expect(await stateOf(171)).toMatchObject({ status: 'IMPORTED', meetingId: m, reason: null });
    // Then that row is deleted too: the meeting goes.
    bs.state.rows.length = 0;
    await pass(bs);
    expect(await prisma.meeting.findUnique({ where: { id: m } })).toBeNull();
    expect(await stateOf(171)).toMatchObject({ status: 'SKIPPED', reason: REASONS.deletedWithMeeting });
  });

  it('watches a row from when it became a meeting, not from when it was booked', async () => {
    microsoft();
    const bs = await switchOn();
    // Booked on 1 Dec for a meeting on 30 Dec; its post-meeting form comes in on 30 Dec.
    bs.state.rows.push(row(180, { 'Meeting Date': 'Wednesday, December 30, 2026 at 2:05 PM CT', 'Meeting Outcome': '' }));
    await pass(bs, new Date('2026-12-01T16:00:00Z'));
    bs.state.rows[bs.state.rows.length - 1] = row(180, { 'Meeting Date': 'Wednesday, December 30, 2026 at 2:05 PM CT', 'Meeting Outcome': 'no_recording', 'Recording Link': '' });
    expect(await pass(bs, new Date('2026-12-30T22:00:00Z'))).toMatchObject({ imported: 1 });
    const m = (await stateOf(180))!.meetingId!;
    // Deleted in Baserow on 2 Jan: 32 days after the row was made, 3 after the meeting.
    bs.state.rows.length = 0;
    await pass(bs, new Date('2027-01-02T16:00:00Z'));
    expect(await prisma.meeting.findUnique({ where: { id: m } })).toBeNull();
  });

  it('closes the ticket of a held row deleted in Baserow', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(160, { Product: '' }));
    await pass(bs);
    expect(await prisma.ticket.findFirstOrThrow({ where: { baserowRow: { is: { rowId: 160 } } } })).toMatchObject({ open: true });
    bs.state.rows.length = 0;
    await pass(bs);
    expect(await stateOf(160)).toMatchObject({ status: 'SKIPPED', reason: REASONS.deleted });
    expect(await prisma.ticket.findFirstOrThrow({ where: { details: { path: ['rowId'], equals: 160 } } })).toMatchObject({ open: false, outcome: 'left_out' });
  });

  it('does not bring back a meeting that was declined', async () => {
    microsoft();
    const m = await existing({ review: 'DISMISSED', approval: 'DECLINED', declinedAt: new Date('2026-11-30T20:00:00Z'), declineReason: 'Not a real meeting', declinedById: alina.id });
    const bs = await switchOn();
    bs.state.rows.push(row(63));
    expect(await pass(bs)).toMatchObject({ duplicates: 1, imported: 0 });
    expect(await stateOf(63)).toMatchObject({ status: 'DUPLICATE', meetingId: m.id, reason: REASONS.duplicateDeclined });
    expect(await prisma.meeting.count()).toBe(1);
  });

  it('never makes two meetings from one row', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(64));
    const [a, c] = await Promise.all([pass(bs), pass(bs)]);
    expect(a.imported + c.imported + a.duplicates + c.duplicates).toBe(1);
    expect(await prisma.meeting.count()).toBe(1);
  });
});

describe('tickets for Biz Ops (owner, 8 Dec 2026), and the connection', () => {
  beforeEach(async () => { await signedIn(); });
  const names = { people: new Map(), contacts: new Map(), users: new Map() };
  const ticketOf = async (rowId: number) => { const r = await prisma.baserowMeetingRow.findUniqueOrThrow({ where: { tableId_rowId: { tableId: TABLE, rowId } }, include: { ticket: true } }); return r.ticket; };
  const bizOps = () => ({ id: bea.id, name: bea.name, role: bea.role, podIds: [] as string[] });

  it('a held row opens one ticket that says what is wrong and where to put it right, kept up to date, closed by Cadence once the meeting is added', async () => {
    microsoft();
    const bs = await switchOn();
    bs.state.rows.push(row(70, { 'External Attendee': 'Fairman, Curtis (curtis.fairman@schwarz-bank.example)' }));
    expect(await pass(bs)).toMatchObject({ held: 1, changed: true });

    const t = (await ticketOf(70))!;
    expect(t).toMatchObject({ kind: 'BASEROW_ROW', open: true, raisedById: null, note: 'Curtis Fairman (curtis.fairman@schwarz-bank.example) is not in the CRM' });
    expect(t.details).toMatchObject({ scope: 'row', tableId: TABLE, rowId: 70, title: 'Intro with Acme', problems: [{ text: 'Curtis Fairman (curtis.fairman@schwarz-bank.example) is not in the CRM', fix: FIXES.prospectNotInCrm }], cells: { title: 'Intro with Acme', bookedBy: 'pia.jalan', prospects: 'Fairman, Curtis (curtis.fairman@schwarz-bank.example)', products: 'PHH', outcome: 'recording_available' } });
    expect(await prisma.auditLog.count({ where: { entityType: 'ticket', entityId: t.id, action: 'raised', actorLabel: 'Baserow' } })).toBe(1);

    // Admins and Biz Ops are told once, in the bell only, and both open the ticket from it.
    const rung = await prisma.notification.findMany({ where: { kind: 'baserow_row_held' } });
    expect(rung.map((n) => n.userId).sort()).toEqual([b.users.ria.id, bea.id].sort());
    expect(rung[0].payload).toMatchObject({ rowId: 70, title: 'Intro with Acme', ticketId: t.id });
    expect(NOT_EMAILED_KINDS).toContain('baserow_row_held');
    for (const role of ['ADMIN', 'BIZ_OPS'] as const) expect(bellWords(rung[0], names, { role })).toMatchObject({ name: 'Intro with Acme', href: `/tickets/${t.id}`, linkLabel: 'Open the ticket', detail: expect.stringContaining('is not in the CRM') });
    // A bell from before tickets still points admins to Settings.
    expect(bellWords({ ...rung[0], payload: { rowId: 70, title: 'Intro with Acme', reason: 'x' } }, names, { role: 'ADMIN' })).toMatchObject({ href: '/settings?tab=meetings#baserow' });

    // The list shows it as Cadence's, about the meeting and its row.
    expect((await listTickets(true)).find((r) => r.key === `ticket:${t.id}`)).toMatchObject({ kind: 'baserow_row', kindLabel: 'Meeting from Baserow', name: 'Intro with Acme', firm: 'Baserow row 70', raisedBy: 'Cadence', href: `/tickets/${t.id}` });

    // Still held at the next pass: the same ticket, nobody rung again.
    expect(await pass(bs)).toMatchObject({ held: 0, changed: false });
    // Held for something else now: the same ticket says so; nobody rung again.
    bs.state.rows[0] = row(70, { 'External Attendee': 'Fairman, Curtis (curtis.fairman@schwarz-bank.example)', Product: 'Tollbooth' });
    await pass(bs);
    const updated = (await ticketOf(70))!;
    expect(updated.id).toBe(t.id);
    expect(updated.note).toBe('Curtis Fairman (curtis.fairman@schwarz-bank.example) is not in the CRM; Product "Tollbooth" is not one of PHH, Acubooth, Glynac');
    expect((updated.details as { problems: unknown[] }).problems).toHaveLength(2);
    expect(await prisma.auditLog.count({ where: { entityId: t.id, action: 'updated' } })).toBe(1);
    expect(await prisma.ticket.count()).toBe(1);
    expect(await prisma.notification.count({ where: { kind: 'baserow_row_held' } })).toBe(2);

    const o = await baserowOverview(TABLE);
    expect(o.counts).toMatchObject({ held: 1, waitingForForm: 0, imported: 0 });
    expect(o.tickets).toEqual({ rows: 1, connectionId: null });

    // Put right in Baserow: the meeting is added and Cadence closes the ticket with it.
    bs.state.rows[0] = row(70);
    expect(await pass(bs)).toMatchObject({ imported: 1 });
    const m = await prisma.meeting.findFirstOrThrow();
    const closed = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(closed).toMatchObject({ open: false, outcome: 'added', resolvedById: null, meetingId: m.id, resolution: 'Added as a meeting: Intro with Acme.' });
    expect((await listTickets(false)).find((r) => r.key === `ticket:${t.id}`)).toMatchObject({ resolvedBy: 'Cadence', subjectHref: `/meetings/${m.id}` });
    expect((await baserowOverview(TABLE)).tickets).toEqual({ rows: 0, connectionId: null });
  });

  it('Biz Ops leave a row out by closing its ticket; a row put right, set aside or given up on closes its own', async () => {
    microsoft();
    const bs = await switchOn();
    const tollbooth = { Product: 'Tollbooth' };
    bs.state.rows.push(row(71, tollbooth), row(72, tollbooth));
    await pass(bs);
    const t71 = (await ticketOf(71))!;
    // Closing it can never lift anything, and needs a note.
    expect(await closeTicket(t71.id, { note: 'x', lift: true }, bizOps(), { type: 'USER', id: bea.id, label: bea.name })).toMatchObject({ ok: false });
    expect(await closeTicket(t71.id, { note: 'A test row', lift: false }, bizOps(), { type: 'USER', id: bea.id, label: bea.name })).toEqual({ ok: true, message: 'Closed. Baserow row 71 is left out: Cadence will not add it.' });
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t71.id } })).toMatchObject({ open: false, outcome: 'left_out', resolvedById: bea.id, resolution: 'A test row' });
    expect(await stateOf(71)).toMatchObject({ status: 'SKIPPED', reason: 'Left out by Bea Ops when closing its ticket: A test row', problem: false });
    // It is never read again, so no ticket opens for it again.
    await pass(bs);
    expect(await prisma.ticket.count({ where: { kind: 'BASEROW_ROW', open: true } })).toBe(1);

    // Row 72 now only waits for its form: nothing is left to put right.
    const t72 = (await ticketOf(72))!;
    bs.state.rows[1] = row(72, { 'Meeting Outcome': '' });
    await pass(bs);
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t72.id } })).toMatchObject({ open: false, outcome: 'put_right', resolution: 'Nothing is left to put right. The row now waits: Post-meeting form not in yet.' });
    // Held again later: a new ticket, rung again.
    bs.state.rows[1] = row(72, tollbooth);
    await pass(bs);
    const again = (await ticketOf(72))!;
    expect(again.id).not.toBe(t72.id);
    expect(again.open).toBe(true);

    // "Start from now" sets row 72 aside: its ticket closes.
    expect(await startBaserowFromNow(bs.impl)).toMatchObject({ ok: true });
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: again.id } })).toMatchObject({ open: false, outcome: 'left_out', resolution: 'The row is left out: Set aside when "Start from now" was pressed.' });

    // Given up on after 30 days: its ticket closes.
    bs.state.rows.push(row(80, tollbooth));
    await pass(bs, new Date('2026-12-01T16:00:00Z'));
    const t80 = (await ticketOf(80))!;
    await pass(bs, new Date('2026-12-31T16:05:00Z'));
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t80.id } })).toMatchObject({ open: false, outcome: 'left_out', resolution: expect.stringContaining('Waited 30 days without becoming ready') });

    // Switched off: Cadence reads nothing, so what is open closes and says so.
    bs.state.rows.push(row(81, tollbooth));
    await pass(bs, new Date('2027-01-01T16:00:00Z'));
    const t81 = (await ticketOf(81))!;
    expect(await saveBaserowConnection({ enabled: false, baseUrl: BASE, tableId: TABLE, token: '' }, bs.impl)).toMatchObject({ ok: true });
    expect(await pass(bs)).toMatchObject({ ran: false });
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t81.id } })).toMatchObject({ open: false, outcome: 'switched_off' });
  });

  it('a connection that fails for 30 minutes opens one ticket saying who puts it right; the first read that works closes it', async () => {
    await switchOn();
    const t0 = new Date('2026-12-01T16:00:00Z').getTime();
    const at = (min: number) => new Date(t0 + min * 60_000);
    const refused = baserow({ status: 401 });
    await pass(refused, at(0));
    await pass(refused, at(25));
    expect(await prisma.ticket.count({ where: { kind: 'BASEROW_CONNECTION' } })).toBe(0);
    expect(await baserowStatus()).toMatchObject({ error: expect.stringContaining('refused the token'), errorSince: at(0).toISOString() });

    await pass(refused, at(CONNECTION_GRACE_MS / 60_000 + 1));
    const t = await prisma.ticket.findFirstOrThrow({ where: { kind: 'BASEROW_CONNECTION' } });
    expect(t).toMatchObject({ open: true, note: expect.stringContaining('refused the token') });
    expect(t.details).toMatchObject({ scope: 'connection', since: at(0).toISOString(), fix: expect.stringMatching(/^An admin makes a new database token/) });
    const rung = await prisma.notification.findMany({ where: { kind: 'baserow_connection' } });
    expect(rung.map((n) => n.userId).sort()).toEqual([b.users.ria.id, bea.id].sort());
    expect(bellWords(rung[0], names, { role: 'BIZ_OPS' })).toMatchObject({ href: `/tickets/${t.id}`, linkLabel: 'Open the ticket' });
    expect((await baserowOverview(TABLE)).tickets.connectionId).toBe(t.id);
    // It cannot be closed by hand: it closes itself.
    expect(await closeTicket(t.id, { note: 'done', lift: false }, bizOps(), { type: 'USER', id: bea.id, label: bea.name })).toMatchObject({ ok: false });

    // Failing another way: the same ticket says so, nobody rung again.
    await pass(baserow({ status: 404 }), at(40));
    expect(await prisma.ticket.count({ where: { kind: 'BASEROW_CONNECTION', open: true } })).toBe(1);
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ note: expect.stringContaining(`has no table ${TABLE}`) });
    expect(await prisma.notification.count({ where: { kind: 'baserow_connection' } })).toBe(2);

    // Working again.
    await pass(baserow(), at(45));
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ open: false, outcome: 'working', resolvedById: null });
    expect(await baserowStatus()).toMatchObject({ error: null, errorSince: null });
  });

  it('says who puts each failure right, and an admin for what only Settings can change', () => {
    expect(connectionFix('Baserow refused the token: it is wrong, was deleted, or may not read table 2847.')).toMatch(/^An admin/);
    expect(connectionFix('Baserow has no table 2847 at https://b.test.')).toMatch(/^An admin checks the table id/);
    expect(connectionFix('The Baserow table has no field named "Product". Nothing is imported until it is there.')).toContain('renamed or removed in Baserow');
    expect(connectionFix('Baserow did not answer within 10 seconds at https://b.test.')).toContain('Nothing is lost');
    expect(connectionFix('Baserow could not be reached at https://b.test.')).toContain('Nothing is lost');
    expect(connectionFix('Row 12 could not be worked through: deadlock')).toContain('a problem of its own');
  });

  it('keeps what Baserow does wrong as the last error, and never throws', async () => {
    await switchOn();
    for (const [bs, words] of [
      [baserow({ fail: 'timeout' }), 'did not answer within 10 seconds'],
      [baserow({ fail: 'network' }), 'could not be reached'],
      [baserow({ status: 401 }), 'refused the token'],
      [baserow({ status: 404 }), `has no table ${TABLE}`],
      [baserow({ status: 500 }), 'answered 500'],
      [baserow({ fields: MAPPED_FIELDS.filter((f) => f !== 'Meeting Outcome') }), 'no field named "Meeting Outcome"'],
    ] as const) {
      const r = await pass(bs);
      expect(r).toMatchObject({ ran: true, imported: 0, error: expect.stringContaining(words) });
      expect((await baserowStatus()).error).toContain(words);
    }
    // The same error again is nothing new to log; a good pass clears it.
    expect(await pass(baserow({ fields: MAPPED_FIELDS.filter((f) => f !== 'Meeting Outcome') }))).toMatchObject({ changed: false });
    expect(await pass(baserow())).toMatchObject({ error: null, changed: true });
    expect(await baserowStatus()).toMatchObject({ error: null, fields: { missing: [], rowIdField: true } });
  });
});
