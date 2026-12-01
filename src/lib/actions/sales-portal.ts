'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin, requireUser } from '../auth/current-user';
import { canCreateCampaign } from '../auth/rbac';
import { logAudit, userActor } from '../audit';
import { prisma } from '../db';
import { EVENTS_NOT_LOADED, cleanPortalUrl, fetchPortalEvents, salesPortalConnection, type PortalEvent, type PortalPhase } from '../sales-portal';
import { getSettings, saveSettingsSection } from '../settings';
import type { ActionResult } from './users';

/**
 * The studio's "Which event?" list (owner, 1 Dec 2026). Only for a pod this person may make campaigns for, and with
 * their own email from the session, so the portal's per-pod wall holds. Any failure is the one line the studio shows.
 */
export async function eventChoicesAction(podId: string, phase: PortalPhase): Promise<{ ok: true; events: PortalEvent[] } | { ok: false; error: string }> {
  const user = await requireUser();
  if (typeof podId !== 'string' || !podId || (phase !== 'PRE' && phase !== 'POST')) return { ok: false, error: EVENTS_NOT_LOADED };
  const pod = await prisma.pod.findUnique({ where: { id: podId }, select: { id: true } });
  if (!pod || !canCreateCampaign(user, pod.id)) return { ok: false, error: EVENTS_NOT_LOADED };
  const connection = await salesPortalConnection();
  if (!connection) return { ok: false, error: EVENTS_NOT_LOADED };
  const r = await fetchPortalEvents(connection, { phase, cadencePodId: pod.id, email: user.email });
  if (!r.ok) {
    console.warn('[sales-portal] event list not loaded:', r.error);
    return { ok: false, error: EVENTS_NOT_LOADED };
  }
  return r;
}

/**
 * Settings > Sales Portal: the portal's address and its events key, entered here instead of on the server (owner,
 * 1 Dec 2026: no devops step). Both are tried against the portal first and kept only if it accepts them; the key is
 * never shown again or audited.
 */
export async function saveSalesPortalAction(formData: FormData): Promise<ActionResult> {
  const admin = await requireAdmin();
  const current = (await getSettings()).salesPortal;
  if (formData.get('remove')) {
    await saveSettingsSection('salesPortal', { url: '', eventsKey: '' });
    await logAudit({ entityType: 'settings', entityId: 'salesPortal', action: 'updated', actor: userActor(admin), details: { url: null, eventsKey: 'removed' } });
    revalidatePath('/settings');
    return { ok: true, message: 'The Sales Portal is no longer connected. The studio stops asking about events.' };
  }
  const rawUrl = String(formData.get('url') ?? '').trim();
  const url = cleanPortalUrl(rawUrl);
  if (!url) return { ok: false, error: 'Enter the Sales Portal’s address, starting with https://.' };
  const typed = String(formData.get('eventsKey') ?? '').trim();
  if (typed && (typed.length > 500 || /\s/.test(typed))) return { ok: false, error: 'That does not look like a Sales Portal key.' };
  const key = typed || current.eventsKey;
  if (!key) return { ok: false, error: 'Paste the key from the Sales Portal (Settings > API keys, with "Read registered events").' };
  const check = await fetchPortalEvents({ url, key }, { phase: 'PRE', email: admin.email });
  if (!check.ok) return { ok: false, error: check.error };
  await saveSettingsSection('salesPortal', { url, eventsKey: key });
  await logAudit({ entityType: 'settings', entityId: 'salesPortal', action: 'updated', actor: userActor(admin), details: { url, eventsKey: typed ? 'set' : 'kept' } });
  revalidatePath('/settings');
  return { ok: true, message: 'Saved. The Sales Portal accepted the key, and the campaign studio now asks whether a campaign is for an event.' };
}
