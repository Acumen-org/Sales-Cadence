import { prisma } from '../db';
import { normalizeFirmName } from '../sandbox/normalize';

/**
 * Who a call was with, in words, wherever a waiting call is named: the notice above every page, the
 * Call button's block and the form's header. A matched call names the person. An unmatched call on a
 * line several people share (a firm's main line, B018) names the firm when they all work there
 * (owner, 8 Dec 2026: "Call with +12483480100" did not say it was Dahring Cusmano), else the number.
 */

type Candidate = { kind?: string; id?: string; name?: string };
export type PartyCall = {
  id: string;
  direction: string;
  toNumber: string | null;
  fromNumber: string | null;
  candidates?: unknown;
  person?: { firstName: string; lastName: string } | null;
  sandboxContact?: { firstName: string; lastName: string } | null;
};

const candidatesOf = (raw: unknown): Candidate[] => (Array.isArray(raw) ? (raw as Candidate[]).filter((c) => c && typeof c.id === 'string') : []);
export const otherNumber = (c: Pick<PartyCall, 'direction' | 'toNumber' | 'fromNumber'>) => (c.direction === 'INBOUND' ? c.fromNumber : c.toNumber);

/**
 * The firm each unmatched call's line belongs to, when every person it rings works at the same firm.
 * Two reads at most, for all the calls together, and none when no call is unmatched with candidates.
 */
export async function lineFirms(calls: PartyCall[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const open = calls.filter((c) => !c.person && !c.sandboxContact && candidatesOf(c.candidates).length);
  if (!open.length) return out;
  const personIds = [...new Set(open.flatMap((c) => candidatesOf(c.candidates).filter((x) => x.kind === 'person').map((x) => x.id!)))];
  const coldIds = [...new Set(open.flatMap((c) => candidatesOf(c.candidates).filter((x) => x.kind !== 'person').map((x) => x.id!)))];
  const [people, cold] = await Promise.all([
    personIds.length ? prisma.personCache.findMany({ where: { id: { in: personIds } }, select: { id: true, companyName: true } }) : [],
    coldIds.length ? prisma.sandboxContact.findMany({ where: { id: { in: coldIds } }, select: { id: true, companyName: true } }) : [],
  ]);
  const firmOf = new Map<string, string | null>([...people.map((p) => [`person:${p.id}`, p.companyName] as const), ...cold.map((c) => [`sandbox:${c.id}`, c.companyName] as const)]);
  for (const c of open) {
    const names = candidatesOf(c.candidates).map((x) => firmOf.get(`${x.kind === 'person' ? 'person' : 'sandbox'}:${x.id}`)?.trim() || null);
    if (names.some((n) => !n)) continue;
    const firms = new Set(names.map((n) => normalizeFirmName(n)));
    if (firms.size === 1) out.set(c.id, names[0]!);
  }
  return out;
}

/** "Jane Doe", "Dahring | Cusmano and Associates (firm line)", "+12483480100" or "Unknown number". */
export function partyName(c: PartyCall, firms: Map<string, string>): string {
  const who = c.person ?? c.sandboxContact;
  if (who) return `${who.firstName} ${who.lastName}`.trim() || 'Removed contact';
  const firm = firms.get(c.id);
  if (firm) return `${firm} (firm line)`;
  return otherNumber(c) ?? 'Unknown number';
}
