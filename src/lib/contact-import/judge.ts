import type { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { getSettings } from '../settings';
import { getTwentyClient } from '../twenty';
import { crmDoNotContactTwin, crmMatch, internalOrBlocked, optedOutTwin, refreshCrmCopyFor, sandboxMatch, suppressionKeysOf, type DedupeInput } from '../sandbox/dedupe';
import { findSuppressed } from '../sandbox/suppression';
import { normalizeCountry, normalizeCrd, normalizeDomain, normalizeEmail, normalizeFirmName, normalizeLinkedin, parsePhone, PHONE_TYPES } from '../sandbox/normalize';
import { sameNameAtFirm, type ContactInput } from '../sandbox/contacts';
import { cleanNamePart, splitFullName, tidyCase } from './names';
import type { ImportRow, Verdict } from './types';

/**
 * Cadence's own checks on each person the model read (the model never decides who may be contacted):
 * values cleaned the way every other way in cleans them (normalize.ts), and a person judged the way a
 * Bellwether push or Add contact judges one (dedupe.ts): the suppression list, an opted-out twin, our
 * own people and blocked firms, Do not contact in the CRM, already in the CRM, already here, and the
 * same name at the same firm. People repeated within the file are caught here too.
 */

type Tx = Prisma.TransactionClient | typeof prisma;

const t = (v: unknown, max = 200) => (typeof v === 'string' ? v : v == null ? '' : String(v)).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** A row with its values cleaned: an email, phone or LinkedIn address that cannot be one is taken out and said. */
export function cleanRow(raw: Partial<ImportRow> & { key: string; from: string }): ImportRow {
  const warnings = [...(raw.warnings ?? [])];
  let firstName = cleanNamePart(t(raw.firstName, 100));
  let lastName = cleanNamePart(t(raw.lastName, 100));
  if (firstName && !lastName && firstName.includes(' ')) ({ firstName, lastName } = splitFullName(firstName));
  const countryRaw = t(raw.country, 60);
  const country = countryRaw ? normalizeCountry(countryRaw) : null;
  if (countryRaw && !country) warnings.push(`Country "${countryRaw}" is not one Cadence knows, so it was left out.`);
  const emailRaw = t(raw.email, 254);
  const email = emailRaw ? normalizeEmail(emailRaw) : null;
  if (emailRaw && !email) warnings.push(`"${emailRaw}" is not an email address, so it was left out.`);
  const phoneRaw = t(raw.phone, 60);
  const phone = phoneRaw ? parsePhone(phoneRaw, country ?? 'US') : null;
  if (phoneRaw && !phone) warnings.push(`The phone "${phoneRaw}" could not be read as a number, so it was left out.`);
  const companyPhoneRaw = t(raw.companyPhone, 60);
  const companyPhone = companyPhoneRaw ? parsePhone(companyPhoneRaw, country ?? 'US') : null;
  if (companyPhoneRaw && !companyPhone) warnings.push(`The firm's phone "${companyPhoneRaw}" could not be read, so it was left out.`);
  const linkedinRaw = t(raw.linkedinUrl, 300);
  const linkedin = linkedinRaw ? normalizeLinkedin(linkedinRaw) : null;
  if (linkedinRaw && !linkedin) warnings.push('The LinkedIn address is not a person\'s profile, so it was left out.');
  const phoneType = (PHONE_TYPES as readonly string[]).includes(t(raw.phoneType)) && t(raw.phoneType) !== 'main' && t(raw.phoneType) !== 'toll_free' ? t(raw.phoneType) : 'unknown';
  return {
    key: raw.key, from: raw.from,
    firstName, lastName,
    jobTitle: t(raw.jobTitle), email: email ?? '', phone: phone ? `${phone.e164}${phone.extension ? ` x${phone.extension}` : ''}` : '', phoneType: phone ? phoneType : 'unknown',
    companyPhone: companyPhone?.e164 ?? '', linkedinUrl: linkedin ?? '', companyName: t(raw.companyName), companyWebsite: t(raw.companyWebsite, 300),
    city: tidyCase(t(raw.city, 100)), state: t(raw.state, 100), country: country ?? '', individualCrd: normalizeCrd(t(raw.individualCrd, 20)) ?? '', companyCrd: normalizeCrd(t(raw.companyCrd, 20)) ?? '',
    notes: t(raw.notes, 500), warnings: [...new Set(warnings)], verdict: raw.verdict ?? { kind: 'new' }, include: raw.include ?? true,
  };
}

/** The contact Add contact would make from a row. */
export function contactInputOf(r: ImportRow): ContactInput {
  return {
    firstName: r.firstName, lastName: r.lastName, jobTitle: r.jobTitle || null, email: r.email || null, phone: r.phone || null, phoneType: r.phone ? r.phoneType || 'unknown' : null,
    linkedinUrl: r.linkedinUrl || null, city: r.city || null, state: r.state || null, country: r.country || null, companyName: r.companyName || null,
    companyWebsite: r.companyWebsite || null, companyCrd: r.companyCrd || null, individualCrd: r.individualCrd || null,
  };
}

/** As dedupe reads a row. */
export function dedupeInputOf(r: ImportRow): DedupeInput {
  const phone = r.phone ? parsePhone(r.phone, r.country || 'US') : null;
  return {
    bellwetherContactId: null, firstName: r.firstName, lastName: r.lastName, email: r.email || null, additionalEmails: [],
    phone: phone?.e164 ?? null, phoneType: phone ? r.phoneType || 'unknown' : 'unknown', additionalPhones: [], linkedinUrl: r.linkedinUrl || null,
    individualCrd: r.individualCrd || null, companyName: r.companyName || null, companyDomain: normalizeDomain(r.companyWebsite || null) ?? (r.email && !/@(gmail|yahoo|outlook|hotmail|icloud|aol)\./i.test(r.email) ? normalizeDomain(r.email.split('@')[1]) : null),
    companyCrd: r.companyCrd || null, companyPhone: r.companyPhone || null,
  };
}

/** One row's verdict, from Cadence's records (no in-file check). */
export async function judgeRow(r: ImportRow, tx: Tx = prisma): Promise<Verdict> {
  if (!r.firstName || !r.lastName) return { kind: 'invalid', reason: r.firstName || r.lastName ? 'Needs a first and a last name' : 'No name in the file' };
  const c = dedupeInputOf(r);
  // Owner, 8 Dec 2026: someone in the CRM or Do not contact is never added, and the window says which.
  if (await findSuppressed(suppressionKeysOf(c), tx)) return { kind: 'refused', why: 'dnc', reason: 'on the suppression list' };
  if (await optedOutTwin(c, tx)) return { kind: 'refused', why: 'dnc', reason: 'asked not to be contacted, on another record' };
  const blocked = await internalOrBlocked(c, (await getSettings()).rules, tx);
  if (blocked?.kind === 'internal_contact') return { kind: 'refused', why: 'ours', reason: '' };
  if (blocked?.kind === 'blocked_account') return { kind: 'refused', why: 'blocked', reason: blocked.detail };
  const dnc = await crmDoNotContactTwin(c, tx);
  if (dnc) return { kind: 'refused', why: 'dnc', reason: `${dnc.name} is Do not contact in the CRM` };
  const crm = await crmMatch(c, tx);
  if (crm) return { kind: 'refused', why: 'crm', reason: `same ${crm.matchedOn === 'linkedin_url' ? 'LinkedIn' : crm.matchedOn === 'individual_crd' ? 'CRD' : crm.matchedOn}; work them in People` };
  const here = await sandboxMatch(c, tx);
  if (here) {
    const owner = here.contact.ownerId ? (await tx.user.findUnique({ where: { id: here.contact.ownerId }, select: { name: true } }))?.name ?? null : null;
    return { kind: 'in_cold', contactId: here.contact.id, name: `${here.contact.firstName} ${here.contact.lastName}`.trim(), owner, active: here.contact.status === 'ACTIVE' };
  }
  const twin = await sameNameAtFirm({ firstName: r.firstName, lastName: r.lastName, companyName: c.companyName, companyDomain: c.companyDomain }, tx);
  if (twin) return { kind: 'maybe_same', contactId: twin.id, name: twin.name, owner: twin.owner };
  return { kind: 'new' };
}

/** The same person twice in the file: by email, LinkedIn, CRD or personal phone, or by name at the same firm. */
export function repeatKeys(r: ImportRow): string[] {
  const keys: string[] = [];
  if (r.email) keys.push(`e:${r.email}`);
  if (r.linkedinUrl) keys.push(`l:${r.linkedinUrl}`);
  if (r.individualCrd) keys.push(`c:${r.individualCrd}`);
  if (r.phone && (r.phoneType === 'direct' || r.phoneType === 'mobile')) keys.push(`p:${r.phone}`);
  if (r.firstName && r.lastName && r.companyName) keys.push(`n:${r.firstName.toLowerCase()} ${r.lastName.toLowerCase()}@${normalizeFirmName(r.companyName)}`);
  return keys;
}

/**
 * Every row's verdict and whether it starts ticked. Cadence's copy of the CRM is brought up to date for
 * these people first, as for a Bellwether push, so someone added to the CRM a minute ago is caught.
 */
export async function judgeRows(rows: ImportRow[], opts: { forCampaign: boolean; refreshCrm?: boolean }): Promise<ImportRow[]> {
  if (opts.refreshCrm !== false) {
    const client = await getTwentyClient().catch(() => null);
    if (client) await refreshCrmCopyFor(rows.filter((r) => r.firstName && r.lastName).map(dedupeInputOf), client).catch(() => null);
  }
  const seen = new Map<string, string>();
  const out: ImportRow[] = [];
  for (const r of rows) {
    const repeatOf = repeatKeys(r).map((k) => seen.get(k)).find(Boolean);
    const verdict: Verdict = repeatOf ? { kind: 'repeat', of: repeatOf } : await judgeRow(r);
    if (!repeatOf) for (const k of repeatKeys(r)) if (!seen.has(k)) seen.set(k, r.key);
    out.push({ ...r, verdict, include: verdict.kind === 'new' || (opts.forCampaign && verdict.kind === 'in_cold' && verdict.active) });
  }
  return out;
}
