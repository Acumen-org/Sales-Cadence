import type { Role } from '@prisma/client';
import { ROLES_NEEDING_POD, ROLE_LABELS } from '../auth/rbac';
import type { ListedPerson } from './parse';
import { problem, type Problem } from './reasons';

/*
 * Baserow's names, matched to Cadence users (owner, 2 Dec 2026). "Booked By" is a username, the part
 * of the user's email before the @. "Our Team in a Call" is whatever Teams or a person wrote: a full
 * name, a first name, initials. A name that could be two people is nobody's: it is never guessed.
 */

export type TeamUser = { id: string; name: string; email: string; aliases: string[]; role: Role; /** Their member id in Twenty: how a CRM person's owner is known. */ twentyMemberId?: string | null };

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const localPart = (email: string) => norm(email.split('@')[0] ?? '');
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Their sign-in address and any other mailbox address they have (an alias with an @). */
const addresses = (u: TeamUser) => [u.email, ...u.aliases.filter((a) => a.includes('@'))].map(norm);
const only = <T>(hits: T[]): T | null => (hits.length === 1 ? hits[0] : null);

/**
 * Who "Booked By" names: the active user whose email starts with this username, else whose email is
 * exactly this, else whose name is, else whose email spells this name ("Shrutkirti Parasher" for
 * shrutkirti.parasher@). The form takes only someone who does sales work as the booker
 * (ROLES_NEEDING_POD). Someone else, Biz Ops who set the meeting up, comes back as `scheduler`: the
 * booker is then the prospect's owner in the CRM (ownerAsBooker; owner, 8 Dec 2026).
 */
export function matchBooker(raw: string, users: TeamUser[]): { user: TeamUser } | { scheduler: TeamUser } | { problem: Problem } {
  const text = norm(raw);
  if (!text) return { problem: problem('noBooker') };
  const dotted = words(text).join('.');
  for (const test of [
    (u: TeamUser) => addresses(u).some((a) => localPart(a) === text),
    (u: TeamUser) => addresses(u).includes(text),
    (u: TeamUser) => norm(u.name) === text,
    (u: TeamUser) => Boolean(dotted) && addresses(u).some((a) => localPart(a) === dotted),
  ]) {
    const hits = users.filter(test);
    if (hits.length > 1) return { problem: problem('bookerAmbiguous', raw.trim(), hits.map((u) => u.name)) };
    if (hits.length === 1) return ROLES_NEEDING_POD.includes(hits[0].role) ? { user: hits[0] } : { scheduler: hits[0] };
  }
  return { problem: problem('bookerUnknown', raw.trim()) };
}

/**
 * The booker when "Booked By" names someone who set the meeting up rather than booked it (Biz Ops):
 * the prospects' owner in the CRM, as the team names the booker when they add a meeting by hand (30 of
 * the 32 meetings in production on 8 Dec 2026 that had both). Owners who do not do sales work, or are
 * not active users, do not count. One owner is the booker; none, or two different ones, is a reason.
 */
export function ownerAsBooker(scheduler: TeamUser, ownerMemberIds: (string | null)[], users: TeamUser[]): { user: TeamUser } | { problem: Problem } {
  const role = ROLE_LABELS[scheduler.role];
  const owners: TeamUser[] = [];
  for (const id of ownerMemberIds) {
    const owner = id ? users.find((u) => u.twentyMemberId === id && ROLES_NEEDING_POD.includes(u.role)) : undefined;
    if (owner && !owners.includes(owner)) owners.push(owner);
  }
  if (owners.length === 1) return { user: owners[0] };
  return { problem: owners.length ? problem('bookerOwnersDiffer', scheduler.name, role, owners.map((u) => u.name).sort((a, b) => a.localeCompare(b))) : problem('bookerNoOwner', scheduler.name, role) };
}

/**
 * One name from "Our Team in a Call": the user with exactly this name, then the one whose email
 * starts with it ("palak.jain", or "Palak Jain" for palak.jain@), then the only one with this first
 * name, then the only one whose name or email holds every word of it ("Chandra" for CS,
 * chandra.shekhar@). Null when nobody, or more than one, fits.
 */
export function matchTeamMember(entry: ListedPerson, users: TeamUser[]): TeamUser | null {
  if (entry.email) {
    const byEmail = only(users.filter((u) => addresses(u).includes(norm(entry.email!))));
    if (byEmail) return byEmail;
  }
  const name = norm(entry.name);
  if (!name) return null;
  const exact = users.filter((u) => norm(u.name) === name);
  if (exact.length) return only(exact);
  const dotted = words(name).join('.');
  const byLocal = users.filter((u) => addresses(u).some((a) => localPart(a) === name || (dotted && localPart(a) === dotted)));
  if (byLocal.length) return only(byLocal);
  const asked = words(name);
  if (!asked.length) return null;
  if (asked.length === 1) {
    const byFirst = users.filter((u) => words(u.name)[0] === asked[0]);
    if (byFirst.length) return only(byFirst);
  }
  return only(users.filter((u) => {
    const theirs = new Set([...words(u.name), ...addresses(u).flatMap((a) => words(localPart(a)))]);
    return asked.every((w) => theirs.has(w));
  }));
}

/** The team as listed: those who are Cadence users, and the names that are not (kept as guests). */
export function matchTeam(listed: ListedPerson[], users: TeamUser[]): { userIds: string[]; guests: ListedPerson[] } {
  const userIds: string[] = [];
  const guests: ListedPerson[] = [];
  for (const entry of listed) {
    const user = matchTeamMember(entry, users);
    if (user) { if (!userIds.includes(user.id)) userIds.push(user.id); } else if (entry.name || entry.email) guests.push(entry);
  }
  return { userIds, guests };
}
