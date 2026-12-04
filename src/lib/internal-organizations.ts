import { cache } from 'react';
import { keep } from './memo';
import type { Prisma } from '@prisma/client';
import { blockedCompanyIds } from './blocked-accounts';
import { prisma } from './db';
import { isNotAccount } from './non-prospects';
import { getSettings } from './settings';

function hostname(value: string): string | null {
  try { return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase().replace(/\.$/, ''); }
  catch { return null; }
}

/**
 * A firm name as the internal list compares it: any alphabet, no punctuation, spaces or case, and no
 * legal suffix, so "Acumen Strategy LLC" and "Acumen Strategy Group" are both "acumenstrategy" (B170).
 */
const nameKey = (name: string) => name.normalize('NFC').toLowerCase()
  .replace(/(?<![\p{L}\p{N}])(llc|l\.l\.c\.?|inc|incorporated|ltd|limited|group|corp|corporation|co|company|lp|llp|plc|pllc|the)\.?(?![\p{L}\p{N}])/gu, ' ')
  .replace(/[^\p{L}\p{N}]/gu, '');

/**
 * The rules' own names and domains in the form they are compared in, worked out once per list rather
 * than once per company: sorting 4,700 companies ran the name expression and a URL parse for every
 * rule on every company (3 Dec 2026: most of Home's time on production). Keyed by the lists
 * themselves, which settings hands out unchanged until they are saved.
 */
const preparedRules = new WeakMap<object, { names: Set<string>; hosts: string[] }>();
function prepared(rules: { internalDomains: string[]; internalCompanyNames: string[] }) {
  let p = preparedRules.get(rules.internalCompanyNames);
  if (!p || p.hosts.length !== rules.internalDomains.length) {
    p = { names: new Set(rules.internalCompanyNames.map(nameKey).filter(Boolean)), hosts: rules.internalDomains.map(hostname).filter((h): h is string => Boolean(h)) };
    preparedRules.set(rules.internalCompanyNames, p);
  }
  return p;
}

export function isInternalCompany(company: { name: string; domain: string | null }, rules: { internalDomains: string[]; internalCompanyNames: string[] }): boolean {
  const { names, hosts } = prepared(rules);
  const firm = nameKey(company.name);
  if (firm && names.has(firm)) return true;
  const host = company.domain ? hostname(company.domain) : null;
  return Boolean(host && hosts.some((own) => host === own || host.endsWith(`.${own}`)));
}

/** Which cached companies are our own, and which are not accounts (free-mail hosts): by id, deleted ones too. */
export type CompanyKinds = { internal: Set<string>; notAccount: Set<string> };

// On globalThis, as the settings cache is: pages and actions are separate module instances.
const kept = globalThis as unknown as { __cadenceCompanyKinds?: { key: string; until: number; value: Promise<CompanyKinds> } };

/**
 * Every company sorted once, not once per query: the name and domain rules are regular expressions
 * over each of several thousand companies, and a page that asked five times (Accounts) paid for
 * five passes on the one CPU. Asked once per request (React `cache`), and worked out again only
 * when the company cache or the rules moved: every company write goes through upsertCompanyCache,
 * which stamps `syncedAt`, so the count and the newest stamp say whether anything changed. A minute
 * at most either way, for two writes inside one millisecond.
 */
export const companyKinds = cache(async (): Promise<CompanyKinds> => {
  const [{ rules }, [stamp]] = await Promise.all([
    getSettings(),
    prisma.$queryRaw<Array<{ n: number; at: Date | null }>>`SELECT count(*)::int AS n, max("syncedAt") AS at FROM "CompanyCache"`,
  ]);
  const key = JSON.stringify([stamp?.n ?? 0, stamp?.at ?? null, rules.internalDomains, rules.internalCompanyNames, rules.notAccountDomains]);
  const hit = kept.__cadenceCompanyKinds;
  if (hit && hit.key === key && hit.until > Date.now()) return hit.value;
  const value = (async () => {
    const companies = await prisma.companyCache.findMany({ select: { id: true, name: true, domain: true } });
    const kinds: CompanyKinds = { internal: new Set(), notAccount: new Set() };
    for (const c of companies) {
      if (isInternalCompany(c, rules)) kinds.internal.add(c.id);
      if (isNotAccount(c, rules)) kinds.notAccount.add(c.id);
    }
    return kinds;
  })();
  kept.__cadenceCompanyKinds = { key, until: Date.now() + 60_000, value };
  value.catch(() => { if (kept.__cadenceCompanyKinds?.value === value) kept.__cadenceCompanyKinds = undefined; });
  return value;
});

