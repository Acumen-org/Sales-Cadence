import type { PersonCache, Prisma, SandboxContact } from '@prisma/client';
import { prisma } from '../db';
import { logAudit, type AuditActor } from '../audit';
import { afterResponse } from '../engine/sync-out';
import { formatLocalDate } from '../dates';
import { pushNextAction } from '../next-actions';
import { isRoleEmail, normalizeEmail, normalizeLinkedin, personalPhone, readExtraPhones, toE164 } from '../sandbox/normalize';
import { OWN_DETAIL_MATCHES } from '../sandbox/status';
import { checkKeysOf, findSuppressed, personCheckKeys, personKeys, suppressionHash, widenedKeys, type SuppressionKey } from '../sandbox/suppression';
import type { SubjectRef } from '../subject';
import { getTwentyClient } from '../twenty';
import type { PersonNextActionInput } from '../twenty/types';
import { clearedInCrm, crmFlagIsOurs, putBackInCrm, reopenNextStep } from './give-back';
import { optOutSourceWords, refuse, RefusedError, withSubjectLock, type GuardActor, type Refusal } from './guard';
import { writeCrmDoNotContact } from './transitions';

/**
 * Undo a Do not contact, whatever set it (owner, 31 December 2026: "keep the old next step so any block
 * can be undone fully", after an automation blocked 1,099 people and 790 next steps were gone). An
 * admin's, from the person's page; only an erasure stays for good.
 *
 * An opt-out reaches every record of the same person (transitions.ts), and any one of them left behind
 * blocks the others again: by an email they share, or by an entry on the suppression list. So the undo
 * takes them all, in one transaction, and gives back what each lost: Cadence's flag, their entries on
 * the list, what Bellwether reads about them, their next step, and in the CRM the Do not contact (only
 * where Cadence set it) and the Next Action. When something else still blocks them, nothing changes and
 * the answer says what. Campaigns do not restart.
 */

type Tx = Prisma.TransactionClient | typeof prisma;
type Same = { people: PersonCache[]; contacts: SandboxContact[] };

const own = (emails: (string | null | undefined)[]) => [...new Set(emails.map((e) => normalizeEmail(e)).filter((e): e is string => Boolean(e) && !isRoleEmail(e!)))];
const directPhones = (c: SandboxContact) => [{ number: c.phone, type: c.phoneType }, ...readExtraPhones(c.additionalPhones)].filter((p) => personalPhone(p.type)).map((p) => toE164(p.number)).filter((n): n is string => Boolean(n));
const nameOf = (r: { firstName: string; lastName: string }) => `${r.firstName} ${r.lastName}`.trim() || 'another contact';

/** Every blocked record of the same person: linked to each other, or with an email, LinkedIn, CRD or direct phone of theirs. Shared inboxes and lines never count. */
async function sameBlockedPerson(tx: Tx, ref: SubjectRef): Promise<Same> {
  const people = new Map<string, PersonCache>();
  const contacts = new Map<string, SandboxContact>();
  if (ref.kind === 'person') { const p = await tx.personCache.findUnique({ where: { id: ref.id } }); if (p) people.set(p.id, p); }
  else { const c = await tx.sandboxContact.findUnique({ where: { id: ref.id } }); if (c) contacts.set(c.id, c); }
  for (let round = 0; round < 5; round++) {
    const [P, C] = [[...people.values()], [...contacts.values()]];
    const emails = own([...P.flatMap((p) => [p.emailNorm ?? p.email, ...p.additionalEmailsNorm]), ...C.flatMap((c) => [c.email, ...c.additionalEmails])]);
    const links = [...new Set([...P, ...C].map((r) => normalizeLinkedin(r.linkedinUrl)).filter((l): l is string => Boolean(l)))];
    const linked = C.flatMap((c) => [c.twentyPersonId, c.crmMatchPersonId, c.crmAutoPersonId]).filter((id): id is string => Boolean(id));
    const crds = C.map((c) => c.individualCrd).filter((x): x is string => Boolean(x));
    const phones = C.flatMap(directPhones);
    const morePeople = await tx.personCache.findMany({ where: { deletedAt: null, optedOut: true, id: { notIn: [...people.keys()] }, OR: [{ id: { in: linked } }, ...(emails.length ? [{ emailNorm: { in: emails } }, { additionalEmailsNorm: { hasSome: emails } }] : []), ...links.map((l) => ({ linkedinUrl: { contains: l.replace('linkedin.com/in/', ''), mode: 'insensitive' as const } }))] } });
    const moreContacts = await tx.sandboxContact.findMany({ where: { optedOutAt: { not: null }, piiClearedAt: null, id: { notIn: [...contacts.keys()] }, OR: [{ twentyPersonId: { in: [...people.keys()] } }, { crmMatchPersonId: { in: [...people.keys()] } }, { crmAutoPersonId: { in: [...people.keys()] } }, ...(emails.length ? [{ email: { in: emails } }, { additionalEmails: { hasSome: emails } }] : []), ...(links.length ? [{ linkedinUrl: { in: links } }] : []), ...(crds.length ? [{ individualCrd: { in: crds } }] : []), ...(phones.length ? [{ phone: { in: phones }, phoneType: { in: ['direct', 'mobile'] } }] : [])] } });
    const found = morePeople.filter((p) => linked.includes(p.id) || !links.length || own([p.emailNorm, ...p.additionalEmailsNorm]).some((e) => emails.includes(e)) || links.includes(normalizeLinkedin(p.linkedinUrl) ?? ''));
    if (!found.length && !moreContacts.length) break;
    for (const p of found) people.set(p.id, p);
    for (const c of moreContacts) contacts.set(c.id, c);
  }
  return { people: [...people.values()], contacts: [...contacts.values()] };
}

