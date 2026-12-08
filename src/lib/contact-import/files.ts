import { docxText, xlsxSheets } from './zip';
import { looksTabular, parseDelimited, squareUp } from './table';
import { IMPORT_MAX_BYTES } from './types';

/**
 * What an uploaded file holds, before the model reads it (owner, 8 Dec 2026: "csv, text, whatever ...
 * it might even be an image"). Spreadsheets (CSV, TSV, Excel) become rows; Word, PDF, web pages, emails,
 * vCards and pasted text become text; photos and screenshots go to the picture model as they are.
 * Nothing here asks the model.
 */

export type Decoded =
  | { kind: 'table'; rows: string[][]; note: string | null }
  | { kind: 'text'; text: string; note: string | null }
  | { kind: 'picture'; mediaType: string; base64: string }
  | { kind: 'refused'; error: string };

/** Rows a table may have; more cannot be imported anyway (500 at a time) and only slow the read. */
export const MAX_TABLE_ROWS = 5_000;
/** Characters of text the model reads; about 80 pages. */
export const MAX_TEXT_CHARS = 250_000;

const PICTURES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const TEXTS = new Set(['txt', 'text', 'md', 'csv', 'tsv', 'tab', 'json', 'vcf', 'vcard', 'html', 'htm', 'eml', 'xml', 'log', 'rtf']);

const ext = (name: string) => name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';

/** Text in whatever encoding a spreadsheet program wrote it: UTF-8, UTF-16 with its mark, else Windows-1252. */
export function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch { return new TextDecoder('windows-1252').decode(buf); }
}

/** A web page or an email's HTML as readable lines. */
const htmlText = (html: string) => html
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n').trim();

/** RTF with its control words taken out: rough, but the names and addresses survive. */
const rtfText = (rtf: string) => rtf.replace(/\\par[d]?/g, '\n').replace(/\{\\\*[^{}]*\}/g, '').replace(/\\'[0-9a-f]{2}/gi, '').replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, '').trim();

function fromText(text: string, note: string | null): Decoded {
  const t = text.trim();
  if (!t) return { kind: 'refused', error: 'The file is empty.' };
  if (looksTabular(t)) {
    const rows = squareUp(parseDelimited(t));
    if (rows.length > MAX_TABLE_ROWS + 20) return { kind: 'refused', error: `The file has ${rows.length.toLocaleString('en-US')} rows. Cadence adds at most 500 people at a time: split the file and import each part.` };
    return { kind: 'table', rows, note };
  }
  if (t.length > MAX_TEXT_CHARS) return { kind: 'refused', error: 'The file is too long to read at once (more than about 80 pages of text). Split it and import each part.' };
  return { kind: 'text', text: t, note };
}

export async function decodeUpload(name: string, type: string, buf: Buffer): Promise<Decoded> {
  if (!buf.length) return { kind: 'refused', error: 'The file is empty.' };
  if (buf.length > IMPORT_MAX_BYTES) return { kind: 'refused', error: `The file is ${(buf.length / 1024 / 1024).toFixed(1)} MB. Files up to ${IMPORT_MAX_BYTES / 1024 / 1024} MB can be imported.` };
  const e = ext(name);
  const isZip = buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
  const isPdf = buf.subarray(0, 5).toString('latin1') === '%PDF-';

  if (PICTURES[e] || /^image\/(png|jpe?g|webp|gif)$/.test(type)) {
    return { kind: 'picture', mediaType: PICTURES[e] ?? type, base64: buf.toString('base64') };
  }
  if (e === 'heic' || e === 'heif' || /heic|heif/.test(type)) return { kind: 'refused', error: 'iPhone photos (HEIC) cannot be read. Share the photo as a JPG, or take a screenshot of it, and import that.' };
  if (isPdf || e === 'pdf') {
    try {
      const { extractText, getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(buf));
      const { text, totalPages } = await extractText(pdf, { mergePages: false });
      const pages = (text as string[]).map((p) => p.trim());
      if (pages.join('').replace(/\s/g, '').length < 20) return { kind: 'refused', error: 'This PDF has no text in it: it is a scan or a picture. Take a screenshot of each page and import those instead.' };
      return fromText(pages.map((p, i) => `--- Page ${i + 1} ---\n${p}`).join('\n\n'), `${totalPages} page${totalPages === 1 ? '' : 's'}`);
    } catch {
      return { kind: 'refused', error: 'The PDF could not be opened. If it has a password, save a copy without one.' };
    }
  }
  if (e === 'xls') return { kind: 'refused', error: 'Old Excel files (.xls) cannot be read. Open it in Excel and save it as .xlsx or CSV, then import that.' };
  if (e === 'doc') return { kind: 'refused', error: 'Old Word files (.doc) cannot be read. Save it as .docx or PDF, then import that.' };
  if (e === 'numbers' || e === 'pages' || e === 'msg') return { kind: 'refused', error: 'This kind of file cannot be read. Save or export it as CSV, Excel, PDF or text, then import that.' };
  if (isZip && (e === 'xlsx' || e === 'xlsm' || type.includes('spreadsheetml'))) {
    try {
      const sheets = xlsxSheets(buf).map((s) => ({ ...s, rows: squareUp(s.rows) })).filter((s) => s.rows.length);
      if (!sheets.length) return { kind: 'refused', error: 'The spreadsheet has no rows.' };
      // The sheet with the most filled cells is the list; the others are usually notes or pivot tables.
      const best = [...sheets].sort((a, b) => b.rows.flat().filter(Boolean).length - a.rows.flat().filter(Boolean).length)[0];
      if (best.rows.length > MAX_TABLE_ROWS + 20) return { kind: 'refused', error: `The sheet "${best.name}" has ${best.rows.length.toLocaleString('en-US')} rows. Cadence adds at most 500 people at a time: split it and import each part.` };
      return { kind: 'table', rows: best.rows, note: sheets.length > 1 ? `Read the sheet "${best.name}" (the fullest of ${sheets.length}).` : null };
    } catch {
      return { kind: 'refused', error: 'The Excel file could not be opened. If it has a password, save a copy without one, or save it as CSV.' };
    }
  }
  if (isZip && (e === 'docx' || type.includes('wordprocessingml'))) {
    try { return fromText(docxText(buf), null); } catch { return { kind: 'refused', error: 'The Word file could not be opened. Save it as PDF or text and import that.' }; }
  }
  if (isZip) return { kind: 'refused', error: 'This is a ZIP archive. Unzip it and import the file inside.' };
  // Anything else that is text: CSV, TSV, a .txt, a vCard, a web page, an email.
  const text = decodeText(buf);
  if (/[\u0000-\u0008\u000E-\u001F]/.test(text.slice(0, 2000)) && !TEXTS.has(e)) return { kind: 'refused', error: 'This kind of file cannot be read. Save or export it as CSV, Excel, PDF or text, then import that.' };
  if (e === 'html' || e === 'htm' || /^\s*<(!doctype|html)/i.test(text)) return fromText(htmlText(text), null);
  if (e === 'rtf' || text.startsWith('{\\rtf')) return fromText(rtfText(text), null);
  return fromText(text, null);
}

/** Text pasted into the window, read as a file would be. */
export const decodePasted = (text: string): Decoded => (text.length > MAX_TEXT_CHARS ? { kind: 'refused', error: 'That is too much text to read at once. Paste part of it, or save it as a file.' } : fromText(text, null));
