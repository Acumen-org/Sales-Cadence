import { prisma } from '../db';
import { getSettings, saveSettingsSection, type BaserowSettings } from '../settings';
import { cleanBaserowUrl, type BaserowConnection } from './client';
import { checkTable, highestRowId, missingFieldsError, saveBaserowStatus, type TableCheck } from './import';
import { REASONS } from './reasons';
import { closeSettledRowTickets } from './tickets';

/*
 * Settings > Meetings and email > Meetings from Baserow: saving the connection, and the starting
 * point. The import ships switched off. Turning it on for the first time (or for another table)
 * reads the table's highest row id and keeps it: rows at or below it are never imported, so nothing
 * that was in the table before the switch comes in. "Start from now" moves that point to today.
 * Only an admin's save writes this section of the settings; the worker never does.
 */

export type SetupResult = { ok: true; message: string; settings: BaserowSettings } | { ok: false; error: string };

/** Rows still waiting at or below a new starting point are set aside, never imported; their tickets close. */
async function setAside(tableId: number, watermark: number) {
  await prisma.baserowMeetingRow.updateMany({ where: { tableId, status: 'WAITING', rowId: { lte: watermark } }, data: { status: 'SKIPPED', reason: REASONS.beforeStart, problem: false } });
  await closeSettledRowTickets(new Date());
}

/** The highest row id now. Where the table has the row id field, only rows above what Cadence has seen are read. */
async function topOfTable(c: BaserowConnection, check: Extract<TableCheck, { ok: true }>, known: number, fetchImpl: typeof fetch) {
  return highestRowId(c, check.rowIdFieldId, check.rowIdFieldId ? known : 0, fetchImpl);
}

const fieldWords = (check: Extract<TableCheck, { ok: true }>) => (check.fields.missing.length ? `Baserow answered; ${check.fields.found.length} of ${check.fields.found.length + check.fields.missing.length} fields found, missing: ${check.fields.missing.join(', ')}.` : `Baserow answered, and all ${check.fields.found.length} fields are there.`);

/**
 * "Save and check". The address, table and token are tried against Baserow. Switched on, they are kept
 * only if Baserow answers and the table has every mapped field; switched off, they are kept whatever
 * Baserow says, so it can always be turned off. An empty token keeps the saved one.
 */
export async function saveBaserowConnection(input: { enabled: boolean; baseUrl: string; tableId: number; token: string }, fetchImpl: typeof fetch = fetch): Promise<SetupResult> {
  const current = (await getSettings()).baserow;
  const baseUrl = cleanBaserowUrl(input.baseUrl);
  if (!baseUrl) return { ok: false, error: 'Enter the Baserow address, starting with https://.' };
  const token = input.token.trim() || current.token;
  const sameTable = cleanBaserowUrl(current.baseUrl) === baseUrl && current.tableId === input.tableId;
  // Another table has its own row ids: the old starting point means nothing there, and it was never on.
  let watermark = sameTable ? current.watermark : null;
  let turnedOnAt = sameTable ? current.turnedOnAt : null;
  const keep = async (enabled: boolean) => saveSettingsSection('baserow', { enabled, baseUrl, tableId: input.tableId, token, watermark, turnedOnAt });
  if (!token) {
    if (input.enabled) return { ok: false, error: 'Paste the Baserow database token before turning this on.' };
    return { ok: true, message: 'Saved, switched off. Paste a database token to check the table.', settings: await keep(false) };
  }
  const c: BaserowConnection = { baseUrl, tableId: input.tableId, token };
  const check = await checkTable(c, fetchImpl);
  if (!check.ok) {
    if (input.enabled) return { ok: false, error: `${check.error} Nothing was saved.` };
    const settings = await keep(false);
    await saveBaserowStatus({ error: check.error, errorSince: null, fields: null });
    return { ok: true, message: `Saved, switched off. ${check.error}`, settings };
  }
  await saveBaserowStatus({ fields: check.fields, ...(sameTable ? {} : { at: null, stats: null }), error: null, errorSince: null });
  if (!input.enabled) return { ok: true, message: `Saved, switched off. ${fieldWords(check)}`, settings: await keep(false) };
  if (check.fields.missing.length) return { ok: false, error: `${missingFieldsError(check.fields.missing)} Nothing was saved.` };
  let started = '';
  // Switched on for the first time: every row in the table at this moment is left out, also when
  // "Start from now" was pressed earlier, while it was still off. Switched off and on again later,
  // it carries on from where it was.
  if (watermark === null || !turnedOnAt) {
    const top = await topOfTable(c, check, watermark ?? 0, fetchImpl);
    if (!top.ok) return { ok: false, error: `${top.error} Nothing was saved.` };
    watermark = top.id;
    turnedOnAt = new Date().toISOString();
    await setAside(c.tableId, watermark);
    started = watermark ? ` Starting from now: rows up to ${watermark}, already in the table, are never imported.` : ' Starting from now: the table is empty, so every row from here on is read.';
  }
  return { ok: true, message: `Saved and switched on. ${fieldWords(check)}${started} Cadence reads the table every 5 minutes.`, settings: await keep(true) };
}

/** "Start from now": the table's highest row id becomes the starting point; rows up to it are never imported. */
export async function startBaserowFromNow(fetchImpl: typeof fetch = fetch): Promise<SetupResult> {
  const current = (await getSettings()).baserow;
  const baseUrl = cleanBaserowUrl(current.baseUrl);
  if (!baseUrl || !current.tableId || !current.token) return { ok: false, error: 'Save the Baserow address, table and token first.' };
  const c: BaserowConnection = { baseUrl, tableId: current.tableId, token: current.token };
  const check = await checkTable(c, fetchImpl);
  if (!check.ok) return { ok: false, error: check.error };
  const seen = await prisma.baserowMeetingRow.aggregate({ where: { tableId: c.tableId }, _max: { rowId: true } });
  const top = await topOfTable(c, check, Math.max(current.watermark ?? 0, seen._max.rowId ?? 0), fetchImpl);
  if (!top.ok) return { ok: false, error: top.error };
  // Read again: only the starting point changes, whatever else was saved meanwhile.
  const settings = await saveSettingsSection('baserow', { ...(await getSettings()).baserow, watermark: top.id });
  await setAside(c.tableId, top.id);
  await saveBaserowStatus({ fields: check.fields });
  return { ok: true, message: top.id ? `Starting from now. Rows up to ${top.id} are never imported; Cadence reads only the rows added after it.` : 'Starting from now. The table is empty, so every row from here on is read.', settings };
}
