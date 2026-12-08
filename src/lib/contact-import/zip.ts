import { inflateRawSync } from 'node:zlib';

/**
 * Just enough of ZIP to open Excel (.xlsx) and Word (.docx) files, which are ZIP archives of XML: the
 * central directory, stored and deflated entries. No Zip64 (an Office file that size is not a contact
 * list). A size ceiling keeps a crafted file from unpacking into gigabytes.
 */

const MAX_ENTRY_BYTES = 60 * 1024 * 1024;

export function zipEntries(buf: Buffer): Map<string, () => Buffer> {
  const out = new Map<string, () => Buffer>();
  // End of central directory: within the last 64 KB plus its own 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('broken zip directory');
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    out.set(name, () => {
      if (size > MAX_ENTRY_BYTES) throw new Error('a part of the file is too large');
      if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('broken zip entry');
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + compressed);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
      throw new Error(`unsupported zip compression ${method}`);
    });
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const xmlText = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()] ?? _));

const colIndex = (ref: string) => { let n = 0; for (const ch of ref.replace(/\d+/g, '').toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

/** Every sheet of an Excel workbook, by name, as rows of cell text. */
export function xlsxSheets(buf: Buffer): { name: string; rows: string[][] }[] {
  const zip = zipEntries(buf);
  const read = (name: string) => zip.get(name)?.().toString('utf8') ?? null;
  const shared: string[] = [];
  const sst = read('xl/sharedStrings.xml');
  if (sst) for (const si of sst.match(/<si>[\s\S]*?<\/si>/g) ?? []) shared.push(xmlText((si.match(/<t[^>]*>[\s\S]*?<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  const workbook = read('xl/workbook.xml') ?? '';
  const rels = read('xl/_rels/workbook.xml.rels') ?? '';
  const target = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = m[0].match(/Id="([^"]+)"/)?.[1];
    const t = m[0].match(/Target="([^"]+)"/)?.[1];
    if (id && t) target.set(id, t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`);
  }
  const sheets: { name: string; rows: string[][] }[] = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = xmlText(m[0].match(/name="([^"]*)"/)?.[1] ?? 'Sheet');
    const rid = m[0].match(/r:id="([^"]+)"/)?.[1];
    const xml = rid && target.get(rid) ? read(target.get(rid)!) : null;
    if (!xml) continue;
    const rows: string[][] = [];
    for (const r of xml.match(/<row\b[^>]*>[\s\S]*?<\/row>|<row\b[^>]*\/>/g) ?? []) {
      const cells: string[] = [];
      for (const c of r.match(/<c\b[^>]*\/>|<c\b[^>]*>[\s\S]*?<\/c>/g) ?? []) {
        const ref = c.match(/\br="([A-Z]+\d+)"/)?.[1];
        const type = c.match(/\bt="(\w+)"/)?.[1] ?? 'n';
        const v = c.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const inline = (c.match(/<is>[\s\S]*?<\/is>/)?.[0].match(/<t[^>]*>[\s\S]*?<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('');
        const text = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? xmlText(inline) : type === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : xmlText(v ?? '');
        const at = ref ? colIndex(ref) : cells.length;
        while (cells.length < at) cells.push('');
        cells[at] = text.trim();
      }
      if (cells.some((x) => x)) rows.push(cells);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

/** A Word document's text: paragraphs on their own lines, table cells split by " | ". */
export function docxText(buf: Buffer): string {
  const xml = zipEntries(buf).get('word/document.xml')?.().toString('utf8');
  if (!xml) throw new Error('no document in the file');
  return xmlText(xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, ' | ')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]*\|\s*\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
