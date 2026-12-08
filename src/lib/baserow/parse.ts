import { isLocalDate, toLocalDate, type LocalDate } from '../dates';
import { PRODUCTS, workspaceTimezone, type Product } from '../workspace';

/*
 * Reading one row of the Baserow meetings table (owner, 2 Dec 2026). Every field there is text an n8n
 * workflow or a person typed, so nothing is trusted to have a shape: a name may carry a comma, a list
 * may be cut off mid-bracket, and an empty cell is null or "". Nothing here asks the database.
 */

/** Cadence's form field, and the Baserow field it is filled from (the owner's mapping). */
export const FIELDS = {
  recording: 'Recording Link',
  title: 'Meeting Subject',
  date: 'Meeting Date',
  bookedBy: 'Booked By',
  team: 'Our Team in a Call',
  prospects: 'External Attendee',
  products: 'Product',
  outcome: 'Meeting Outcome',
} as const;
export type FieldKey = keyof typeof FIELDS;
export const MAPPED_FIELDS: readonly string[] = Object.values(FIELDS);
/** The table's formula field `row_id()`: the one Baserow lets Cadence filter on to read only newer rows. */
export const ROW_ID_FIELD = 'Baserow Id';

/** A cell as text. Baserow's richer field types come as objects or lists; their `value` or `name` is the text. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(cellText).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['value', 'name', 'url', 'email']) if (o[k] !== undefined && o[k] !== null && typeof o[k] !== 'object') return cellText(o[k]);
    if (o.value && typeof o.value === 'object') return cellText(o.value);
  }
  return '';
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthNumber = (word: string) => MONTHS.findIndex((m) => m.startsWith(word.toLowerCase().slice(0, 3))) + 1;
const ymd = (y: number, m: number, d: number): LocalDate | null => {
  const day = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return m >= 1 && isLocalDate(day) ? day : null;
};

/**
 * The calendar day as written: "Monday, November 30, 2026 at 2:05 PM CT" is 30 November, whatever
 * the clock or the zone after it says. Also read: "30 November 2026", "2026-11-30", "11/30/2026".
 * A full timestamp with its own offset ("2026-12-01T01:00:00Z") is the day it was in the workspace.
 */
export function parseMeetingDate(raw: string): LocalDate | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const instant = new Date(text);
    return Number.isNaN(instant.getTime()) ? null : toLocalDate(instant, workspaceTimezone());
  }
  let m = new RegExp(`\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'i').exec(text);
  if (m) return ymd(Number(m[3]), monthNumber(m[1]), Number(m[2]));
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH}\\.?,?\\s+(\\d{4})\\b`, 'i').exec(text);
  if (m) return ymd(Number(m[3]), monthNumber(m[2]), Number(m[1]));
  m = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(text);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  // As the team writes it: month first.
  m = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(text);
  if (m) return ymd(Number(m[3]), Number(m[1]), Number(m[2]));
  return null;
}

export type ListedPerson = { name: string; email: string | null };

