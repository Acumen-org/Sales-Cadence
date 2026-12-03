import type { Prisma } from '@prisma/client';
import { isBlockedAccount } from './blocked-accounts';
import { directoryRules, externalWhereFrom, type DirectoryRules } from './internal-organizations';
import { prisma } from './db';
import type { SessionUser } from './auth/current-user';
import { canSeeAllPods, isAdmin } from './auth/rbac';

/** Everyone may read prospect records; pod and FO defaults are removable filters.
 * Team members and internal organisations stay cached for CRM activity matching,
 * but are excluded from prospect directories, search and enrichment.
 */
export async function peopleScopeWhere(user: SessionUser, rules?: DirectoryRules): Promise<Prisma.PersonCacheWhereInput> {
  const notTeam = externalWhereFrom(rules ?? await directoryRules());
  if (canSeeAllPods(user)) return { deletedAt: null, AND: [notTeam] };
  // A junior reads their pod like anyone else in it; what a junior may not do is work anyone
  // else's tasks, and that is decided where tasks are, not here. On the live workspace a junior
  // saw 174 of the pod's 936 people - only the ones assigned to them in Twenty - and read it as
  // missing data.
  const pods = !user.podIds.length ? [] : await prisma.pod.findMany({ where: { id: { in: user.podIds } }, select: { podOwnerValue: true } });
  return {
    deletedAt: null,
    AND: [notTeam],
    OR: [
      { ownerMemberId: user.twentyMemberId ?? '__none__' },
      { enrollments: { some: { foUserId: user.id } } },
      ...(pods.length ? [{ podOwner: { in: pods.map((pod) => pod.podOwnerValue) } }] : []),
    ],
  };
}

/**
 * The people a user may *change*: an admin anyone; otherwise the people in their pods, the people
 * they own in Twenty and the people they are working. Reading is universal now (see
 * `peopleScopeWhere`); this is the boundary the write paths keep - enrichment imports today.
 */
export async function podPeopleWhere(user: SessionUser): Promise<Prisma.PersonCacheWhereInput> {
  const notTeam = externalWhereFrom(await directoryRules());
  if (isAdmin(user)) return { deletedAt: null, AND: [notTeam] };
  const pods = user.podIds.length ? await prisma.pod.findMany({ where: { id: { in: user.podIds } }, select: { podOwnerValue: true } }) : [];
  return {
    deletedAt: null,
    AND: [notTeam],
    OR: [
      { ownerMemberId: user.twentyMemberId ?? '__none__' },
      { enrollments: { some: { foUserId: user.id } } },
      ...(pods.length ? [{ podOwner: { in: pods.map((pod) => pod.podOwnerValue) } }] : []),
    ],
  };
}

/**
 * The people one FO is responsible for: owned in Twenty, or in a running sequence with them.
 * Finished sequences do not count - the owner's rule (18 September 2026): live enrollments
 * everywhere. Home, the People and Accounts FO filters and every tile build on this one shape,
 * so the numbers they show agree.
 */
export function foPeopleWhere(foUserId: string, twentyMemberId: string | null | undefined): Prisma.PersonCacheWhereInput {
  return { OR: [{ ownerMemberId: twentyMemberId ?? '__none__' }, { enrollments: { some: { foUserId, status: { in: ['ACTIVE', 'PAUSED'] } } } }] };
}

/** "My people": the FO rule above inside the prospect directory - no team, no blocked account. */
export async function myPeopleWhere(user: SessionUser, rules?: DirectoryRules): Promise<Prisma.PersonCacheWhereInput> {
  return { AND: [await peopleScopeWhere(user, rules), foPeopleWhere(user.id, user.twentyMemberId)] };
}

export async function canReadPerson(user: SessionUser, personId: string): Promise<boolean> {
  if ((await prisma.personCache.count({ where: { AND: [{ id: personId }, await peopleScopeWhere(user)] } })) > 0) return true;
  // A blocked account stays open to the admin who can unblock it, so the people on that page are
  // not a set of dead links for them. For everyone else the block is total.
  if (!isAdmin(user)) return false;
  const person = await prisma.personCache.findUnique({ where: { id: personId }, select: { companyId: true, deletedAt: true } });
  return Boolean(person && !person.deletedAt && (await isBlockedAccount(person.companyId)));
}
