import { chatJson, type ChatFailure } from '../ai/chat';
import type { AiConnection } from '../ai/connection';
import { splitFullName } from './names';
import { EXTRACT_SYSTEM, ExtractSchema, extractQuestion, MAP_SYSTEM, MapSchema, mapQuestion, pictureQuestion, type ExtractedPerson, type TableMap } from './prompts';
import { tableLines } from './table';
import { cleanRow } from './judge';
import type { ImportProgress, ImportRow } from './types';

/**
 * Cadence AI reads a file into people (owner, 8 Dec 2026). Two ways, by what the file is:
 *
 *  - A table: the model sees the first rows and says which row is the header and which column holds
 *    each field; Cadence then applies that to every row itself. One short question for 50 rows or
 *    5,000, and the model can neither drop a row nor invent one. A table the model cannot map (no name
 *    column) is read as text instead.
 *  - Anything else (text, a PDF, a Word file, pasted notes, a picture): the model lists the people in
 *    it, part by part. An answer cut short is asked again in two halves, never used.
 *
 * Then every email, phone, LinkedIn address and name it gives is looked for in the part it read: one
 * the file does not hold is the model's own and is taken out, and said. A picture cannot be checked
 * this way, so each of its people says to check the details.
 */

export type ReadDeps = { conn: AiConnection; fetchImpl?: typeof fetch; onProgress?: (p: ImportProgress) => Promise<void> | void };
export type ReadOutcome = { ok: true; rows: ImportRow[]; notes: string[] } | (ChatFailure & { stage: string });

/** Text the model reads at once: small enough for a modest open-source model's context. */
export const CHUNK_CHARS = 6_000;
const MIN_CHUNK_CHARS = 600;
/** People read before the reader stops: one import adds a few hundred at most anyway. */
export const MAX_PEOPLE = 2_000;
const SAMPLE_ROWS = 15;

