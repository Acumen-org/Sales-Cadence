import { NextResponse, type NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/current-user';
import { isAdmin } from '@/lib/auth/rbac';
import { userActor } from '@/lib/audit';
import { env } from '@/lib/env';
import { bulkOptOuts, clearedCrmNextAction, MAX_UNDO_PEOPLE, undoBulkOptOuts, type BulkScope } from '@/lib/outreach/undo-bulk-opt-out';

export const dynamic = 'force-dynamic';

/**
 * For an admin: undo a bulk Do not contact sent by mistake (30 December 2026, src/lib/outreach/undo-bulk-opt-out.ts).
 * There is no screen for it. It shows by default and changes someone only when asked by name:
 *
 *   { sender, from, to }                    everyone those opt-outs still hold
 *   { sender, from, to, ids }               those people, with the CRM Next Action each would get back
 *   { sender, from, to, ids, apply: true }  undo it for those people, 25 at most
 */
export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  if (!isAdmin(user)) return NextResponse.json({ error: 'Admins only.' }, { status: 403 });
  const origin = req.headers.get('origin');
  if (origin && new URL(env().APP_URL).origin !== origin && req.nextUrl.origin !== origin) return NextResponse.json({ error: 'Not allowed.' }, { status: 403 });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const scope: BulkScope = { sender: typeof body?.sender === 'string' ? body.sender.trim() : '', from: new Date(String(body?.from ?? '')), to: new Date(String(body?.to ?? '')) };
  if (!scope.sender || Number.isNaN(scope.from.getTime()) || Number.isNaN(scope.to.getTime()) || scope.from >= scope.to) return NextResponse.json({ error: 'Give the sender, and the times from and to.' }, { status: 422 });
  // A day at most: a wider net would reach opt-outs nobody meant.
  if (scope.to.getTime() - scope.from.getTime() > 86_400_000) return NextResponse.json({ error: 'A day at most.' }, { status: 422 });

  const answer = (data: object) => NextResponse.json(data, { headers: { 'cache-control': 'private, no-store' } });
  if (body?.ids === undefined) {
    if (body?.apply) return NextResponse.json({ error: 'Name the people to undo it for.' }, { status: 422 });
    const people = await bulkOptOuts(scope);
    return answer({ total: people.length, people });
  }
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string' && Boolean(x)) : [];
  if (!ids.length || ids.length > MAX_UNDO_PEOPLE) return NextResponse.json({ error: `Name 1 to ${MAX_UNDO_PEOPLE} people.` }, { status: 422 });
  if (body.apply === true) return answer({ results: await undoBulkOptOuts(scope, ids, userActor(user), { withoutNextAction: body.withoutNextAction === true }) });
  const people = [];
  for (const p of await bulkOptOuts(scope, ids)) {
    const read = p.crmNextActionCleared ? await clearedCrmNextAction(p.id, scope).then((v) => ({ crmNextAction: v }), (err) => ({ crmNextAction: null, crmError: err instanceof Error ? err.message : String(err) })) : {};
    people.push({ ...p, ...read });
  }
  return answer({ total: people.length, people });
}
