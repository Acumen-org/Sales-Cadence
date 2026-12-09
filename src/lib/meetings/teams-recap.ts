import { env } from '../env';
import { graphThrottled, noteThrottle } from './sharepoint-player';

/**
 * A Teams recap link (`teams.microsoft.com/l/meetingrecap?driveId=...&driveItemId=...`) names the
 * recording's file outright: the drive it sits in and the item. Graph gives that file's own SharePoint
 * address, and Cadence keeps that address as the meeting's link, so the player, the library copy and
 * the Teams transcript work as they do for a pasted OneDrive link (owner, 2 Dec 2026: the Baserow
 * import, which gets recap links from the booking workflow).
 *
 * Asked with the app's own token and Files.Read.All, like `recordingFromGraph`.
 */

const TIMEOUT_MS = 8000;
const MEDIA_NAME = /\.(mp4|webm|m4v|mov|wmv|avi|mkv|mpe?g|mp3|wav|m4a|aac)$/i;
const graphUrl = () => env().MICROSOFT_GRAPH_URL.replace(/\/+$/, '');
const isHost = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

export type RecapIds = { driveId: string; itemId: string };

/** The file a recap link names, or null when the link is not a recap link with both ids. */
export function parseRecapLink(raw: string): RecapIds | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || !(isHost(host, 'teams.microsoft.com') || isHost(host, 'teams.live.com'))) return null;
  if (!/\/l\/meetingrecap\b/i.test(u.pathname)) return null;
  const driveId = u.searchParams.get('driveId')?.trim();
  const itemId = u.searchParams.get('driveItemId')?.trim();
  return driveId && itemId ? { driveId, itemId } : null;
}

/** True for any recap link, with its ids or without. */
export function isRecapLink(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase();
    return (isHost(host, 'teams.microsoft.com') || isHost(host, 'teams.live.com')) && /\/l\/meetingrecap\b/i.test(u.pathname);
  } catch {
    return false;
  }
}

export type RecapAnswer =
  /** `recordedAt`: when the recording was made (the file's createdDateTime), to tell another meeting's recording. */
  | { webUrl: string; name: string; recordedAt: Date | null }
  /** Microsoft turned the app away (401, 403). */
  | { refused: string }
  /** Microsoft has no file under those ids (deleted, expired, another company's, or a link cut short); `why` is its own answer. */
  | { gone: true; why: string }
  /** A file, but not a video or audio one, or not in SharePoint. */
  | { notRecording: true }
  /** Not asked, or no answer (throttled, timed out): ask again later. */
  | null;

/** The recording a recap link names, from Graph: its SharePoint address. */
export async function recapRecording(ids: RecapIds, token: string, fetchImpl: typeof fetch = fetch, base = graphUrl()): Promise<RecapAnswer> {
  if (graphThrottled()) return null;
  let res: Response;
  try {
    // The fields recordingFromGraph reads, and the file's own address.
    res = await fetchImpl(`${base}/v1.0/drives/${encodeURIComponent(ids.driveId)}/items/${encodeURIComponent(ids.itemId)}?$select=name,file,sharepointIds,createdDateTime,video,parentReference,webUrl`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return null;
  }
  if (noteThrottle(res)) return null;
  const body = (await res.json().catch(() => ({}))) as { name?: unknown; file?: { mimeType?: unknown }; webUrl?: unknown; createdDateTime?: unknown; error?: { code?: unknown; message?: unknown } };
  if (res.status === 401 || res.status === 403) return { refused: String(body.error?.message ?? res.status).split(/\r?\n/)[0] };
  // A drive or item id Microsoft cannot read as one is no file either.
  // Microsoft's own answer goes on the ticket: a 400 (ids it cannot read) and a 404 (no such file) have
  // different causes (production, 9 Dec 2026: rows held as "deleted or expired" for a call made that day).
  if (res.status === 404 || res.status === 400 || res.status === 410) {
    const code = typeof body.error?.code === 'string' ? body.error.code : '';
    const message = typeof body.error?.message === 'string' ? body.error.message.split(/\r?\n/)[0].slice(0, 200) : '';
    return { gone: true, why: [String(res.status), code, message && message !== code ? message : ''].filter(Boolean).join(' ') };
  }
  if (!res.ok) return null;
  const name = typeof body.name === 'string' ? body.name : '';
  if (!/^(video|audio)\//i.test(String(body.file?.mimeType ?? '')) && !MEDIA_NAME.test(name)) return { notRecording: true };
  let web: URL;
  try { web = new URL(String(body.webUrl ?? '')); } catch { return { notRecording: true }; }
  // Only a SharePoint or OneDrive address is kept, whatever the answer says.
  if (web.protocol !== 'https:' || !web.hostname.toLowerCase().endsWith('.sharepoint.com')) return { notRecording: true };
  const made = typeof body.createdDateTime === 'string' ? new Date(body.createdDateTime) : null;
  return { webUrl: web.toString(), name, recordedAt: made && !Number.isNaN(made.getTime()) ? made : null };
}
