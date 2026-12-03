import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/auth/current-user';
import { getSettings, saveSettingsSection } from '@/lib/settings';
import { LIBRARY_KEY, resetLibraryAddresses } from '@/lib/meetings/library';
import { resetGraphThrottle } from '@/lib/meetings/sharepoint-player';
import { MeetingStage } from '@/components/meetings/meeting-stage';
import { MeetingForm } from '@/components/meetings/meeting-form';
import { GET } from '@/app/api/meetings/[id]/recording/route';
import MeetingPage from '@/app/(app)/meetings/[id]/page';
import { WORKSPACE_TIMEZONE } from '@/lib/workspace';
import { resetDb, seedBasics, type Basics } from './helpers/db';

const auth = vi.hoisted(() => ({ user: vi.fn() }));
vi.mock('@/lib/auth/current-user', () => ({ getCurrentUser: auth.user, requireUser: auth.user, requireAdmin: auth.user, toActor: (u: SessionUser) => ({ id: u.id, role: u.role, podIds: u.podIds }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }), usePathname: () => '/meetings', useSearchParams: () => new URLSearchParams(), notFound: () => { throw new Error('not found'); } }));

/**
 * A library recording plays in Cadence's own player, so its transcript follows it (2 December 2026):
 * the route sends whoever may open the meeting to Microsoft's short-lived address for the file.
 */
const SITE = 'https://glynac.sharepoint.com/sites/MeetingRecordings';
const EMBED = `${SITE}/_layouts/15/embed.aspx?UniqueId=88a4d11b-3f06-4bff-a726-8576be121d20`;
const DOWNLOAD = `${SITE}/_layouts/15/download.aspx?UniqueId=88a4d11b-3f06-4bff-a726-8576be121d20&Translate=false&tempauth=v1.signed-for-this-file&ApiVersion=2.0`;
const TOKEN = `header.${Buffer.from(JSON.stringify({ roles: ['Files.Read.All', 'Sites.Selected'] })).toString('base64url')}.app-token-signature`;
const REFUSAL = 'Access denied. Tenant 22222222 app 11111111 lacks permission on site-1';

type Call = { url: string; auth: string | null; redirect: string | undefined };
/** Microsoft played here: the app's token, then whatever `item` says the copy is. */
function microsoft(item: () => Response) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
    if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: TOKEN });
    if (url.startsWith('https://graph.microsoft.com/v1.0/drives/lib-drive/items/copy-1/content')) return new Response(null, { status: 302, headers: { location: DOWNLOAD } });
    if (url.startsWith('https://graph.microsoft.com/v1.0/drives/lib-drive/items/copy-1?')) return item();
    return Response.json({ error: { message: `unexpected ${url}` } }, { status: 404 });
  }) as typeof fetch;
  vi.stubGlobal('fetch', impl);
  return { calls, graph: () => calls.filter((c) => c.url.includes('/v1.0/drives/')) };
}
const theCopy = () => Response.json({ id: 'copy-1', '@microsoft.graph.downloadUrl': DOWNLOAD });

let b: Basics;
const as = (u: Basics['users'][keyof Basics['users']] | null, podIds: string[] = []) => auth.user.mockResolvedValue(u ? { ...u, timezone: WORKSPACE_TIMEZONE, podIds, pods: [] } : null);
const ask = (id: string) => GET(new Request(`https://cadence.test/api/meetings/${id}/recording`), { params: Promise.resolve({ id }) });
const meeting = (data: Record<string, unknown> = {}) => prisma.meeting.create({
  data: { title: 'Kick-off', provider: 'SHAREPOINT', sourceUrl: 'https://glynac-my.sharepoint.com/:v:/g/personal/alisa/EYx1abc', occurredAt: new Date('2026-11-10T15:00:00Z'), bookedById: b.users.karson.id, createdById: b.users.karson.id, libraryStatus: 'DONE', libraryItemId: 'copy-1', libraryUrl: `${SITE}/Shared%20Documents/Kick-off.mp4`, libraryEmbedUrl: EMBED, ...data },
});
/** Nothing Microsoft said, and never Cadence's token, in what the browser gets. */
async function leaksNothing(res: Response) {
  const said = `${await res.clone().text()} ${[...res.headers].flat().join(' ')}`;
  expect(said).not.toContain(TOKEN);
  expect(said).not.toContain('app-token-signature');
  expect(said).not.toContain('Access denied');
  expect(said).not.toContain('site-1');
  expect(said).not.toContain('lib-drive');
}

