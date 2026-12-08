import { NextResponse } from 'next/server';
import { env } from '@/lib/env';

export const dynamic = 'force-dynamic';

/**
 * A stand-in for an OpenAI-compatible model server, for the browser tests (CADENCE_AI_URL points here).
 * It exists only in mock mode (CADENCE_ALLOW_MOCK=1) and answers 404 otherwise. It "reads" the way a
 * careful model would for the tests' files: a table's columns by their names, and in text, one person
 * per line that holds an email ("Name, Title, Firm, email, phone"). A picture holds one person.
 */
type Msg = { role: string; content: string | { type: string; text?: string }[] };

const COLUMN_WORDS: [string, RegExp][] = [
  ['firstName', /^first\s*name$|^first$|^given/i], ['lastName', /^last\s*name$|^last$|^surname|^family/i], ['fullName', /^(full\s*)?name$|^contact$/i],
  ['jobTitle', /title|role|position/i], ['email', /e-?mail/i], ['companyPhone', /main|switchboard|office phone/i], ['phone', /phone|mobile|cell|direct|tel/i],
  ['linkedinUrl', /linkedin/i], ['companyName', /firm|company|organi[sz]ation|employer/i], ['companyWebsite', /website|url|web/i], ['city', /^city$/i], ['state', /^state$|province/i],
];

function mapTable(text: string) {
  const header = (text.match(/^0: (.*)$/m)?.[1] ?? '').split(' | ').map((c) => c.trim());
  const columns: Record<string, number> = {};
  header.forEach((h, i) => { const hit = COLUMN_WORDS.find(([k, re]) => re.test(h) && columns[k] === undefined); if (hit) columns[hit[0]] = i; });
  const notes = header.map((h, i) => (/aum|assets|event|note/i.test(h) ? i : -1)).filter((i) => i >= 0);
  return { headerRow: 0, columns, phoneType: header.some((h) => /mobile|cell/i.test(h)) ? 'mobile' : 'unknown', notes };
}

function extract(text: string) {
  const people = [];
  for (const line of text.split('\n')) {
    const email = line.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0];
    if (!email) continue;
    const cells = line.replace(/^Row \d+:\s*/, '').split(/\s*[,|;\t]\s*/).map((c) => c.trim()).filter(Boolean);
    const [first, ...rest] = (cells[0] ?? '').split(/\s+/);
    const phone = cells.find((c) => c.replace(/\D/g, '').length >= 10 && !c.includes('@')) ?? '';
    const others = cells.slice(1).filter((c) => c !== email && c !== phone);
    people.push({ firstName: first ?? '', lastName: rest.join(' '), jobTitle: others[0] ?? '', companyName: others[1] ?? '', email, phone, phoneType: 'unknown' });
  }
  return { people };
}

export async function POST(req: Request) {
  if (env().CADENCE_ALLOW_MOCK !== '1') return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { messages?: Msg[]; model?: string };
  const system = String(body.messages?.find((m) => m.role === 'system')?.content ?? '');
  const user = body.messages?.filter((m) => m.role === 'user').at(-1)?.content;
  const text = typeof user === 'string' ? user : (user ?? []).map((p) => p.text ?? '').join('\n');
  const picture = Array.isArray(user) && user.some((p) => p.type === 'image_url');
  // A file that says "fake-delay-ms=4000" is read slowly, so a test can see the window while Cadence AI reads.
  const delay = Number(text.match(/fake-delay-ms=(\d{1,5})/)?.[1] ?? 0);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  const answer = /Answer with \{"ok":true\}/.test(text) ? { ok: true }
    : picture ? { people: [{ firstName: 'Pat', lastName: 'Picture', jobTitle: 'Wealth Advisor', companyName: 'Picture Wealth', email: '', phone: '' }] }
    : /Say which row is the header/.test(system) ? mapTable(text)
    : extract(text.replace(/^[\s\S]*?<file>/, '').replace(/<\/file>[\s\S]*$/, ''));
  return NextResponse.json({ id: 'fake', object: 'chat.completion', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(answer) } }] });
}
