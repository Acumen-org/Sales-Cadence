import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { handleTicket, handleTicketClose } from '@/lib/sandbox/bellwether-http';
import { listTickets, openTicketCount } from '@/lib/tickets';
import { resetDb, seedBasics } from './helpers/db';
import { disableBellwether, enableBellwether, KEY } from './helpers/sandbox';

/**
 * Tickets from Bellwether (9 Dec 2026): a problem Bellwether's jobs cannot clear by themselves becomes one
 * ticket in Biz Ops' list, kept up to date while it lasts and closed by Bellwether when it clears. The
 * request shape is the one Bellwether sends (Scrapper prospect/tickets.py, payload()).
 */
const RAISE = {
  key: 'bellwether:ai_extract', title: 'AI page reading keeps failing',
  what: 'The AI model server did not answer. Bellwether keeps trying. If this stays, dev ops should check the model server.',
  who: 'dev ops', where: 'https://bellwether.example/settings/ai', cause: 'provider_down', since: '2026-12-09T10:00:00+00:00',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(handler: (r: Request) => Promise<Response>, path: string, body: unknown, key: string | null = KEY): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers['x-cadence-api-key'] = key;
  const res = await handler(new Request(`http://localhost/api/integrations/bellwether/v1${path}`, { method: 'POST', headers, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
}
const raise = (body: unknown, key?: string | null) => call(handleTicket, '/tickets', body, key);
const close = (body: unknown, key?: string | null) => call(handleTicketClose, '/tickets/close', body, key);

describe('tickets from Bellwether', () => {
  beforeEach(async () => {
    await resetDb();
    await seedBasics();
    enableBellwether();
  });
  afterAll(() => disableBellwether());

  it('a raise opens one ticket in the Tickets list, said in Bellwether\'s words', async () => {
    const r = await raise(RAISE);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: expect.any(String), open: true, updated: false });
    expect(await openTicketCount()).toBe(1);
    const [row] = await listTickets(true);
    expect(row).toEqual(expect.objectContaining({ kind: 'bellwether', kindLabel: 'Bellwether', name: 'AI page reading keeps failing', firm: 'Bellwether, for dev ops', raisedBy: 'Bellwether', what: RAISE.what, open: true }));
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(t.details).toEqual(expect.objectContaining({ scope: 'bellwether', key: RAISE.key, who: 'dev ops', cause: 'provider_down', since: '2026-12-09T10:00:00.000Z', raises: 1 }));
  });

  it('a second raise for the same key updates the open ticket instead of opening another', async () => {
    const first = await raise(RAISE);
    const again = await raise({ ...RAISE, what: 'The AI model server still does not answer.' });
    expect(again.body).toEqual({ id: first.body.id, open: true, updated: true });
    expect(await openTicketCount()).toBe(1);
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: first.body.id } });
    expect(t.note).toBe('The AI model server still does not answer.');
    expect((t.details as { raises: number }).raises).toBe(2);
    // Another key is another ticket.
    await raise({ ...RAISE, key: 'bellwether:weekly', title: 'The weekly SEC cycle did not finish' });
    expect(await openTicketCount()).toBe(2);
  });

  it('Bellwether closes it when the problem clears; a close with nothing open is not an error', async () => {
    const r = await raise(RAISE);
    expect((await close({ key: RAISE.key, note: 'Bellwether reports this has cleared.' })).body).toEqual({ closed: 1 });
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(t).toEqual(expect.objectContaining({ open: false, outcome: 'working', resolution: 'Bellwether reports this has cleared.', resolvedById: null }));
    const [row] = await listTickets(false);
    expect(row).toEqual(expect.objectContaining({ kind: 'bellwether', resolvedBy: 'Bellwether' }));
    expect((await close({ key: RAISE.key })).body).toEqual({ closed: 0 });
    // A new problem after it cleared is a new ticket.
    const next = await raise(RAISE);
    expect(next.body.id).not.toBe(r.body.id);
  });

  it('refuses a wrong key (401), a malformed raise (422), and takes nothing as markup', async () => {
    expect((await raise(RAISE, 'wrong')).status).toBe(401);
    expect((await close({ key: RAISE.key }, null)).status).toBe(401);
    expect((await raise({ ...RAISE, key: 'other:thing' })).body.error.fields[0].path).toBe('key');
    expect((await raise({ ...RAISE, what: '  ' })).body.error.fields[0].path).toBe('what');
    expect((await raise({ ...RAISE, where: 'javascript:alert(1)' })).body.error.fields[0].path).toBe('where');
    const odd = await raise({ ...RAISE, who: 'the CEO', since: 'yesterday' });
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: odd.body.id } });
    expect(t.details).toEqual(expect.objectContaining({ who: 'a developer', since: null }));
    expect(await openTicketCount()).toBe(1);
  });
});
