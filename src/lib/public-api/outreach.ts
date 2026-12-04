import { prisma } from '../db';
import { personKeyOf, sentRows, type Period } from '../outreach/metrics';

/**
 * Outreach done per person for one pod in a period, for the read API (`GET /api/v1/reports/outreach`;
 * owner, 4 Dec 2026: the Sales Portal's MSR and SSR show each prospect's outreach by tier).
 *
 * It is counted by the one "sent" rule and nothing else (metrics.ts `sentRows`): a step done, a next
 * step done (a meeting is not outreach) and an outbound call that closed no step, each once, All
 * outreach, credited to the pod as Reports credits it. So a pod's `sent` added up here is the `sent`
 * Reports shows for that pod and period, and nobody sees two numbers.
 *
 * One line per person (PLAN 6, "1 in both"): a cold contact and the CRM person it is are one, under
 * the CRM person. A call matched to nobody is nobody's and is left out (Reports' totals still count it).
 */
export type PersonOutreach = {
  /** The CRM (Twenty) person id; null for a cold contact with no CRM person. */
  personId: string | null;
  /** The cold contact's id, when the line is a cold contact with no CRM person. */
  coldContactId: string | null;
  name: string;
  company: string | null;
  /** The CRM tier (LEVEL_1 is the best); null for a cold contact or a person with none. */
  tier: string | null;
  emails: number;
  calls: number;
  linkedin: number;
  /** emails + calls + linkedin: how many times they were contacted. */
  sent: number;
  /** The last of them. */
  lastAt: Date;
  /** The reps the outreach is credited to. Their email is how another tool knows who they are. */
  reps: { id: string; name: string; email: string }[];
};

export async function outreachByPerson(podId: string, period: Period): Promise<PersonOutreach[]> {
  const rows = (await sentRows('all', period)).filter((r) => r.pod === podId);
  const keyOf = await personKeyOf(rows);
  type Sum = { emails: number; calls: number; linkedin: number; lastAt: Date; reps: Set<string> };
  const sums = new Map<string, Sum>();
  for (const r of rows) {
    const key = keyOf(r);
    if (!key) continue;
    const s = sums.get(key) ?? { emails: 0, calls: 0, linkedin: 0, lastAt: r.at, reps: new Set<string>() };
    if (r.channel === 'EMAIL') s.emails++;
    else if (r.channel === 'CALL') s.calls++;
    else s.linkedin++;
    if (r.at > s.lastAt) s.lastAt = r.at;
    if (r.rep) s.reps.add(r.rep);
    sums.set(key, s);
  }
  const ids = (prefix: string) => [...sums.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(2));
  const repIds = [...new Set([...sums.values()].flatMap((s) => [...s.reps]))];
  const [people, cold, users] = await Promise.all([
    prisma.personCache.findMany({ where: { id: { in: ids('p:') } }, select: { id: true, firstName: true, lastName: true, companyName: true, tier: true } }),
    prisma.sandboxContact.findMany({ where: { id: { in: ids('c:') } }, select: { id: true, firstName: true, lastName: true, companyName: true } }),
    prisma.user.findMany({ where: { id: { in: repIds } }, select: { id: true, name: true, email: true } }),
  ]);
  const personOf = new Map(people.map((p) => [p.id, p]));
  const coldOf = new Map(cold.map((c) => [c.id, c]));
  const userOf = new Map(users.map((u) => [u.id, u]));
  const nameOf = (x: { firstName: string; lastName: string } | undefined) => (x ? `${x.firstName} ${x.lastName}`.trim() : '');
  const out = [...sums].map(([key, s]): PersonOutreach => {
    const id = key.slice(2);
    const person = key.startsWith('p:') ? personOf.get(id) : undefined;
    const contact = key.startsWith('c:') ? coldOf.get(id) : undefined;
    return {
      personId: key.startsWith('p:') ? id : null,
      coldContactId: key.startsWith('c:') ? id : null,
      name: nameOf(person ?? contact),
      company: (person ?? contact)?.companyName ?? null,
      tier: person?.tier ?? null,
      emails: s.emails,
      calls: s.calls,
      linkedin: s.linkedin,
      sent: s.emails + s.calls + s.linkedin,
      lastAt: s.lastAt,
      reps: [...s.reps].flatMap((r) => (userOf.has(r) ? [userOf.get(r)!] : [])).sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
  return out.sort((a, b) => b.sent - a.sent || a.name.localeCompare(b.name) || (a.personId ?? a.coldContactId ?? '').localeCompare(b.personId ?? b.coldContactId ?? ''));
}
