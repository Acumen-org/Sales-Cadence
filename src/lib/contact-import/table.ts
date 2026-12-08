/**
 * Tables as people send them: CSV, TSV or semicolon files, with quoted cells that hold commas and line
 * breaks, a byte-order mark, blank lines, and title rows above the real header. Pure, so it is tested
 * on its own.
 */

/** The delimiter of a delimited text: the one that splits the first lines most evenly. */
export function sniffDelimiter(text: string): ',' | ';' | '\t' | '|' {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  let best: ',' | ';' | '\t' | '|' = ',';
  let bestScore = -1;
  for (const d of [',', ';', '\t', '|'] as const) {
    const counts = lines.map((l) => splitQuoted(l, d).length);
    const most = Math.max(0, ...counts);
    if (most < 2) continue;
    const steady = counts.filter((c) => c === most).length;
    const score = steady * 10 + most;
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function splitQuoted(line: string, d: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && ch === d) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Every row of a delimited text (RFC 4180, with a quoted cell's line breaks kept), cells trimmed, blank rows dropped. */
export function parseDelimited(raw: string, delimiter?: string): string[][] {
  const text = raw.replace(/^﻿/, '');
  const d = delimiter ?? sniffDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else quoted = false; }
      else cur += ch;
      continue;
    }
    if (ch === '"' && cur.trim() === '') { quoted = true; cur = ''; }
    else if (ch === d) { row.push(cur.trim()); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur.trim()); cur = '';
      if (row.some((c) => c)) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur.trim());
  if (row.some((c) => c)) rows.push(row);
  return rows;
}

/** Does this text look like a table (most lines split into the same number of cells, at least two)? */
export function looksTabular(text: string): boolean {
  const d = sniffDelimiter(text);
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 30);
  if (lines.length < 2) return false;
  const counts = lines.map((l) => splitQuoted(l, d).length);
  const most = Math.max(...counts);
  return most >= 2 && counts.filter((c) => c === most).length >= Math.ceil(lines.length * 0.6);
}

/** Rows to the same width, empty columns at the right dropped. */
export function squareUp(rows: string[][]): string[][] {
  const width = Math.max(0, ...rows.map((r) => r.length));
  let used = 0;
  for (let c = 0; c < width; c++) if (rows.some((r) => (r[c] ?? '').trim())) used = c + 1;
  return rows.map((r) => Array.from({ length: used }, (_, c) => (r[c] ?? '').trim()));
}

/** A table as plain lines for the model, one row a line, cells joined by " | ", with each row's number. */
export function tableLines(rows: string[][], firstRow: number): string {
  return rows.map((r, i) => `${firstRow + i}: ${r.map((c) => c.replace(/\s+/g, ' ')).join(' | ')}`).join('\n');
}
