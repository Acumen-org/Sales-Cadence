import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/auth/current-user';
import { invalidateSettingsCache } from '@/lib/settings';
import { resetDb, seedBasics, type Basics } from './helpers/db';

const auth = vi.hoisted(() => ({ user: vi.fn() }));
vi.mock('@/lib/auth/current-user', async () => {
  const { ForbiddenError, isAdmin } = await import('@/lib/auth/rbac');
  return {
    requireUser: auth.user,
    // As the real one: anyone but an admin is refused.
    requireAdmin: async () => {
      const user = await auth.user();
      if (!isAdmin(user)) throw new ForbiddenError('Admin only.');
      return user;
    },
    toActor: (user: SessionUser) => user,
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
const { eventChoicesAction, saveSalesPortalAction } = await import('@/lib/actions/sales-portal');
const { EVENTS_NOT_LOADED, cleanPortalUrl, fetchPortalEvents, salesPortalConnection, salesPortalState } = await import('@/lib/sales-portal');
const { resetEnvCache } = await import('@/lib/env');

const as = (user: User, podIds: string[] = []): SessionUser => ({ ...user, podIds, pods: [] });
const form = (values: Record<string, string>) => { const fd = new FormData(); for (const [k, v] of Object.entries(values)) fd.set(k, v); return fd; };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const FORUM = { id: 'trk-forum', name: 'Great Lakes Advisor Forum', organiser: 'GLAF', firstDay: '2027-02-06', lastDay: '2027-02-07', when: 'Feb 6–7', place: 'Chicago, IL', podId: 'pod-north', podName: 'Northfield pod' };

describe('the Sales Portal address', () => {
  it('is kept as https, without a trailing slash, query or user; http only for this machine', () => {
    expect(cleanPortalUrl(' https://sales.example.com/ ')).toBe('https://sales.example.com');
    expect(cleanPortalUrl('https://sales.example.com/portal//')).toBe('https://sales.example.com/portal');
    expect(cleanPortalUrl('http://localhost:8788')).toBe('http://localhost:8788');
    expect(cleanPortalUrl('http://sales.example.com')).toBeNull();
    expect(cleanPortalUrl('https://user:pw@sales.example.com')).toBeNull();
    expect(cleanPortalUrl('https://sales.example.com/?x=1')).toBeNull();
    expect(cleanPortalUrl('sales.example.com')).toBeNull();
    expect(cleanPortalUrl('javascript:alert(1)')).toBeNull();
  });
});

describe('asking the Sales Portal for its events', () => {
  const connection = { url: 'https://sales.example.com', key: 'sp_key' };

  it('asks for the phase, the pod and the person, with the key, and reads the list', async () => {
    const fetchImpl = vi.fn(async () => json({ data: [FORUM, { id: 'trk-dinner', name: ' ', podId: 'pod-north', podName: 'Northfield pod' }], serverTime: 'now' }));
    const r = await fetchPortalEvents(connection, { phase: 'POST', cadencePodId: 'pod-1', email: 'a@b.c' }, fetchImpl as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, events: [
      { id: 'trk-forum', name: 'Great Lakes Advisor Forum', when: 'Feb 6–7', place: 'Chicago, IL', podName: 'Northfield pod' },
      { id: 'trk-dinner', name: 'Untitled event', when: null, place: null, podName: 'Northfield pod' },
    ] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://sales.example.com/api/v1/feed/events?phase=post&cadencePodId=pod-1&email=a%40b.c');
    expect(init.headers.authorization).toBe('Bearer sp_key');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('says in words why not: refused, wrong scope, no answer, another status, an unreadable list', async () => {
    const ask = (answer: () => Promise<Response>) => fetchPortalEvents(connection, { phase: 'PRE', email: 'a@b.c' }, answer as unknown as typeof fetch);
    expect(await ask(async () => json({}, 401))).toEqual({ ok: false, error: 'The Sales Portal refused the key (wrong, or revoked).' });
    expect(await ask(async () => json({}, 403))).toEqual({ ok: false, error: 'This key may not read events. In the Sales Portal, make one with "Read registered events".' });
    expect(await ask(async () => { throw new TypeError('fetch failed'); })).toEqual({ ok: false, error: 'The Sales Portal did not answer at https://sales.example.com.' });
    expect(await ask(async () => json({}, 502))).toEqual({ ok: false, error: 'The Sales Portal answered 502.' });
    expect(await ask(async () => json({ data: [{ id: 'bad id', name: 'x' }] }))).toEqual({ ok: false, error: 'The Sales Portal sent an event list Cadence cannot read.' });
    expect(await ask(async () => new Response('<html>', { status: 200 }))).toEqual({ ok: false, error: 'The Sales Portal sent an event list Cadence cannot read.' });
  });
});

/** Settings > Sales Portal: the address and key, entered by an admin (owner, 1 Dec 2026), kept only if the portal accepts them. */
describe('Settings > Sales Portal', () => {
  let b: Basics;
  const answers = vi.fn();
  beforeEach(async () => {
    await resetDb(); b = await seedBasics();
    auth.user.mockResolvedValue(as(b.users.ria));
    vi.stubEnv('SALES_PORTAL_URL', '');
    vi.stubEnv('SALES_PORTAL_EVENTS_KEY', '');
    resetEnvCache();
    answers.mockReset();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string> }) => answers(url, init.headers.authorization)));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetEnvCache(); });

  it('keeps an address and key the portal accepts, never audits the key, and disconnects', async () => {
    answers.mockImplementation(async (_url: string, key: string) => (key === 'Bearer sp_good' ? json({ data: [] }) : json({}, 401)));
    expect(await salesPortalConnection()).toBeNull();
    expect(await saveSalesPortalAction(form({ url: 'http://sales.example.com', eventsKey: 'sp_good' }))).toEqual({ ok: false, error: 'Enter the Sales Portal’s address, starting with https://.' });
    expect(await saveSalesPortalAction(form({ url: 'https://sales.example.com', eventsKey: '' }))).toMatchObject({ ok: false, error: expect.stringContaining('Paste the key') });
    expect(await saveSalesPortalAction(form({ url: 'https://sales.example.com', eventsKey: 'sp_bad' }))).toEqual({ ok: false, error: 'The Sales Portal refused the key (wrong, or revoked).' });
    expect(await salesPortalConnection()).toBeNull();

    expect(await saveSalesPortalAction(form({ url: 'https://sales.example.com/', eventsKey: ' sp_good ' }))).toMatchObject({ ok: true });
    // The check sends the admin's own email: the portal needs a pod or a person.
    expect(answers.mock.calls.at(-1)![0]).toBe('https://sales.example.com/api/v1/feed/events?phase=pre&email=ria%40cadence.local');
    invalidateSettingsCache();
    expect(await salesPortalConnection()).toEqual({ url: 'https://sales.example.com', key: 'sp_good' });
    expect(await salesPortalState()).toEqual({ url: { value: 'https://sales.example.com', from: 'settings' }, key: { from: 'settings' } });

    // A new address with the key field left empty keeps the saved key.
    expect(await saveSalesPortalAction(form({ url: 'https://portal.example.com', eventsKey: '' }))).toMatchObject({ ok: true });
    invalidateSettingsCache();
    expect(await salesPortalConnection()).toEqual({ url: 'https://portal.example.com', key: 'sp_good' });
    const audits = await prisma.auditLog.findMany({ where: { entityType: 'settings', entityId: 'salesPortal' } });
    expect(audits.length).toBe(2);
    expect(JSON.stringify(audits)).not.toContain('sp_good');

    expect(await saveSalesPortalAction(form({ remove: '1' }))).toMatchObject({ ok: true });
    invalidateSettingsCache();
    expect(await salesPortalConnection()).toBeNull();
  });

  it('the server’s address and key win; only an admin sets them', async () => {
    vi.stubEnv('SALES_PORTAL_URL', 'https://server.example.com/');
    vi.stubEnv('SALES_PORTAL_EVENTS_KEY', 'sp_server');
    resetEnvCache();
    expect(await salesPortalConnection()).toEqual({ url: 'https://server.example.com', key: 'sp_server' });
    expect(await salesPortalState()).toEqual({ url: { value: 'https://server.example.com', from: 'server' }, key: { from: 'server' } });
    auth.user.mockResolvedValue(as(b.users.alisa, [b.pods.Alisa.id]));
    await expect(saveSalesPortalAction(form({ url: 'https://sales.example.com', eventsKey: 'sp_good' }))).rejects.toThrow('Admin only.');
  });
});

/** The studio's "Which event?" list. */
describe('the event choices for a campaign', () => {
  let b: Basics;
  const answers = vi.fn();
  beforeEach(async () => {
    await resetDb(); b = await seedBasics();
    vi.stubEnv('SALES_PORTAL_URL', 'https://sales.example.com');
    vi.stubEnv('SALES_PORTAL_EVENTS_KEY', 'sp_read');
    resetEnvCache();
    answers.mockReset();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => answers(url)));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetEnvCache(); });

  it('asks for the campaign’s pod with the person’s own email from the session', async () => {
    answers.mockResolvedValue(json({ data: [FORUM] }));
    auth.user.mockResolvedValue(as(b.users.alisa, [b.pods.Alisa.id]));
    expect(await eventChoicesAction(b.pods.Alisa.id, 'PRE')).toEqual({ ok: true, events: [{ id: 'trk-forum', name: 'Great Lakes Advisor Forum', when: 'Feb 6–7', place: 'Chicago, IL', podName: 'Northfield pod' }] });
    expect(answers).toHaveBeenCalledWith(`https://sales.example.com/api/v1/feed/events?phase=pre&cadencePodId=${b.pods.Alisa.id}&email=alisa%40cadence.local`);
  });

  it('never asks for a pod the person cannot make campaigns for', async () => {
    auth.user.mockResolvedValue(as(b.users.alisa, [b.pods.Alisa.id]));
    expect(await eventChoicesAction(b.pods.Leigh.id, 'PRE')).toEqual({ ok: false, error: EVENTS_NOT_LOADED });
    expect(await eventChoicesAction('no-such-pod', 'POST')).toEqual({ ok: false, error: EVENTS_NOT_LOADED });
    expect(await eventChoicesAction(b.pods.Alisa.id, 'LATER' as 'PRE')).toEqual({ ok: false, error: EVENTS_NOT_LOADED });
    expect(answers).not.toHaveBeenCalled();
  });

  it('any failure is the one line the studio shows', async () => {
    auth.user.mockResolvedValue(as(b.users.ria));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    answers.mockResolvedValue(json({}, 500));
    expect(await eventChoicesAction(b.pods.Leigh.id, 'POST')).toEqual({ ok: false, error: EVENTS_NOT_LOADED });
    vi.stubEnv('SALES_PORTAL_EVENTS_KEY', '');
    resetEnvCache();
    expect(await eventChoicesAction(b.pods.Leigh.id, 'POST')).toEqual({ ok: false, error: EVENTS_NOT_LOADED });
    expect(answers).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
