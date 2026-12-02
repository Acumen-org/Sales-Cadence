'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireAdmin } from '../auth/current-user';
import { logAudit, userActor } from '../audit';
import { saveBaserowConnection, startBaserowFromNow } from '../baserow/setup';
import { issueText } from '../form-errors';
import type { ActionResult } from './users';

const SaveSchema = z.object({
  enabled: z.boolean(),
  baseUrl: z.string().trim().min(1, 'Enter the Baserow address.').max(300, 'The Baserow address is too long.'),
  tableId: z.coerce.number({ message: 'Enter the table id, a number.' }).int('Enter the table id, a whole number.').min(1, 'Enter the table id, a number.').max(2_000_000_000, 'That is not a table id.'),
  token: z.string().trim().max(500, 'That does not look like a Baserow token.').refine((v) => !/\s/.test(v), 'That does not look like a Baserow token.'),
});

/**
 * Settings > Meetings and email > Meetings from Baserow, "Save and check" (owner, 2 Dec 2026). Admins only.
 * The token is kept like the Twenty key: never sent back to a browser, never audited; an empty box keeps it.
 */
export async function saveBaserowAction(formData: FormData): Promise<ActionResult> {
  const admin = await requireAdmin();
  const parsed = SaveSchema.safeParse({
    enabled: formData.get('enabled') === 'on',
    baseUrl: String(formData.get('baseUrl') ?? ''),
    tableId: String(formData.get('tableId') ?? ''),
    token: String(formData.get('token') ?? ''),
  });
  if (!parsed.success) return { ok: false, error: issueText(parsed.error.issues) };
  const saved = await saveBaserowConnection(parsed.data);
  if (!saved.ok) return saved;
  const s = saved.settings;
  await logAudit({ entityType: 'settings', entityId: 'baserow', action: 'updated', actor: userActor(admin), details: { enabled: s.enabled, baseUrl: s.baseUrl, tableId: s.tableId, token: parsed.data.token ? 'set' : s.token ? 'kept' : 'none', startingRow: s.watermark } });
  revalidatePath('/settings');
  return { ok: true, message: saved.message };
}

/** "Start from now": the table's highest row id becomes the starting point. Admins only. */
export async function startBaserowFromNowAction(_formData: FormData): Promise<ActionResult> {
  const admin = await requireAdmin();
  const saved = await startBaserowFromNow();
  if (!saved.ok) return saved;
  await logAudit({ entityType: 'settings', entityId: 'baserow', action: 'start_from_now', actor: userActor(admin), details: { tableId: saved.settings.tableId, startingRow: saved.settings.watermark } });
  revalidatePath('/settings');
  return { ok: true, message: saved.message };
}
