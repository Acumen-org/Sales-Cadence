import { normalizeFirmName } from '../sandbox/normalize';
import type { ImportRow, OwnerChoice, OwnerMethod } from './types';

/** The firm a row belongs to, for keeping a firm's people with one FO: its name, else its website. */
export const firmKey = (r: Pick<ImportRow, 'companyName' | 'companyWebsite'>) => normalizeFirmName(r.companyName) || (r.companyWebsite ? r.companyWebsite.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').split('/')[0] : '');

/**
 * Who owns each new contact when the importer shares them out (owner, 8 Dec 2026: "FOs from their pod
 * ... equally owning the split, or not equal but some system to do it at scale, not manually select").
 * Pure: the window shows the split as it will be, and the server works it out again at confirm.
 *
 *   even      the same number each, give or take one;
 *   lightest  whoever owns the fewest active cold contacts now gets more, so everyone ends up close;
 *   numbers   the number the importer typed for each (they must add up to the total).
 *
 * People at the same firm stay with one FO when `keepFirms` (the default): biggest firms first, each to
 * whoever has the most room left. A firm too big for anyone's share is split, never refused.
 */

export type SplitRow = { key: string; firm: string };

/** How many each FO gets, in the order given; the extra one of an uneven split goes to the lightest first. */
export function targets(total: number, fos: OwnerChoice[], method: OwnerMethod, numbers: Record<string, number> = {}): Map<string, number> {
  const out = new Map<string, number>();
  if (!fos.length) return out;
  if (method === 'numbers') {
    for (const f of fos) out.set(f.id, Math.max(0, Math.floor(numbers[f.id] ?? 0)));
    return out;
  }
  if (method === 'even') {
    const base = Math.floor(total / fos.length);
    let extra = total - base * fos.length;
    for (const f of [...fos].sort((a, b) => a.load - b.load || a.name.localeCompare(b.name))) { out.set(f.id, base + (extra > 0 ? 1 : 0)); extra--; }
    return out;
  }
  // lightest: fill everyone up to the same level, one at a time from the lowest.
  const level = new Map(fos.map((f) => [f.id, f.load]));
  for (const f of fos) out.set(f.id, 0);
  for (let i = 0; i < total; i++) {
    const next = [...fos].sort((a, b) => level.get(a.id)! - level.get(b.id)! || out.get(a.id)! - out.get(b.id)! || a.name.localeCompare(b.name))[0];
    level.set(next.id, level.get(next.id)! + 1);
    out.set(next.id, out.get(next.id)! + 1);
  }
  return out;
}

/** The owner of each row, by key. Rows are dealt out by firm when `keepFirms`, else one by one. */
export function splitOwners(rows: SplitRow[], fos: OwnerChoice[], method: OwnerMethod, opts: { numbers?: Record<string, number>; keepFirms: boolean }): Map<string, string> {
  const owners = new Map<string, string>();
  if (!fos.length || !rows.length) return owners;
  const want = targets(rows.length, fos, method, opts.numbers);
  const groups = new Map<string, string[]>();
  rows.forEach((r, i) => {
    const firm = opts.keepFirms && r.firm ? `firm:${r.firm}` : `row:${i}`;
    groups.set(firm, [...(groups.get(firm) ?? []), r.key]);
  });
  const room = new Map(fos.map((f) => [f.id, want.get(f.id) ?? 0]));
  const order = [...groups.values()].sort((a, b) => b.length - a.length);
  const mostRoom = () => [...fos].sort((a, b) => room.get(b.id)! - room.get(a.id)! || a.name.localeCompare(b.name))[0];
  for (const keys of order) {
    const best = mostRoom();
    if (room.get(best.id)! >= keys.length || keys.length === 1) {
      for (const k of keys) owners.set(k, best.id);
      room.set(best.id, room.get(best.id)! - keys.length);
      continue;
    }
    // Bigger than anyone's room: split it, as little as possible.
    for (const k of keys) { const f = mostRoom(); owners.set(k, f.id); room.set(f.id, room.get(f.id)! - 1); }
  }
  return owners;
}

/** "Alisa 20 · Karson 19" from a split, in the FOs' order. */
export function splitCounts(owners: Map<string, string>, fos: OwnerChoice[]): { id: string; name: string; count: number }[] {
  const n = new Map<string, number>();
  for (const id of owners.values()) n.set(id, (n.get(id) ?? 0) + 1);
  return fos.map((f) => ({ id: f.id, name: f.name, count: n.get(f.id) ?? 0 }));
}