const digits = (s: string) => s.replace(/\D/g, '');
const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** What the model gave that the text it read does not hold, taken out and said (never for a picture). */
export function checkAgainst(p: ExtractedPerson, source: string): { person: ExtractedPerson; warnings: string[] } {
  const text = fold(source);
  const nums = digits(source);
  const warnings: string[] = [];
  const out: ExtractedPerson = { ...p };
  const email = (p.email ?? '').trim();
  if (email && !text.includes(fold(email))) { warnings.push(`The email ${email} is not in the file, so it was left out.`); out.email = ''; }
  for (const k of ['phone', 'companyPhone'] as const) {
    const d = digits(String(p[k] ?? ''));
    // The last seven digits must be there: "+1 (312) 555-0100" and "312.555.0100" are the same number.
    if (d && (d.length < 7 || !nums.includes(d.slice(-7)))) { warnings.push(`The ${k === 'phone' ? 'phone' : "firm's phone"} ${p[k]} is not in the file, so it was left out.`); out[k] = ''; }
  }
  const li = (p.linkedinUrl ?? '').trim();
  const slug = li.match(/linkedin\.com\/in\/([^/?#\s]+)/i)?.[1];
  if (li && (!slug || !text.includes(fold(decodeURIComponent(slug))))) { warnings.push('The LinkedIn address is not in the file, so it was left out.'); out.linkedinUrl = ''; }
  for (const k of ['firstName', 'lastName'] as const) {
    const name = fold(String(p[k] ?? '').trim());
    if (name && !name.split(/[\s'-]+/).filter((w) => w.length > 1).every((w) => text.includes(w))) { warnings.push(`The ${k === 'firstName' ? 'first' : 'last'} name "${p[k]}" is not in the file, so it was left out.`); out[k] = ''; }
  }
  return { person: out, warnings };
}

/** Text in parts of about `size` characters, cut at page breaks or line ends. */
export function chunkText(text: string, size = CHUNK_CHARS): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const cut = Math.max(window.lastIndexOf('\n--- Page'), window.lastIndexOf('\n\n'), window.lastIndexOf('\n'));
    const at = cut > size * 0.4 ? cut : size;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

let rowCounter = 0;
const nextKey = () => `r${++rowCounter}`;

async function extractPart(part: string, where: string, deps: ReadDeps): Promise<{ ok: true; people: { person: ExtractedPerson; warnings: string[] }[] } | ChatFailure> {
  const r = await chatJson({ conn: deps.conn, system: EXTRACT_SYSTEM, user: extractQuestion(part, where), schema: ExtractSchema, maxTokens: 4096, fetchImpl: deps.fetchImpl });
  if (r.ok) return { ok: true, people: r.value.people.map((p) => checkAgainst(p, part)) };
  if (r.kind !== 'truncated' || part.length < MIN_CHUNK_CHARS * 2) return r;
  // Cut short: the same part in two halves.
  const [a, b] = chunkText(part, Math.ceil(part.length / 2));
  const first = await extractPart(a, where, deps);
  if (!first.ok) return first;
  const second = b ? await extractPart(b, where, deps) : { ok: true as const, people: [] };
  if (!second.ok) return second;
  return { ok: true, people: [...first.people, ...second.people] };
}

const toRow = (p: ExtractedPerson, from: string, warnings: string[]): ImportRow => cleanRow({ key: nextKey(), from, ...(p as Partial<ImportRow>), warnings });

export async function readText(text: string, deps: ReadDeps): Promise<ReadOutcome> {
  const parts = chunkText(text);
  const rows: ImportRow[] = [];
  const notes: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    await deps.onProgress?.({ step: parts.length > 1 ? `Reading part ${i + 1} of ${parts.length}` : 'Reading the file', done: i, total: parts.length });
    const page = parts[i].match(/--- Page (\d+) ---/)?.[1];
    const where = parts.length > 1 ? `part ${i + 1} of ${parts.length}` : 'all';
    const r = await extractPart(parts[i], where, deps);
    if (!r.ok) return { ...r, stage: `part ${i + 1} of ${parts.length}` };
    for (const p of r.people) rows.push(toRow(p.person, page ? `Page ${page}` : parts.length > 1 ? `Part ${i + 1}` : 'The text', p.warnings));
    if (rows.length > MAX_PEOPLE) { notes.push(`The file holds more than ${MAX_PEOPLE.toLocaleString('en-US')} people; the rest were not read. Split it to import them all.`); break; }
  }
  return { ok: true, rows, notes };
}

export async function readPicture(mediaType: string, base64: string, deps: ReadDeps): Promise<ReadOutcome> {
  if (!deps.conn.pictureModel) return { ok: false, kind: 'no_pictures', stage: 'the picture', error: 'Cadence AI is not set up to read pictures. An admin can add a picture model in Settings > Cadence AI; meanwhile, type the details or import a file.' };
  await deps.onProgress?.({ step: 'Reading the picture', done: 0, total: 1 });
  const r = await chatJson({ conn: deps.conn, model: deps.conn.pictureModel, system: EXTRACT_SYSTEM, user: [{ type: 'text', text: pictureQuestion }, { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } }], schema: ExtractSchema, maxTokens: 4096, fetchImpl: deps.fetchImpl });
  if (!r.ok) return { ...r, stage: 'the picture' };
  return { ok: true, rows: r.value.people.map((p) => toRow(p, 'Picture', ['Read from a picture: check the details.'])), notes: [] };
}

/** A table's rows into people, by the model's map of its columns. */
export function applyMap(rows: string[][], map: TableMap): { rows: ImportRow[]; skipped: number } {
  const c = (k: keyof TableMap['columns']) => (map.columns[k] ?? -1);
  const header = map.headerRow >= 0 ? rows[map.headerRow] ?? [] : [];
  const cell = (r: string[], k: keyof TableMap['columns']) => (c(k) >= 0 ? (r[c(k)] ?? '').trim() : '');
  const out: ImportRow[] = [];
  let skipped = 0;
  const start = map.headerRow >= 0 ? map.headerRow + 1 : 0;
  for (let i = start; i < rows.length; i++) {
    const r = rows[i];
    let firstName = cell(r, 'firstName');
    let lastName = cell(r, 'lastName');
    if ((!firstName || !lastName) && cell(r, 'fullName')) {
      const split = splitFullName(cell(r, 'fullName'));
      firstName ||= split.firstName; lastName ||= split.lastName;
    }
    let city = cell(r, 'city'), state = cell(r, 'state');
    const loc = cell(r, 'location');
    if (loc && !city && !state) { const [a, b] = loc.split(',').map((x) => x.trim()); city = a ?? ''; state = b ?? ''; }
    const notes = (map.notes ?? []).filter((n) => n >= 0 && (r[n] ?? '').trim()).map((n) => `${header[n] ? `${header[n]}: ` : ''}${r[n].trim()}`).join('; ');
    const person = { firstName, lastName, jobTitle: cell(r, 'jobTitle'), email: cell(r, 'email'), phone: cell(r, 'phone'), phoneType: map.phoneType ?? 'unknown', companyPhone: cell(r, 'companyPhone'), linkedinUrl: cell(r, 'linkedinUrl'), companyName: cell(r, 'companyName'), companyWebsite: cell(r, 'companyWebsite'), city, state, country: cell(r, 'country'), individualCrd: cell(r, 'individualCrd'), companyCrd: cell(r, 'companyCrd'), notes };
    if (!firstName && !lastName && !person.email) { skipped++; continue; }
    out.push(cleanRow({ key: nextKey(), from: `Row ${i + 1}`, ...person, warnings: [] }));
  }
  return { rows: out, skipped };
}

/** Does the map make sense for this table: a name or an email column, every column inside the table, none used twice. */
export function mapProblem(map: TableMap, width: number, sampleRows: number): string | null {
  const used = Object.entries(map.columns).filter(([, v]) => (v ?? -1) >= 0) as [string, number][];
  if (map.headerRow >= sampleRows) return 'its header row is past the rows it was shown';
  if (used.some(([, v]) => v >= width)) return 'it named a column the table does not have';
  const names = ['firstName', 'lastName', 'fullName', 'email'];
  if (!used.some(([k]) => names.includes(k))) return 'it found no name or email column';
  const cols = used.map(([, v]) => v);
  if (new Set(cols).size !== cols.length) return 'it used one column for two fields';
  return null;
}

export async function readTable(rows: string[][], deps: ReadDeps): Promise<ReadOutcome> {
  await deps.onProgress?.({ step: 'Reading the table\'s columns', done: 0, total: 1 });
  const sample = rows.slice(0, SAMPLE_ROWS);
  const width = Math.max(0, ...rows.map((r) => r.length));
  const r = await chatJson({ conn: deps.conn, system: MAP_SYSTEM, user: mapQuestion(tableLines(sample, 0), rows.length), schema: MapSchema, maxTokens: 1500, fetchImpl: deps.fetchImpl });
  if (!r.ok) return { ...r, stage: 'the table\'s columns' };
  const problem = mapProblem(r.value, width, sample.length);
  if (problem) {
    // A table the model could not map (a form, a merged layout): read it as text, row by row.
    const text = rows.map((row, i) => `Row ${i + 1}: ${row.filter(Boolean).join(' | ')}`).join('\n');
    const read = await readText(text, deps);
    if (read.ok) read.notes.unshift('The table\'s columns were unclear, so Cadence AI read it row by row.');
    return read;
  }
  const { rows: people, skipped } = applyMap(rows, r.value);
  const notes: string[] = [];
  if (r.value.headerRow > 0) notes.push(`The column names are on row ${r.value.headerRow + 1}; the rows above were left out.`);
  if (skipped) notes.push(`${skipped} row${skipped === 1 ? ' has' : 's have'} no name or email and ${skipped === 1 ? 'was' : 'were'} left out.`);
  return { ok: true, rows: people, notes };
}