const EMAIL = /[A-Z0-9._%+'-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi;
/** Brackets, separators and a joining "and" at either end of a piece of text. */
const edges = (s: string) => s.replace(/^(?:[\s,;:|()<>[\]"]|and\s|&)+/i, '').replace(/(?:[\s,;:|()<>[\]"]|\sand|&)+$/i, '').replace(/\s+/g, ' ').trim();
const oneWord = (s: string) => s.length > 0 && !/\s/.test(s);

/**
 * The people in "External Attendee": each email with the text before it as that person's name, so
 * "Freeman, Kurtis (Kurtis.Freeman@Schwab.com)" is Kurtis Freeman and not two people. Text with no
 * email after it ("Dummy") is someone listed without one.
 */
export function parseAttendees(raw: string): ListedPerson[] {
  const text = raw ?? '';
  const out: ListedPerson[] = [];
  let at = 0;
  for (const m of text.matchAll(EMAIL)) {
    const before = text.slice(at, m.index);
    at = (m.index ?? 0) + m[0].length;
    // "A; B (b@x.com)": A stands alone, B owns the address.
    const groups = before.split(/[;\n]|\s(?:and|&)\s/i).map(edges).filter(Boolean);
    const last = groups.pop() ?? '';
    for (const g of groups) out.push({ name: g, email: null });
    const pieces = last.split(',').map(edges).filter(Boolean);
    let name = pieces.pop() ?? '';
    // "Last, First": a single word before the comma is a surname.
    if (pieces.length && oneWord(pieces[pieces.length - 1])) name = `${name} ${pieces.pop()}`;
    for (const p of pieces) out.push({ name: p, email: null });
    out.push({ name, email: m[0].toLowerCase() });
  }
  for (const g of text.slice(at).split(/[;\n]/).map(edges).filter(Boolean)) out.push({ name: g, email: null });
  const seen = new Set<string>();
  return out.filter((p) => {
    const key = p.email ?? `name:${p.name.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The names in "Our Team in a Call": "Brajesh Mishra, Gurinder Khera, CS (Chandra" is three people,
 * the last one "CS" (a bracket, closed or cut off, is dropped). An address in a bracket is kept.
 */
export function parseTeam(raw: string): ListedPerson[] {
  const text = raw ?? '';
  const out: ListedPerson[] = [];
  const names = (chunk: string) => chunk.replace(/\([^()]*\)/g, ' ').split(/[,;\n]|\s(?:and|&)\s/i).map((n) => edges(n.replace(/\(.*$/, ''))).filter(Boolean);
  let at = 0;
  for (const m of text.matchAll(EMAIL)) {
    const before = names(text.slice(at, m.index).replace(/[(<[]\s*$/, ''));
    at = (m.index ?? 0) + m[0].length;
    const name = before.pop() ?? '';
    for (const n of before) out.push({ name: n, email: null });
    out.push({ name, email: m[0].toLowerCase() });
  }
  for (const n of names(text.slice(at).replace(/^\s*[)>\]]/, ''))) out.push({ name: n, email: null });
  const seen = new Set<string>();
  return out.filter((p) => {
    const key = p.email ?? `name:${p.name.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** "PHH", "Acubooth", "phh, glynac": the products Cadence knows, in its own order, and what it does not. */
export function parseProducts(raw: string): { known: Product[]; unknown: string[] } {
  const pieces = (raw ?? '').split(/[,;/\n]|\s(?:and|&)\s/i).map((p) => p.trim()).filter(Boolean);
  const key = (p: string) => p.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const hit = new Set(pieces.map(key));
  return { known: PRODUCTS.filter((p) => hit.has(p)), unknown: pieces.filter((p) => !(PRODUCTS as readonly string[]).includes(key(p))) };
}

export type Outcome = 'recording_available' | 'no_recording' | 'did_not_happen' | '';
const OUTCOMES: readonly string[] = ['recording_available', 'no_recording', 'did_not_happen'];

/** "Meeting Outcome" as the workflow writes it; anything else is returned as `unknown`. */
export function parseOutcome(raw: string): { outcome: Outcome } | { unknown: string } {
  const key = (raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return { outcome: '' };
  return OUTCOMES.includes(key) ? { outcome: key as Outcome } : { unknown: raw.trim() };
}

export type ParsedRow = {
  id: number;
  title: string;
  dateText: string;
  day: LocalDate | null;
  bookedBy: string;
  team: ListedPerson[];
  attendees: ListedPerson[];
  productsText: string;
  products: { known: Product[]; unknown: string[] };
  outcome: { outcome: Outcome } | { unknown: string };
  recordingLink: string;
  /** Each mapped field as text, as the row holds it: what the ticket shows Biz Ops. */
  cells: Record<FieldKey, string>;
};

/**
 * One row, by the field names the table really has: `names` maps each mapped field to the key the
 * row carries it under (the field listing's own spelling).
 */
export function parseRow(row: { id: number } & Record<string, unknown>, names: Partial<Record<FieldKey, string>> = {}): ParsedRow {
  const cell = (k: FieldKey) => cellText(row[names[k] ?? FIELDS[k]]);
  const dateText = cell('date');
  const productsText = cell('products');
  const cells = Object.fromEntries((Object.keys(FIELDS) as FieldKey[]).map((k) => [k, cell(k)])) as Record<FieldKey, string>;
  return {
    id: row.id,
    title: cell('title').replace(/\s+/g, ' '),
    dateText,
    day: parseMeetingDate(dateText),
    bookedBy: cell('bookedBy'),
    team: parseTeam(cell('team')),
    attendees: parseAttendees(cell('prospects')),
    productsText,
    products: parseProducts(productsText),
    outcome: parseOutcome(cell('outcome')),
    recordingLink: cell('recording'),
    cells,
  };
}
