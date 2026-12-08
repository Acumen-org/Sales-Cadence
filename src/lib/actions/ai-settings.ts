'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '../auth/current-user';
import { logAudit, userActor } from '../audit';
import { getSettings, saveSettingsSection } from '../settings';
import { aiConnection, cleanAiUrl, type AiConnection } from '../ai/connection';
import { checkAi, type AiCheck } from '../ai/check';
import { aiWorking } from '../ai/tickets';
import type { ActionResult } from './users';

/**
 * Settings > Cadence AI (admins, owner 8 Dec 2026): the model server, its key and the models. Save asks the
 * model one short question first and keeps the settings only when it answers; the key is never shown
 * again or audited. Changing the settings closes Biz Ops' open Cadence AI ticket: a new one opens if it
 * fails again.
 */

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

function checkWords(c: AiCheck): { ok: boolean; text: string } {
  const parts: string[] = [];
  if (c.text.ok) parts.push(`The model answered in ${seconds(c.text.ms)}.`);
  else parts.push(`The model did not answer properly: ${c.text.error}`);
  if (c.picture) parts.push(c.picture.ok ? `The picture model read a test picture in ${seconds(c.picture.ms)}.` : `The picture model did not read a test picture: ${c.picture.error} Photos and screenshots will not be read until it does.`);
  else parts.push('No picture model is set, so photos and screenshots are not read.');
  return { ok: c.text.ok, text: parts.join(' ') };
}

export async function saveAiSettingsAction(formData: FormData): Promise<ActionResult> {
  const admin = await requireAdmin();
  const current = (await getSettings()).ai;
  if (formData.get('remove')) {
    await saveSettingsSection('ai', { url: '', key: '', model: '', pictureModel: '' });
    await aiWorking('Cadence AI was disconnected in Settings.');
    await logAudit({ entityType: 'settings', entityId: 'ai', action: 'updated', actor: userActor(admin), details: { url: null, key: 'removed' } });
    revalidatePath('/settings');
    return { ok: true, message: 'Cadence AI is no longer connected. Importing contacts waits until a model is connected again.' };
  }
  const url = cleanAiUrl(String(formData.get('url') ?? ''));
  if (!url) return { ok: false, error: 'Enter the model server\'s address, like https://models.example.com/v1, or http://ollama:11434/v1 for a server on your own network.' };
  const model = String(formData.get('model') ?? '').trim();
  if (!model || model.length > 200) return { ok: false, error: 'Enter the model\'s name as the server lists it, like qwen2.5:32b-instruct or meta-llama/Llama-3.3-70B-Instruct.' };
  const pictureModel = String(formData.get('pictureModel') ?? '').trim().slice(0, 200);
  const typed = String(formData.get('key') ?? '').trim();
  if (typed && (typed.length > 500 || /\s/.test(typed))) return { ok: false, error: 'That does not look like an API key.' };
  const key = formData.get('clearKey') ? '' : typed || current.key;
  const conn: AiConnection = { url, model, pictureModel: pictureModel || null, key: key || null };
  const check = checkAi(conn);
  const words = checkWords(await check);
  if (!words.ok) return { ok: false, error: `Not saved. ${words.text}` };
  await saveSettingsSection('ai', { url, key, model, pictureModel });
  await aiWorking('Cadence AI\'s settings were changed in Settings and the model answered.');
  await logAudit({ entityType: 'settings', entityId: 'ai', action: 'updated', actor: userActor(admin), details: { url, model, pictureModel: pictureModel || null, key: typed ? 'set' : formData.get('clearKey') ? 'removed' : 'kept' } });
  revalidatePath('/settings');
  return { ok: true, message: `Saved. ${words.text}` };
}

/** Test what is in use now (the server's settings or this page's), without changing anything. */
export async function testAiAction(): Promise<ActionResult> {
  await requireAdmin();
  const conn = await aiConnection();
  if (!conn) return { ok: false, error: 'No model is connected yet.' };
  const words = checkWords(await checkAi(conn));
  return words.ok ? { ok: true, message: words.text } : { ok: false, error: words.text };
}
