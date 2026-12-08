import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { parseDelimited, looksTabular, squareUp } from '@/lib/contact-import/table';
import { splitFullName, cleanNamePart } from '@/lib/contact-import/names';
import { docxText, xlsxSheets } from '@/lib/contact-import/zip';
import { decodePasted, decodeUpload } from '@/lib/contact-import/files';
import { splitCounts, splitOwners, targets } from '@/lib/contact-import/split';
import { chatJson, jsonFrom } from '@/lib/ai/chat';
import { cleanAiUrl } from '@/lib/ai/connection';
import { applyMap, checkAgainst, chunkText, mapProblem } from '@/lib/contact-import/read';
import { testPicture } from '@/lib/ai/check';

/**
 * Import contacts with Cadence AI (owner, 8 Dec 2026): the parts that need no database. Files as people
 * send them, names as files hold them, the owner split, and a model server that behaves like the
 * open-source ones do (no JSON mode, a <think> block, an answer cut short, a wrong shape).
 */

/** A ZIP archive of the given files (stored deflated), as Excel and Word write them. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const packed = deflateRawSync(data);
    const n = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    centrals.push(central, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const xlsx = (rows: string[][], sheetName = 'Attendees') => zip({
  'xl/workbook.xml': `<workbook xmlns:r="r"><sheets><sheet name="Notes" sheetId="1" r:id="rId1"/><sheet name="${sheetName}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml': `<sst>${rows.flat().map((c) => `<si><t>${c.replace(/&/g, '&amp;')}</t></si>`).join('')}</sst>`,
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Exported 8 Dec</t></is></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml': `<worksheet><sheetData>${(() => { let i = 0; return rows.map((r, ri) => `<row r="${ri + 1}">${r.map((_, ci) => `<c r="${String.fromCharCode(65 + ci)}${ri + 1}" t="s"><v>${i++}</v></c>`).join('')}</row>`).join(''); })()}</sheetData></worksheet>`,
});

describe('files as people send them', () => {
  it('reads CSV with quoted commas and line breaks, a byte-order mark, semicolons and blank lines', () => {
    expect(parseDelimited('﻿Name,Firm\n"Doe, Jane","Rivera, Wealth\nPartners"\n\nSam Lee,North\n')).toEqual([['Name', 'Firm'], ['Doe, Jane', 'Rivera, Wealth\nPartners'], ['Sam Lee', 'North']]);
    expect(parseDelimited('a;b;c\n1;2;3')).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
    expect(looksTabular('Jane Doe\nPartner at Rivera\njane@rivera.com')).toBe(false);
    expect(squareUp([['a', '', ''], ['b', 'c', '']])).toEqual([['a', ''], ['b', 'c']]);
  });

  it('opens Excel: the fullest sheet, shared strings, and says which sheet it read', async () => {
    const book = xlsx([['First Name', 'Last Name', 'Email', 'Firm'], ['Jane', 'Doe', 'jane@rivera.com', 'Rivera & Co']]);
    expect(xlsxSheets(book).map((s) => s.name)).toEqual(['Notes', 'Attendees']);
    const d = await decodeUpload('list.xlsx', '', book);
    expect(d.kind).toBe('table');
    if (d.kind === 'table') {
      expect(d.rows[1]).toEqual(['Jane', 'Doe', 'jane@rivera.com', 'Rivera & Co']);
      expect(d.note).toContain('Attendees');
    }
  });

  it('opens Word as text, table cells split', () => {
    const doc = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Jane Doe</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Partner</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>jane@rivera.com</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>' });
    const text = docxText(doc);
    expect(text).toContain('Jane Doe');
    expect(text).toContain('jane@rivera.com');
  });

  it('reads the text of a PDF, page by page, and refuses a scan with what to do instead', async () => {
    const pdf = (text: string) => {
      const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : '';
      const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
      let body = '%PDF-1.4\n';
      const offsets: number[] = [];
      objects.forEach((o, i) => { offsets.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
      const xref = body.length;
      body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
      return Buffer.from(body, 'latin1');
    };
    const d = await decodeUpload('directory.pdf', 'application/pdf', pdf('Jane Doe, Partner, Rivera Wealth, jane@rivera.com'));
    expect(d.kind).toBe('text');
    if (d.kind === 'text') { expect(d.text).toContain('--- Page 1 ---'); expect(d.text).toContain('jane@rivera.com'); }
    const scan = await decodeUpload('scan.pdf', 'application/pdf', pdf(''));
    expect(scan.kind === 'refused' && scan.error).toMatch(/scan or a picture/);
  });

  it('turns pictures into pictures, refuses what it cannot read with what to do instead, and reads pasted text', async () => {
    expect((await decodeUpload('card.JPG', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x00]))).kind).toBe('picture');
    const xls = await decodeUpload('old.xls', '', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]));
    expect(xls.kind === 'refused' && xls.error).toMatch(/save it as \.xlsx or CSV/);
    const heic = await decodeUpload('IMG_1.HEIC', 'image/heic', Buffer.from([1, 2, 3, 4]));
    expect(heic.kind === 'refused' && heic.error).toMatch(/JPG/);
    expect((await decodeUpload('empty.csv', '', Buffer.alloc(0))).kind).toBe('refused');
    expect(decodePasted('Jane Doe, Partner, Rivera, jane@rivera.com').kind).toBe('text');
    expect(decodePasted('name,email\nJane Doe,jane@rivera.com\nSam Lee,sam@north.com').kind).toBe('table');
  });
});

describe('names as files hold them', () => {
  it('splits "Doe, Jane", drops titles and credentials, and fixes all-capitals', () => {
    expect(splitFullName('Doe, Jane')).toEqual({ firstName: 'Jane', lastName: 'Doe' });
    expect(splitFullName('Dr. Jane A. Doe, CFP®, CFA')).toEqual({ firstName: 'Jane', lastName: 'Doe' });
    expect(splitFullName('JANE DOE')).toEqual({ firstName: 'Jane', lastName: 'Doe' });
    expect(splitFullName('Ludwig van Beethoven')).toEqual({ firstName: 'Ludwig', lastName: 'van Beethoven' });
    expect(splitFullName('Kirk Dahring Jr.')).toEqual({ firstName: 'Kirk', lastName: 'Dahring' });
    expect(cleanNamePart('Smith, CFP')).toBe('Smith');
  });
});

describe('sharing contacts out among FOs', () => {
  const fos = [{ id: 'a', name: 'Alisa', load: 40 }, { id: 'k', name: 'Karson', load: 10 }, { id: 'n', name: 'Nicole', load: 0 }];
  const rows = (n: number, firms: (i: number) => string = () => '') => Array.from({ length: n }, (_, i) => ({ key: `r${i}`, firm: firms(i) }));

  it('evenly: the same number each, the extra one to the lightest', () => {
    const t = targets(10, fos, 'even');
    expect([t.get('a'), t.get('k'), t.get('n')]).toEqual([3, 3, 4]);
  });

  it('fewest contacts first: everyone ends up close', () => {
    const t = targets(30, fos, 'lightest');
    // Nicole (0) and Karson (10) both end at 20; Alisa (40) is already above that.
    expect([t.get('a'), t.get('k'), t.get('n')]).toEqual([0, 10, 20]);
  });

  it('numbers set by hand, and a firm kept with one FO when it fits', () => {
    const owners = splitOwners(rows(9, (i) => (i < 4 ? 'rivera' : '')), fos, 'numbers', { numbers: { a: 5, k: 4, n: 0 }, keepFirms: true });
    const rivera = new Set([...owners].filter(([k]) => Number(k.slice(1)) < 4).map(([, v]) => v));
    expect(rivera.size).toBe(1);
    expect(splitCounts(owners, fos).map((c) => c.count)).toEqual([5, 4, 0]);
  });

  it('splits a firm too big for anyone\'s share rather than refusing it', () => {
    const owners = splitOwners(rows(6, () => 'big'), fos.slice(0, 2), 'even', { keepFirms: true });
    expect(splitCounts(owners, fos.slice(0, 2)).map((c) => c.count)).toEqual([3, 3]);
  });
});

describe('a model server as open-source ones behave', () => {
  const conn = { url: 'http://ollama:11434/v1', key: null, model: 'qwen2.5:32b', pictureModel: null };
  const answer = (content: string, finish = 'stop') => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }), { status: 200 });
  const Schema = z.object({ ok: z.literal(true) });

  it('finds the JSON after a <think> block, in a code fence, or in words', () => {
    expect(jsonFrom('<think>hmm {"no":1}</think>\n{"ok":true}')).toEqual({ ok: true });
    expect(jsonFrom('Here you go:\n```json\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(jsonFrom('Sure! {"ok":true} Hope that helps.')).toEqual({ ok: true });
    expect(jsonFrom('nothing')).toBeUndefined();
  });

  it('drops JSON mode when the server refuses it, and asks again once when the shape is wrong', async () => {
    const seen: Record<string, unknown>[] = [];
    let call = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)); seen.push(body); call++;
      if (call === 1) return new Response('{"error":"response_format is not supported"}', { status: 400 });
      if (call === 2) return answer('{"ok":"yes"}');
      return answer('{"ok":true}');
    }) as typeof fetch;
    const r = await chatJson({ conn: { ...conn, url: 'http://vllm:8000/v1' }, system: 's', user: 'u', schema: Schema, maxTokens: 50, fetchImpl });
    expect(r.ok).toBe(true);
    expect(seen[0].response_format).toBeDefined();
    expect(seen[1].response_format).toBeUndefined();
    expect((seen[2].messages as unknown[]).length).toBe(4);
  });

  it('never uses an answer cut short, and names a refused key and a missing model', async () => {
    const cut = await chatJson({ conn, system: 's', user: 'u', schema: Schema, maxTokens: 5, fetchImpl: (async () => answer('{"ok":tr', 'length')) as unknown as typeof fetch });
    expect(cut).toMatchObject({ ok: false, kind: 'truncated' });
    const key = await chatJson({ conn, system: 's', user: 'u', schema: Schema, maxTokens: 5, fetchImpl: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch });
    expect(key).toMatchObject({ ok: false, kind: 'refused_key' });
    const missing = await chatJson({ conn, system: 's', user: 'u', schema: Schema, maxTokens: 5, fetchImpl: (async () => new Response('model not found', { status: 404 })) as unknown as typeof fetch });
    expect(missing).toMatchObject({ ok: false, kind: 'not_found' });
    const down = await chatJson({ conn, system: 's', user: 'u', schema: Schema, maxTokens: 5, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch });
    expect(down).toMatchObject({ ok: false, kind: 'unreachable' });
  });

  it('takes a server on the team\'s own network over http, and nothing else over http', () => {
    expect(cleanAiUrl('http://ollama:11434/v1/')).toBe('http://ollama:11434/v1');
    expect(cleanAiUrl('http://10.0.0.5:8000/v1')).toBe('http://10.0.0.5:8000/v1');
    expect(cleanAiUrl('http://localhost:1234/v1')).toBe('http://localhost:1234/v1');
    expect(cleanAiUrl('https://api.together.xyz/v1')).toBe('https://api.together.xyz/v1');
    expect(cleanAiUrl('http://api.example.com/v1')).toBeNull();
    expect(cleanAiUrl('https://user:pw@api.example.com/v1')).toBeNull();
  });

  it('makes a real PNG for the picture test', () => {
    const png = Buffer.from(testPicture(), 'base64');
    expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
  });
});

describe('the reader checks the model against the file', () => {
  it('takes out an email, phone, LinkedIn or name the file does not hold', () => {
    const source = 'Jane Doe, Partner, Rivera Wealth, jane@rivera.com, (312) 555-0100';
    const { person, warnings } = checkAgainst({ firstName: 'Jane', lastName: 'Doe', email: 'jane.doe@rivera.com', phone: '+1 312 555 0100', linkedinUrl: 'https://linkedin.com/in/janedoe', companyName: 'Rivera Wealth' }, source);
    expect(person.email).toBe('');
    expect(person.phone).toBe('+1 312 555 0100');
    expect(person.linkedinUrl).toBe('');
    expect(warnings).toHaveLength(2);
    expect(checkAgainst({ firstName: 'John', lastName: 'Doe' }, source).person.firstName).toBe('');
  });

  it('cuts long text at line ends into parts of the size asked', () => {
    const text = Array.from({ length: 400 }, (_, i) => `Person ${i}, person${i}@firm.com`).join('\n');
    const parts = chunkText(text, 2000);
    expect(parts.length).toBeGreaterThan(4);
    expect(parts.every((p) => p.length <= 2000)).toBe(true);
    expect(parts.join('\n').split('\n')).toHaveLength(400);
  });

  it('applies a column map to every row: a full-name column, a "City, ST" column, notes with their column names', () => {
    const rows = [['Conference list'], ['Name', 'Email', 'Location', 'AUM'], ['Doe, Jane', 'jane@rivera.com', 'Chicago, IL', '$1.2B'], ['', '', '', ''], ['Sam Lee', 'sam@north.com', 'Austin, TX', '']];
    const map = { headerRow: 1, columns: { fullName: 0, email: 1, location: 2 }, notes: [3] };
    expect(mapProblem(map, 4, 5)).toBeNull();
    const { rows: people, skipped } = applyMap(rows, map);
    expect(skipped).toBe(1);
    expect(people.map((p) => [p.firstName, p.lastName, p.city, p.state, p.notes, p.from])).toEqual([['Jane', 'Doe', 'Chicago', 'IL', 'AUM: $1.2B', 'Row 3'], ['Sam', 'Lee', 'Austin', 'TX', '', 'Row 5']]);
    expect(mapProblem({ headerRow: 0, columns: { jobTitle: 1 } }, 4, 5)).toMatch(/no name or email/);
    expect(mapProblem({ headerRow: 0, columns: { firstName: 9 } }, 4, 5)).toMatch(/column/);
  });
});
