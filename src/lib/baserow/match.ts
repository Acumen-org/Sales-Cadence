import type { Role } from '@prisma/client';
import { ROLES_NEEDING_POD, ROLE_LABELS } from '../auth/rbac';
import type { ListedPerson } from './parse';
import { REASONS } from './reasons';

/*
 * Baserow's names, matched to Cadence users (owner, 2 Dec 2026). "Booked By" is a username, the part
 * of the user's email before the @. "Our Team in a Call" is whatever Teams or a person wrote: a full
 * name, a first name, initials. A name that could be two people is nobody's: it is never guessed.
 */

export type TeamUser = { id: string; name: string; email: string; aliases: string[]; role: Role };

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const localPart = (email: string) => norm(email.split('@')[0] ?? '');
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Their sign-in address and any other mailbox address they have (an alias with an @). */
const addresses = (u: TeamUser) => [u.email, ...u.aliases.filter((a) => a.includes('@'))].map(norm);
const only = <T>(hits: T[]): T | null => (hits.length === 1 ? hits[0] : null);

/**
 * Who booked it: the active user whose email starts with this username, else whose email is exactly
 * this, else whose name is. The form takes only someone who does sales work as the booker
 * (ROLES_NEEDING_POD), and so does this.
 */
export function matchBooker(raw: string, users: TeamUser[]): { user: TeamUser } | { reason: string } {
  const text = norm(raw);
  if (!text) return { reason: REASONS.noBooker };
  for (const test of [
    (u: TeamUser) => addresses(u).some((a) => localPart(a) === text),
    (u: TeamUser) => addresses(u).includes(text),
    (u: TeamUser) => norm(u.name) === text,
  ]) {
    const hits = users.filter(test);
    if (hits.length > 1) return { reason: REASONS.bookerAmbiguous(raw.trim(), hits.map((u) => u.name)) };
    if (hits.length === 1) {
      const user = hits[0];
      return ROLES_NEEDING_POD.includes(user.role) ? { user } : { reason: REASONS.bookerRole(user.name, ROLE_LABELS[user.role]) };
    }
  }
  return { reason: REASONS.bookerUnknown(raw.trim()) };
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