const hash = (k: SuppressionKey) => suppressionHash(k.kind, k.value);
const role = (k: SuppressionKey) => k.kind === 'email' && isRoleEmail(k.value);
const ownKeys = (s: Same) => [...s.people.flatMap((p) => personKeys(p)), ...s.contacts.flatMap((c) => widenedKeys(c, c.id))];

/** Their entries on the suppression list: by their details, by the opt-out that wrote them, and one an admin typed for a number of theirs. Never an erasure's. */
function theirEntries(s: Same): Prisma.SuppressionWhereInput {
  const ids = [...s.people, ...s.contacts].map((r) => r.id);
  const numbers = s.people.flatMap((p) => [p.phoneE164, p.additionalPhoneE164]).map((n) => toE164(n)).filter((n): n is string => Boolean(n)).map((n) => suppressionHash('phone', n));
  return { reason: { not: 'erased' }, OR: [{ subjectId: null, valueHash: { in: ownKeys(s).map(hash) } }, { subjectId: { in: ids } }, { personId: { in: ids } }, { sandboxContactId: { in: ids } }, { kind: 'phone', valueHash: { in: numbers }, personId: null, sandboxContactId: null }] };
}

const ERASED = 'They were erased on request, or share a detail with someone who was. That stays for good.';

/** What would block them again once their own entries are gone: someone else's entry for a detail they share. */
async function stillHeld(tx: Prisma.TransactionClient, s: Same): Promise<string | null> {
  // Someone erased with the same details: the list holds one entry per detail, so when these were opted
  // out first the entry is theirs, and only what the erased contact kept says it must stay.
  const mine = ownKeys(s).filter((k) => k.kind !== 'phone_subject' && !role(k)).map(hash);
  const erased = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "SandboxContact" WHERE "erasedAt" IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements("keptKeys") k WHERE k->>'valueHash' = ANY(${mine})) LIMIT 1`;
  if (erased.length) return ERASED;
  for (const keys of [...s.people.map((p) => personCheckKeys(p)), ...s.contacts.map((c) => checkKeysOf(c, c.id))]) {
    const hit = await findSuppressed(keys.filter((k) => !role(k)), tx);
    if (!hit) continue;
    const row = await tx.suppression.findFirst({ where: { kind: hit.kind, valueHash: hash(hit) }, orderBy: { createdAt: 'asc' } });
    if (row?.reason === 'erased') return ERASED;
    const whose = row?.sandboxContactId ? await tx.sandboxContact.findUnique({ where: { id: row.sandboxContactId }, select: { firstName: true, lastName: true } }) : row?.personId ? await tx.personCache.findUnique({ where: { id: row.personId }, select: { firstName: true, lastName: true } }) : null;
    const what = hit.kind === 'phone' || hit.kind === 'phone_subject' ? 'phone number' : hit.kind === 'linkedin' ? 'LinkedIn' : hit.kind === 'individual_crd' ? 'CRD' : 'email';
    return `Their ${what} is also Do not contact for ${whose ? nameOf(whose) : 'someone else'}. Undo that one first.`;
  }
  return null;
}

/** The person's next step as the CRM alone had it, read before anything changes. */
async function crmSteps(s: Same): Promise<Map<string, { cleared: boolean; before: PersonNextActionInput | null }>> {
  const out = new Map<string, { cleared: boolean; before: PersonNextActionInput | null }>();
  for (const p of s.people) {
    const { cleared, saved } = await clearedInCrm(prisma, p.id, p.optedOutAt);
    const before = saved ?? (cleared && p.optedOutAt ? await getTwentyClient().then((c) => c.nextActionBeforeCleared(p.id, new Date(p.optedOutAt!.getTime() - 60_000))).catch(() => null) : null);
    out.set(p.id, { cleared, before });
  }
  return out;
}

export type UndoneOptOut = { ok: true; ids: { people: string[]; contacts: string[] }; /** The next step that came back, as it reads. */ nextStep: string | null; /** They have a newer one, which stays. */ nextStepKept: boolean; /** They had one, and nothing says what it was. */ nextStepLost: boolean };

const stepWords = (label: string | null, due: string | null) => [label || 'Next step', due ? `due ${formatLocalDate(due, 'long')}` : null].filter(Boolean).join(', ');

export async function undoOptOut(ref: SubjectRef, opts: { actor: AuditActor; guard: GuardActor; now?: Date }): Promise<UndoneOptOut | Refusal> {
  const now = opts.now ?? new Date();
  const steps = await crmSteps(await sameBlockedPerson(prisma, ref));
  const after: (() => Promise<unknown>)[] = [];
  const done = { steps: new Map<string, string>(), kept: false, lost: false };
  const r = await withSubjectLock(ref, opts.guard, 'undo_opt_out', async (tx) => {
    const first = await sameBlockedPerson(tx, ref);
    // The others are locked too, in one order, then read again: an opt-out that got in first is seen.
    for (const id of first.contacts.map((c) => c.id).sort()) await tx.$queryRaw`SELECT 1 FROM "SandboxContact" WHERE id = ${id} FOR UPDATE`;
    for (const id of first.people.map((p) => p.id).sort()) await tx.$queryRaw`SELECT 1 FROM "PersonCache" WHERE id = ${id} FOR UPDATE`;
    const s = await sameBlockedPerson(tx, ref);
    // Erased after an ordinary opt-out, a contact keeps that opt-out's source: with their details gone, it stays.
    if (s.contacts.some((c) => c.piiClearedAt)) throw new RefusedError(refuse('not_liftable', 'Their details were erased. That stays for good.'));
    const [{ now: stamp }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    await tx.suppression.deleteMany({ where: theirEntries(s) });
    const held = await stillHeld(tx, s);
    if (held) throw new RefusedError(refuse('not_liftable', held));

    const together = s.people.length + s.contacts.length;
    const lifted = { optedOutAt: null, optOutReason: null, optOutSource: null, optOutLiftedAt: now, statusChangedAt: stamp };
    for (const p of s.people) {
      const back = await reopenNextStep(tx, { personId: p.id }, p.optedOutAt);
      const crm = steps.get(p.id);
      const crmOnly = !back.had && !back.kept && crm?.before && !p.nextAction && !p.nextActionDueDate ? crm.before : null;
      if (back.step) { const id = back.step.id; done.steps.set(p.id, stepWords(back.step.label, back.step.dueDate)); after.push(() => pushNextAction(id)); }
      else if (crmOnly) { done.steps.set(p.id, stepWords(crmOnly.nextAction, crmOnly.nextActionDueDate)); after.push(() => putBackInCrm(p.id, crmOnly)); }
      else if (back.kept || p.nextAction || p.nextActionDueDate) done.kept = true;
      else if (!back.had && crm?.cleared) done.lost = true;
      const ours = await crmFlagIsOurs(tx, p.id, p.optedOutAt);
      if (ours) after.unshift(() => writeCrmDoNotContact(p.id, { dnd: false }));
      await tx.personCache.update({ where: { id: p.id }, data: { optedOut: false, optedOutAt: null, optOutSource: null, optOutLiftedAt: now, ...(ours ? { dnd: false, dndReason: null } : {}), ...(back.step ? { nextAction: back.step.label, nextActionDueDate: back.step.dueDate } : crmOnly ?? {}) } });
      await tx.bellwetherRefusal.updateMany({ where: { crmPersonId: p.id, status: 'opted_out', matchedOn: { in: OWN_DETAIL_MATCHES.filter((m) => m !== 'name_firm') } }, data: { status: 'already_in_crm', statusChangedAt: stamp } });
      await logAudit({ entityType: 'person', entityId: p.id, action: 'opt_out_lifted', actor: opts.actor, details: { undo: true, source: p.optOutSource, optedOutAt: p.optedOutAt?.toISOString() ?? null, together } }, tx);
    }
    for (const c of s.contacts) {
      const back = await reopenNextStep(tx, { sandboxContactId: c.id }, c.optedOutAt);
      if (back.step) done.steps.set(c.id, stepWords(back.step.label, back.step.dueDate));
      else if (back.kept) done.kept = true;
      // A moved contact's own record only stops reading as opted out: they live in the CRM.
      await tx.sandboxContact.update({ where: { id: c.id }, data: { ...lifted, ...(c.status === 'OPTED_OUT' ? { status: 'ACTIVE' as const } : {}) } });
      await logAudit({ entityType: 'sandbox_contact', entityId: c.id, action: 'opt_out_lifted', actor: opts.actor, details: { undo: true, source: c.optOutSource, optedOutAt: c.optedOutAt?.toISOString() ?? null, together } }, tx);
    }
    return { people: s.people.map((p) => p.id), contacts: s.contacts.map((c) => c.id) };
  }, { audit: opts.actor, now });
  if (!r.ok) return r;
  // The CRM last, outside the lock: a write it refuses waits in the outbox like any other.
  await afterResponse(async () => { for (const work of after) await work(); });
  const nextStep = done.steps.get(ref.id) ?? [...done.steps.values()][0] ?? null;
  return { ok: true, ids: r.value, nextStep, nextStepKept: done.kept && !nextStep, nextStepLost: done.lost && !done.kept && !nextStep };
}

/** The next step one record gets back, as the confirm says it; null when it had none. */
async function stepLine(r: PersonCache | SandboxContact, whose: string): Promise<string | null> {
  const where: Prisma.NextActionWhereInput = 'optedOut' in r ? { personId: r.id } : { sandboxContactId: r.id, personId: null };
  if (!r.optedOutAt) return null;
  if (('optedOut' in r && (r.nextAction || r.nextActionDueDate)) || (await prisma.nextAction.count({ where: { ...where, state: 'OPEN' } }))) return `${whose} next step now stays as it is.`;
  const had = await prisma.nextAction.findFirst({ where: { ...where, state: 'CANCELLED', closedAt: { gte: r.optedOutAt } }, orderBy: { closedAt: 'desc' }, select: { label: true, dueDate: true } });
  if (had) return `${whose} next step comes back: ${stepWords(had.label, had.dueDate)}.`;
  if (!('optedOut' in r)) return null;
  const crm = await clearedInCrm(prisma, r.id, r.optedOutAt);
  if (crm.saved) return `${whose} next step comes back: ${stepWords(crm.saved.nextAction, crm.saved.nextActionDueDate)}.`;
  return crm.cleared ? `${whose} next step comes back if the CRM still says what it was.` : null;
}

/**
 * What the confirm says before an admin undoes it, so nothing real is undone unseen: who else asked,
 * where, and when, what comes back, and what stays. Null when there is nothing an admin may undo.
 */
export async function undoEffects(ref: SubjectRef, day: (d: Date) => string): Promise<string[] | null> {
  const s = await sameBlockedPerson(prisma, ref);
  const self = ref.kind === 'person' ? s.people.find((p) => p.id === ref.id) : s.contacts.find((c) => c.id === ref.id);
  if (!self || !self.optedOutAt || self.optOutSource === 'erase' || ('piiClearedAt' in self && self.piiClearedAt)) return null;
  const all = [...s.people, ...s.contacts];
  const ids = all.map((r) => r.id);
  const [calls, marks, typed] = await Promise.all([
    prisma.callForm.findMany({ where: { outcome: 'do_not_contact', call: { OR: [{ personId: { in: ids } }, { sandboxContactId: { in: ids } }] } }, orderBy: { submittedAt: 'desc' }, take: 1, select: { submittedAt: true } }),
    prisma.auditLog.findMany({ where: { entityId: { in: ids }, action: 'bellwether_do_not_contact', NOT: { actorLabel: { startsWith: 'bellwether:api:' } } }, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true, actorLabel: true } }),
    prisma.suppression.count({ where: { AND: [theirEntries(s), { source: 'suppression_list', createdById: { not: null }, personId: null, sandboxContactId: null }] } }),
  ]);
  const label = (r: (typeof all)[number]) => `${nameOf(r)}${r.companyName ? ` at ${r.companyName}` : ''}`;
  const others = all.filter((r) => r.id !== self.id);
  const steps = (await Promise.all([self, ...others].map((r) => stepLine(r, r.id === self.id ? 'Their' : `${label(r)}: the`)))).filter((l): l is string => Boolean(l));
  const flags = await Promise.all(s.people.map((p) => crmFlagIsOurs(prisma, p.id, p.optedOutAt)));
  return [
    ...(calls[0] ? [`They asked on a call on ${day(calls[0].submittedAt)} not to be contacted.`] : []),
    ...(marks[0] ? [`${(marks[0].actorLabel ?? '').replace(/^bellwether:/, '') || 'Someone'} marked them Do not contact in Bellwether on ${day(marks[0].createdAt)}. That mark stays in Bellwether.`] : []),
    ...(typed ? ['An admin put their details on the suppression list by hand. That entry goes too.'] : []),
    ...others.map((r) => `${label(r)} is the same person, also Do not contact (from ${optOutSourceWords(r.optOutSource)}). Both are undone together.`),
    ...(steps.length ? steps : ['They had no next step to bring back.']),
    ...(s.people.length ? [flags.every(Boolean) ? 'Do Not Disturb is turned off in the CRM.' : 'The CRM had its own Do Not Disturb before this. That stays.'] : []),
    'Campaigns do not restart.',
  ];
}
