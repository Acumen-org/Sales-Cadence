import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth/current-user';
import { isAdmin } from '@/lib/auth/rbac';
import { prisma } from '@/lib/db';
import { buildHome, type HomeProbe } from '@/lib/home-query';
import { blockedCompanyIds } from '@/lib/blocked-accounts';
import { companyKinds } from '@/lib/internal-organizations';
import { recentPageTimes } from '@/lib/page-times';
import { listAccounts } from '@/lib/accounts-query';

export const dynamic = 'force-dynamic';

const ms = (from: number) => Math.round((performance.now() - from) * 10) / 10;

/**
 * For an admin: how long Home's reads take on this server, right now (3 Dec 2026). Home answered in
 * 2 s on production and in 70 ms on the same data elsewhere, and nothing but the server itself can
 * say which read is slow there. Read only; it returns times and nothing from the data.
 *
 * - `ping`: five round trips to the database, one after the other.
 * - `together`: Home as a page builds it, every read at once.
 * - `oneByOne` (with `?serial=1`): the same reads one after another, so each one's own time shows
 *   without the others competing for a connection or the processor.
 */
export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  if (!isAdmin(user)) return NextResponse.json({ error: 'Admins only.' }, { status: 403 });

  // What the last real page renders took, before this check adds its own load.
  const recent = recentPageTimes();

  const ping: number[] = [];
  for (let i = 0; i < 5; i++) { const t = performance.now(); await prisma.$queryRaw`SELECT 1`; ping.push(ms(t)); }

  // The directory rules' parts on their own: twice, so the second shows what a kept answer costs.
  const rules: Record<string, number> = {};
  for (const round of ['first', 'second']) {
    let t = performance.now(); const kinds = await companyKinds(); rules[`company kinds, ${round}`] = ms(t);
    t = performance.now(); const blocked = await blockedCompanyIds(); rules[`blocked accounts, ${round}`] = ms(t);
    if (round === 'first') { rules['our own companies'] = kinds.internal.size; rules['not accounts'] = kinds.notAccount.size; rules['blocked'] = blocked.length; }
  }

  const together: Record<string, number> = {};
  const timed: HomeProbe = async (name, run) => { const t = performance.now(); try { return await run(); } finally { together[name] = ms(t); } };
  const startTogether = performance.now();
  await buildHome(user, new Date(), timed);
  const togetherTotal = ms(startTogether);

  let oneByOne: Record<string, number> | null = null;
  let oneByOneTotal: number | null = null;
  if (new URL(req.url).searchParams.get('serial') === '1') {
    const times: Record<string, number> = {};
    let chain: Promise<unknown> = Promise.resolve();
    // A read that holds others (the team's week) runs straight away, or it would wait for itself.
    const serial: HomeProbe = (name, run) => {
      if (name === 'the team this week' || name === 'my ownership counts') return run();
      const next = chain.then(async () => { const t = performance.now(); try { return await run(); } finally { times[name] = ms(t); } });
      chain = next.catch(() => undefined);
      return next;
    };
    const startSerial = performance.now();
    await buildHome(user, new Date(), serial);
    oneByOne = times;
    oneByOneTotal = ms(startSerial);
  }

  // `?accounts=1` (4 Dec 2026): Accounts' first page as the page reads it, each read timed. Accounts
  // took 1.3 to 3.8 s to open on production. Times and a count only, nothing from the data.
  let accounts: { times: Record<string, number>; total: number; rows: number } | null = null;
  if (new URL(req.url).searchParams.get('accounts') === '1') {
    const times: Record<string, number> = {};
    const t = performance.now();
    const list = await listAccounts(user, { page: 1 }, async (name, run) => { const s = performance.now(); try { return await run(); } finally { times[name] = ms(s); } });
    times.total = ms(t);
    accounts = { times, total: list.total, rows: list.rows.length };
  }

  return NextResponse.json({ recent, ping, rules, together, togetherTotal, oneByOne, oneByOneTotal, accounts }, { headers: { 'cache-control': 'private, no-store' } });
}
