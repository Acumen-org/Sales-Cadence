import type { Role } from '@prisma/client';
import { prisma } from '../db';
import { isAdmin, isBizOps, needsPod, ROLES_NEEDING_POD } from '../auth/rbac';
import { firmKey, splitOwners } from './split';
import type { ImportRow, OwnerChoice, OwnerChoices, OwnerPlan } from './types';

/**
 * Who owns what an import adds (owner, 8 Dec 2026): the importer, or FOs of a pod shared out by a rule.
 * Every new contact has an owner: the window cannot finish without one. The importer chooses among
 * their own pods (an admin, any pod; a campaign, its pod only). Admins never own cold contacts (PLAN 8.1),
 * so "Me" is not theirs. The server checks each owner again at confirm: active, a sales rep, in the pod.
 */

export type Importer = { id: string; role: Role; podIds: string[] };

/** May this person import contacts at all? Biz Ops read Cold outreach but do not add to it. */
export function importRefusal(u: Importer): string | null {
  if (isBizOps(u)) return 'Biz Ops can view cold contacts but cannot add them.';
  if (!isAdmin(u) && !needsPod(u.role)) return 'Only sales reps, pod leaders and admins add contacts.';
  return null;
}

export function meRefusal(u: Importer, podId: string | null): string | null {
  if (isAdmin(u)) return 'Admins do not own cold contacts, so share them with FOs of a pod.';
  if (!needsPod(u.role)) return 'Only sales reps own cold contacts.';
  if (!u.podIds.length) return 'You are in no pod, so you cannot own contacts yet. Ask a pod leader to add you to one.';
  if (podId && !u.podIds.includes(podId)) return 'You are not in this pod, so share the contacts with its FOs.';
  return null;
}

/** The pods the importer may put contacts in, each with its FOs and how many active cold contacts each owns there. */
export async function ownerChoices(u: Importer, fixedPodId: string | null): Promise<OwnerChoices> {
  const pods = await prisma.pod.findMany({ where: { archived: false, ...(fixedPodId ? { id: fixedPodId } : isAdmin(u) ? {} : { id: { in: u.podIds } }) }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const podIds = pods.map((p) => p.id);
  const [members, loads] = await Promise.all([
    prisma.userPod.findMany({ where: { podId: { in: podIds }, user: { active: true, role: { in: ROLES_NEEDING_POD } } }, select: { podId: true, user: { select: { id: true, name: true } } } }),
    prisma.sandboxContact.groupBy({ by: ['ownerId', 'podId'], where: { status: 'ACTIVE', podId: { in: podIds }, ownerId: { not: null } }, _count: { _all: true } }),
  ]);
  const load = (userId: string, podId: string) => loads.find((l) => l.ownerId === userId && l.podId === podId)?._count._all ?? 0;
  return {
    pods: pods.map((p) => ({ id: p.id, name: p.name, fos: members.filter((m) => m.podId === p.id).map((m) => ({ id: m.user.id, name: m.user.name, load: load(m.user.id, p.id) })).sort((a, b) => a.name.localeCompare(b.name)) })),
    meRefusal: meRefusal(u, fixedPodId),
    fixedPodId,
  };
}

/** The owner of each new contact by row key, or why the plan cannot be used. */
export async function resolveOwners(u: Importer, plan: OwnerPlan, rows: ImportRow[], fixedPodId: string | null, opts: { /** Adding: fewer may be new than when the numbers were typed. */ fewerOk?: boolean } = {}): Promise<{ ok: true; podId: string; owners: Map<string, string>; fos: OwnerChoice[] } | { ok: false; error: string }> {
  if (!plan?.podId) return { ok: false, error: 'Choose the pod the contacts go to.' };
  if (fixedPodId && plan.podId !== fixedPodId) return { ok: false, error: 'A campaign\'s contacts go to the campaign\'s pod.' };
  const choices = await ownerChoices(u, fixedPodId);
  const pod = choices.pods.find((p) => p.id === plan.podId);
  if (!pod) return { ok: false, error: 'You cannot add contacts to that pod.' };
  if (plan.mode === 'me') {
    const refused = meRefusal(u, plan.podId);
    if (refused) return { ok: false, error: refused };
    const self = pod.fos.find((f) => f.id === u.id);
    if (!self) return { ok: false, error: 'You are not an FO of this pod.' };
    return { ok: true, podId: pod.id, owners: new Map(rows.map((r) => [r.key, u.id])), fos: [self] };
  }
  const fos = [...new Set(plan.foIds)].map((id) => pod.fos.find((f) => f.id === id));
  if (!fos.length) return { ok: false, error: 'Choose at least one FO to share the contacts with.' };
  if (fos.some((f) => !f)) return { ok: false, error: 'Someone you chose is no longer an active FO of this pod. Choose again.' };
  const chosen = fos as OwnerChoice[];
  if (plan.method === 'numbers') {
    const total = chosen.reduce((n, f) => n + Math.max(0, Math.floor(plan.numbers?.[f.id] ?? 0)), 0);
    if (opts.fewerOk ? total < rows.length : total !== rows.length) return { ok: false, error: `The numbers add up to ${total}, but ${rows.length} contact${rows.length === 1 ? ' is' : 's are'} being added. Make them add up.` };
  }
  const owners = splitOwners(rows.map((r) => ({ key: r.key, firm: firmKey(r) })), chosen, plan.method, { numbers: plan.numbers, keepFirms: plan.keepFirms });
  return { ok: true, podId: pod.id, owners, fos: chosen };
}