beforeEach(async () => {
  await resetDb(); b = await seedBasics(); resetGraphThrottle(); resetLibraryAddresses();
  const { signIn } = await getSettings();
  await saveSettingsSection('signIn', { ...signIn, microsoftClientId: '11111111-1111-4111-8111-111111111111', microsoftTenantId: '22222222-2222-4222-8222-222222222222', microsoftClientSecret: `secret-${Math.random()}` });
  await prisma.setting.create({ data: { key: LIBRARY_KEY, value: { siteUrl: SITE, siteId: 'site-1', driveId: 'lib-drive', rootId: 'root-1', check: { at: new Date().toISOString(), ok: true } } } });
  as(b.users.daniel, [b.pods.Leigh.id]);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("a meeting's recording route", () => {
  it('refuses anyone not signed in, and asks Microsoft nothing', async () => {
    const ms = microsoft(theCopy);
    const m = await meeting();
    as(null);
    const res = await ask(m.id);
    expect(res.status).toBe(401);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(ms.calls).toEqual([]);
  });

  it('has no recording for an id it does not know, or a meeting that was removed', async () => {
    const ms = microsoft(theCopy);
    expect((await ask('no-such-meeting')).status).toBe(404);
    const removed = await meeting({ review: 'DISMISSED' });
    expect((await ask(removed.id)).status).toBe(404);
    expect(ms.calls).toEqual([]);
  });

  it('holds a declined meeting to the rule of its page: its booker, their pod and whoever may add it back', async () => {
    const ms = microsoft(theCopy);
    const m = await meeting({ review: 'DISMISSED', approval: 'DECLINED' });
    // Daniel is in another pod: to him the meeting is not there, as on its page.
    const refused = await ask(m.id);
    expect(refused.status).toBe(404);
    expect(refused.headers.get('location')).toBeNull();
    expect(ms.calls).toEqual([]);
    as(b.users.karson, [b.pods.Alisa.id]);
    expect((await ask(m.id)).status).toBe(302);
    as(b.users.alisa, [b.pods.Alisa.id]);
    expect((await ask(m.id)).status).toBe(302);
    as(b.users.ria);
    expect((await ask(m.id)).status).toBe(302);
  });

  it("sends whoever may open the meeting to Microsoft's address for the library copy, and stores nothing", async () => {
    const ms = microsoft(theCopy);
    const m = await meeting();
    // Anyone in the company opens an approved meeting: Daniel is in no pod of its booker.
    const res = await ask(m.id);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(DOWNLOAD);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toBe('');
    await leaksNothing(res);
    // Graph is asked as the app, for this file's address only; the file itself is never fetched.
    expect(ms.graph()).toEqual([{ url: 'https://graph.microsoft.com/v1.0/drives/lib-drive/items/copy-1?select=id,@microsoft.graph.downloadUrl', auth: `Bearer ${TOKEN}`, redirect: undefined }]);
    expect(ms.calls.some((c) => c.url.includes('download.aspx'))).toBe(false);
    // A player asks again for each part it plays: within the minute Graph is not asked again (S16).
    expect((await ask(m.id)).headers.get('location')).toBe(DOWNLOAD);
    expect(ms.graph()).toHaveLength(1);
    expect(JSON.stringify(await prisma.meeting.findUniqueOrThrow({ where: { id: m.id } }))).not.toContain('tempauth');
  });

  it("reads the address from Graph's own redirect when the file's details do not carry it, without following it", async () => {
    const ms = microsoft(() => Response.json({ id: 'copy-1' }));
    const m = await meeting();
    const res = await ask(m.id);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(DOWNLOAD);
    expect(ms.graph()[1]).toMatchObject({ url: 'https://graph.microsoft.com/v1.0/drives/lib-drive/items/copy-1/content', redirect: 'manual' });
    expect(ms.calls.some((c) => c.url.includes('download.aspx'))).toBe(false);
  });

  it('serves only a copy that is in the library: an original in OneDrive keeps its frame', async () => {
    const ms = microsoft(theCopy);
    for (const data of [{ libraryStatus: 'PENDING', libraryItemId: null }, { libraryStatus: 'COPYING', libraryItemId: null }, { libraryStatus: 'FAILED', libraryItemId: 'copy-1' }, { libraryStatus: null, libraryItemId: null }, { libraryStatus: 'DONE', libraryItemId: null }]) {
      const res = await ask((await meeting(data)).id);
      expect(res.status).toBe(404);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(ms.calls).toEqual([]);
    // No library set up at all.
    await prisma.setting.deleteMany({ where: { key: LIBRARY_KEY } });
    expect((await ask((await meeting()).id)).status).toBe(404);
    expect(ms.calls).toEqual([]);
  });

  it('says nothing of what Microsoft said when Graph refuses, loses the file, or gives another address', async () => {
    const m = await meeting();
    microsoft(() => Response.json({ error: { code: 'accessDenied', message: REFUSAL } }, { status: 403 }));
    const refused = await ask(m.id);
    expect(refused.status).toBe(502);
    expect(refused.headers.get('location')).toBeNull();
    expect(refused.headers.get('cache-control')).toContain('no-store');
    await leaksNothing(refused);

    microsoft(() => Response.json({ error: { code: 'itemNotFound', message: REFUSAL } }, { status: 404 }));
    const lost = await ask(m.id);
    expect(lost.status).toBe(404);
    await leaksNothing(lost);

    // Only SharePoint's own address is handed on, and never one that carries Cadence's token.
    for (const address of ['https://evil.example/download.aspx?tempauth=x', 'http://glynac.sharepoint.com/x.mp4', `${SITE}/x.mp4?access_token=${TOKEN}`, 42]) {
      const ms = microsoft(() => Response.json({ id: 'copy-1', '@microsoft.graph.downloadUrl': address }));
      // The redirect from the file's content is no way round it either.
      const impl = globalThis.fetch;
      vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith('/content') ? new Response(null, { status: 302, headers: { location: String(address) } }) : impl(input, init))) as typeof fetch);
      const res = await ask(m.id);
      expect(res.status).toBe(502);
      expect(res.headers.get('location')).toBeNull();
      await leaksNothing(res);
      expect(ms.graph().length).toBeGreaterThan(0);
    }
  });

  it('answers 502 while Microsoft says to slow down, and asks it nothing more meanwhile', async () => {
    const m = await meeting();
    const ms = microsoft(() => Response.json({ error: { message: REFUSAL } }, { status: 429, headers: { 'retry-after': '120' } }));
    const res = await ask(m.id);
    expect(res.status).toBe(502);
    await leaksNothing(res);
    expect(ms.graph()).toHaveLength(1);
    expect((await ask(m.id)).status).toBe(502);
    expect(ms.graph()).toHaveLength(1);
  });
});

