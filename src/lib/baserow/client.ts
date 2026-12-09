import { z } from 'zod';

/*
 * Reading the Baserow meetings table (owner, 2 Dec 2026). Self-hosted Baserow's REST API with a
 * database token: the field listing, and rows by page. Cadence only reads. Every failure comes back
 * in words, never thrown: the worker records it as the connection's last error (Settings shows it).
 *
 * Row ids only grow. Baserow refuses `order_by=-id`, so newer rows are asked for by a filter on the
 * table's formula field "Baserow Id" (`row_id()`): `filter__field_<id>__higher_than=<n>`. Without
 * that field every page is read and the rows are filtered here.
 */

const TIMEOUT_MS = 10_000;
const PAGE_SIZE = 200;
/** 50,000 rows: far past what a meetings table holds; a table larger than that says so. */
const MAX_PAGES = 250;

export type BaserowConnection = { baseUrl: string; tableId: number; token: string };
export type BaserowField = { id: number; name: string; type: string };
export type BaserowRow = { id: number } & Record<string, unknown>;
export type Failed = { ok: false; error: string };

const FieldsSchema = z.array(z.object({ id: z.number().int(), name: z.string(), type: z.string().default('') }).passthrough()).max(2000);
const PageSchema = z.object({ next: z.string().nullish(), results: z.array(z.record(z.string(), z.unknown())).max(PAGE_SIZE) }).passthrough();

/** A Baserow address as Cadence keeps it: https (http only for this machine), nothing after the path, no trailing slash. */
export function cleanBaserowUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

async function get(c: BaserowConnection, path: string, fetchImpl: typeof fetch): Promise<{ ok: true; body: unknown } | Failed> {
  let res: Response;
  try {
    // The token goes to the address an admin saved and nowhere else: a redirect is an error.
    res = await fetchImpl(`${c.baseUrl}${path}`, { headers: { authorization: `Token ${c.token}`, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error', cache: 'no-store' });
  } catch (err) {
    const e = err as { name?: unknown; message?: unknown } | null;
    const timedOut = /timeout|abort/i.test(`${String(e?.name ?? '')} ${String(e?.message ?? '')}`);
    return { ok: false, error: timedOut ? `Baserow did not answer within ${TIMEOUT_MS / 1000} seconds at ${c.baseUrl}.` : `Baserow could not be reached at ${c.baseUrl}.` };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, error: `Baserow refused the token: it is wrong, was deleted, or may not read table ${c.tableId}.` };
  if (res.status === 404) return { ok: false, error: `Baserow has no table ${c.tableId} at ${c.baseUrl}.` };
  if (res.status === 429) return { ok: false, error: 'Baserow asked Cadence to slow down. It is asked again at the next pass.' };
  if (!res.ok) return { ok: false, error: `Baserow answered ${res.status}.` };
  try {
    return { ok: true, body: await res.json() };
  } catch {
    return { ok: false, error: 'Baserow sent an answer Cadence cannot read.' };
  }
}

/**
 * Whether Baserow says a row is gone (deleted, or in its trash): true only on its own "row does not
 * exist" answer, false when the row is there, null for anything else (no answer, refused, another
 * 404), which leaves the row as it is. Deleting a meeting rests on it (owner, 9 Dec 2026).
 */
export async function rowGone(c: BaserowConnection, rowId: number, fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
  let res: Response;
  try {
    res = await fetchImpl(`${c.baseUrl}/api/database/rows/table/${c.tableId}/${rowId}/?user_field_names=true`, { headers: { authorization: `Token ${c.token}`, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error', cache: 'no-store' });
  } catch {
    return null;
  }
  if (res.ok) return false;
  if (res.status !== 404) return null;
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  return body.error === 'ERROR_ROW_DOES_NOT_EXIST' ? true : null;
}

/** The table's fields: id, name and type. */
export async function listFields(c: BaserowConnection, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; fields: BaserowField[] } | Failed> {
  const answer = await get(c, `/api/database/fields/table/${c.tableId}/`, fetchImpl);
  if (!answer.ok) return answer;
  const parsed = FieldsSchema.safeParse(answer.body);
  if (!parsed.success) return { ok: false, error: 'Baserow sent a field list Cadence cannot read.' };
  return { ok: true, fields: parsed.data.map((f) => ({ id: f.id, name: f.name, type: f.type })) };
}

/**
 * The table's rows with an id above `above`, by field name. With the "Baserow Id" field's id Baserow
 * does the filtering; without it every page is read. Either way only rows above `above` come back.
 */
export async function listRows(c: BaserowConnection, opts: { above?: number; rowIdFieldId?: number | null } = {}, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; rows: BaserowRow[] } | Failed> {
  const above = opts.above ?? 0;
  const rows: BaserowRow[] = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) return { ok: false, error: `The Baserow table has more than ${MAX_PAGES * PAGE_SIZE} rows to read, which is more than Cadence reads in one pass.` };
    const params = new URLSearchParams({ user_field_names: 'true', size: String(PAGE_SIZE), page: String(page) });
    if (opts.rowIdFieldId && above > 0) params.set(`filter__field_${opts.rowIdFieldId}__higher_than`, String(above));
    const answer = await get(c, `/api/database/rows/table/${c.tableId}/?${params}`, fetchImpl);
    if (!answer.ok) return answer;
    const parsed = PageSchema.safeParse(answer.body);
    if (!parsed.success) return { ok: false, error: 'Baserow sent rows Cadence cannot read.' };
    for (const r of parsed.data.results) {
      const id = Number(r.id);
      if (Number.isInteger(id) && id > above) rows.push({ ...r, id });
    }
    if (!parsed.data.next || !parsed.data.results.length) break;
  }
  return { ok: true, rows: rows.sort((a, b) => a.id - b.id) };
}
