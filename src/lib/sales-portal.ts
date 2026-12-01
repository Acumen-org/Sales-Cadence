import { z } from 'zod';
import { env } from './env';
import { getSettings } from './settings';

/**
 * The Sales Portal's registered events, for the studio's "Which event?" (owner, 1 Dec 2026; the portal's
 * docs/CADENCE_EVENTS.md). GET {address}/api/v1/feed/events?phase=pre|post&cadencePodId=…&email=… with a key made in
 * the portal with "Read registered events". The portal answers with the registered events of the campaign's pod
 * (matched on the Cadence pod id set in the portal) and of every pod the person making it is in.
 *
 * A campaign never waits on the portal: a short time limit, and any failure is one line in the studio.
 */

const TIMEOUT_MS = 3_500;
export const EVENTS_NOT_LOADED = 'The event list could not be loaded.';

const FeedSchema = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().max(300),
    when: z.string().max(100).nullish(),
    place: z.string().max(300).nullish(),
    podName: z.string().max(200).nullish(),
  }).passthrough()).max(1000),
});

/** One event the studio offers. */
export type PortalEvent = { id: string; name: string; when: string | null; place: string | null; podName: string | null };
export type PortalPhase = 'PRE' | 'POST';
type Source = 'server' | 'settings';
export type PortalConnection = { url: string; key: string };
/** For Settings > Sales Portal: what is set, and where. Never the key itself. */
export type PortalState = { url: { value: string; from: Source } | null; key: { from: Source } | null };

/**
 * A portal address as Cadence keeps it: https (http only for this machine), no user, query or fragment, no trailing
 * slash. Null when it is not one.
 */
export function cleanPortalUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

export async function salesPortalState(): Promise<PortalState> {
  const e = env();
  const s = (await getSettings()).salesPortal;
  const urlEnv = e.SALES_PORTAL_URL?.trim(), keyEnv = e.SALES_PORTAL_EVENTS_KEY?.trim();
  return {
    url: urlEnv ? { value: cleanPortalUrl(urlEnv) ?? urlEnv, from: 'server' } : s.url ? { value: s.url, from: 'settings' } : null,
    key: keyEnv ? { from: 'server' } : s.eventsKey ? { from: 'settings' } : null,
  };
}

/** The address and key to ask with, the server's winning over Settings; null until both are set. */
export async function salesPortalConnection(): Promise<PortalConnection | null> {
  const e = env();
  const s = (await getSettings()).salesPortal;
  const url = cleanPortalUrl(e.SALES_PORTAL_URL?.trim() || s.url);
  const key = e.SALES_PORTAL_EVENTS_KEY?.trim() || s.eventsKey;
  return url && key ? { url, key } : null;
}

export type FetchResult = { ok: true; events: PortalEvent[] } | { ok: false; error: string };

/** The portal's registered events for a pod and the person making the campaign, or why not, in words. */
export async function fetchPortalEvents(c: PortalConnection, q: { phase: PortalPhase; cadencePodId?: string; email?: string }, fetchImpl: typeof fetch = fetch): Promise<FetchResult> {
  const params = new URLSearchParams({ phase: q.phase === 'PRE' ? 'pre' : 'post' });
  if (q.cadencePodId) params.set('cadencePodId', q.cadencePodId);
  if (q.email) params.set('email', q.email);
  let res: Response;
  try {
    res = await fetchImpl(`${c.url}/api/v1/feed/events?${params}`, { headers: { authorization: `Bearer ${c.key}`, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error', cache: 'no-store' });
  } catch {
    return { ok: false, error: `The Sales Portal did not answer at ${c.url}.` };
  }
  if (res.status === 401) return { ok: false, error: 'The Sales Portal refused the key (wrong, or revoked).' };
  if (res.status === 403) return { ok: false, error: 'This key may not read events. In the Sales Portal, make one with "Read registered events".' };
  if (!res.ok) return { ok: false, error: `The Sales Portal answered ${res.status}.` };
  let body: unknown;
  try { body = await res.json(); } catch { body = null; }
  const parsed = FeedSchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: 'The Sales Portal sent an event list Cadence cannot read.' };
  return { ok: true, events: parsed.data.data.map(e => ({ id: e.id, name: e.name.trim() || 'Untitled event', when: e.when?.trim() || null, place: e.place?.trim() || null, podName: e.podName?.trim() || null })) };
}