describe('the stage and the form', () => {
  const stage = (over: Record<string, unknown>) => renderToStaticMarkup(createElement(MeetingStage, {
    title: 'Kick-off', provider: 'SHAREPOINT', sourceUrl: `${SITE}/Shared%20Documents/Kick-off.mp4`, embedUrl: EMBED, mediaUrl: null, providerLabel: 'Meeting Recordings library', providerNote: null, isJoinLink: false,
    transcript: 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Alisa Senior>Thanks for making the time.\n\n00:00:05.000 --> 00:00:09.000\n<v Dummy One>Happy to.', transcriptFormat: 'vtt', ...over,
  } as Parameters<typeof MeetingStage>[0]));

  it('plays a library copy in its own player, with lines that seek; the frame alone shows times for reference', () => {
    const own = stage({ mediaUrl: '/api/meetings/m1/recording' });
    expect(own).toContain('<video src="/api/meetings/m1/recording"');
    expect(own).not.toContain('<iframe');
    expect(own).toContain('Jump to this moment');
    expect(own).toContain('Following playback');
    expect(own).not.toContain('Timestamps are for reference');
    const framed = stage({});
    expect(framed).toContain('<iframe');
    expect(framed).not.toContain('<video');
    expect(framed).toContain('Timestamps are for reference');
    expect(framed).not.toContain('Jump to this moment');
  });

  it("the meeting's page hands the stage the route and the frame once the copy is in the library, and the frame alone before", async () => {
    as(b.users.daniel, [b.pods.Leigh.id]);
    // The stage's props as the page sets them (the page holds server components, so it is not drawn).
    type Node = { type?: unknown; props?: { children?: unknown } & Record<string, unknown> };
    const find = (node: unknown): Record<string, unknown> | null => {
      if (Array.isArray(node)) { for (const n of node) { const hit = find(n); if (hit) return hit; } return null; }
      const el = node as Node | null;
      if (!el || typeof el !== 'object' || !el.props) return null;
      return el.type === MeetingStage ? el.props : find(el.props.children);
    };
    const stageOf = async (id: string) => find(await MeetingPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }));
    const ORIGINAL = 'https://glynac-my.sharepoint.com/personal/alisa/_layouts/15/embed.aspx?UniqueId=11111111-2222-4333-8444-555555555555';
    const copied = await meeting({ embedUrl: ORIGINAL });
    expect(await stageOf(copied.id)).toMatchObject({ mediaUrl: `/api/meetings/${copied.id}/recording`, embedUrl: EMBED, sourceUrl: `${SITE}/Shared%20Documents/Kick-off.mp4` });
    // Not copied yet: the original in its frame, as before, and no route.
    const waiting = await meeting({ libraryStatus: 'COPYING', libraryItemId: null, libraryEmbedUrl: null, libraryUrl: null, embedUrl: ORIGINAL });
    expect(await stageOf(waiting.id)).toMatchObject({ mediaUrl: null, embedUrl: ORIGINAL });
  });

  it('the form has no transcript section, and still carries the transcript and its key with the save', () => {
    const html = renderToStaticMarkup(createElement(MeetingForm, { mode: 'edit', fos: [{ id: 'u1', name: 'Karson' }], initial: { id: 'm1', title: 'Kick-off', sourceUrl: '', notRecorded: true, bookedById: 'u1', occurredAt: '2026-11-10', team: [], prospects: [], products: ['PHH'], transcript: 'Alisa: Hello', transcriptKey: 'abc123' } }));
    expect(html).toContain('<input type="hidden" name="transcript" value="Alisa: Hello"/>');
    expect(html).toContain('<input type="hidden" name="transcriptKey" value="abc123"/>');
    expect(html).not.toContain('transcript-heading');
    expect(html).not.toContain('<textarea');
    for (const words of ['Add a transcript', 'Add the speakers', '>Transcript<', '>Show<']) expect(html).not.toContain(words);
  });
});