/**
 * The team's own person records, by id. Every directory query used to carry the test itself
 * (lower(email) against every colleague's address and alias, and two suffix matches per internal
 * domain) and ran it on each of thousands of rows, several queries a page. One read finds the few
 * people it matches; the queries then leave those ids out.
 */
async function teamPersonIds(): Promise<string[]> {
  const [users, settings] = await Promise.all([prisma.user.findMany({ select: { email: true, aliases: true } }), getSettings()]);
  const emails = [...new Set(users.flatMap((u) => [u.email, ...u.aliases]).filter((email) => email.includes('@')).map((email) => email.trim().toLowerCase()))];
  const domains = settings.rules.internalDomains;
  if (!emails.length && !domains.length) return [];
  // Against `emailNorm`, the address already trimmed and lower-cased on every write (and indexed):
  // the case-blind match on `email` cost 150 to 400 ms on production for 8,700 people (3 Dec 2026),
  // on every page that lists people. A row with no `emailNorm` yet is still read the old way.
  const suffixes = domains.map((d) => d.trim().toLowerCase()).filter(Boolean).flatMap((d) => [`@${d}`, `.${d}`]);
  const rows = await prisma.personCache.findMany({
    where: { OR: [
      ...(emails.length ? [{ emailNorm: { in: emails } }] : []),
      ...suffixes.map((suffix) => ({ emailNorm: { endsWith: suffix } })),
      { emailNorm: null, email: { not: null }, OR: [
        ...(emails.length ? [{ email: { in: emails, mode: 'insensitive' as const } }] : []),
        ...suffixes.map((suffix) => ({ email: { endsWith: suffix, mode: 'insensitive' as const } })),
      ] },
    ] },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** What every prospect directory leaves out: the team's own people, our own companies, free-mail "firms" and blocked accounts. */
export type DirectoryRules = { team: string[]; kinds: CompanyKinds; blocked: string[] };

/**
 * Read once per request (React `cache`), however many queries of the page need it; a caller that
 * holds it passes it on (`peopleScopeWhere(user, rules)`), so nothing is read twice outside a
 * request either.
 */
export const directoryRules = cache((): Promise<DirectoryRules> =>
  // And kept between requests (4 Dec 2026): reading them took 55 to 345 ms of every People, Accounts
  // and Home request on production. Twenty seconds fresh, renewed behind the reader after that;
  // blocking an account, saving Settings and changing a user forget them at once.
  keep('directory:rules', 20_000, 10 * 60_000, async () => {
    const [team, kinds, blocked] = await Promise.all([teamPersonIds(), companyKinds(), blockedCompanyIds()]);
    return { team, kinds, blocked };
  }));

/** The filter itself, from rules already read. A fresh object each time: callers add their own conditions to it. */
export function externalWhereFrom(rules: DirectoryRules, options: { keepBlocked?: boolean } = {}): Prisma.PersonCacheWhereInput {
  // A meeting happened whatever an admin thinks of the account since: its prospects stay findable.
  const excludedIds = [...new Set([...rules.kinds.internal, ...(options.keepBlocked ? [] : rules.blocked)])];
  return { AND: [
    ...(rules.team.length ? [{ id: { notIn: rules.team } }] : []),
    ...(excludedIds.length ? [{ OR: [{ companyId: null }, { companyId: { notIn: excludedIds } }] }] : []),
  ] };
}

/**
 * Who a prospect directory leaves out: our own team, our own organisations, and the accounts an
 * admin has blocked. Directory exclusions never remove CRM cache records needed to match mailbox
 * activity.
 */
export async function externalPeopleWhere(options: { keepBlocked?: boolean } = {}): Promise<Prisma.PersonCacheWhereInput> {
  return externalWhereFrom(await directoryRules(), options);
}
