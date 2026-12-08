/**
 * A person's name as files hold it: "Jane Doe", "Doe, Jane", "Dr. Jane A. Doe, CFP®", "JANE DOE",
 * "jane doe". Pure. Credentials after a comma and courtesy titles before the name are kept off the name.
 */

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'sir', 'dame', 'rev']);
const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);
/** Designations advisors put after their names. */
const CREDENTIALS = /^(cfp|cfa|cpa|chfc|clu|cima|cpwa|crpc|aif|caia|frm|mba|jd|phd|pfs|cfs|crps|ricp|cap|aams|cmfc|ea|cdfa|ccfc|cltc|cepa|bfa|ppc|aep|cic|crc|rma|wmcp|apma|esq|md)$/i;

const word = (w: string) => w.replace(/[.,®™]/g, '').trim();

/** Capitalise a name written all in capitals or all in lower case; leave "McDonald" and "de la Cruz" alone. */
export function tidyCase(name: string): string {
  const t = name.trim().replace(/\s+/g, ' ');
  if (!t || (t !== t.toUpperCase() && t !== t.toLowerCase())) return t;
  return t.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase());
}

/** First and last name out of one cell. */
export function splitFullName(raw: string): { firstName: string; lastName: string } {
  let t = raw.replace(/\s+/g, ' ').trim();
  if (!t) return { firstName: '', lastName: '' };
  // "Doe, Jane" (one comma, no credential after it) is last, first.
  const parts = t.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const after = parts.slice(1).join(' ').split(' ').map(word);
    if (after.every((w) => CREDENTIALS.test(w) || SUFFIXES.has(w.toLowerCase()))) t = parts[0];
    else if (parts.length === 2 && !parts[0].includes(' ')) t = `${parts[1]} ${parts[0]}`;
    else t = parts[0];
  }
  const words = t.split(' ').filter((w) => !TITLES.has(word(w).toLowerCase()) && !CREDENTIALS.test(word(w)));
  while (words.length > 1 && SUFFIXES.has(word(words[words.length - 1]).toLowerCase())) words.pop();
  if (!words.length) return { firstName: '', lastName: '' };
  if (words.length === 1) return { firstName: tidyCase(words[0]), lastName: '' };
  // Middle names and initials stay with the first name's side only when they are initials.
  const last = words[words.length - 1];
  const particles = words.length > 2 && /^(van|von|de|del|della|da|di|du|la|le|st\.?|mac|bin|al)$/i.test(words[words.length - 2]) ? [words[words.length - 2]] : [];
  const first = words.slice(0, words.length - 1 - particles.length).filter((w, i) => i === 0 || !/^[A-Z]\.?$/i.test(w)).join(' ');
  return { firstName: tidyCase(first), lastName: tidyCase([...particles, last].join(' ')) };
}

/** A name cell cleaned of titles and credentials ("Dr. Jane" is "Jane"; "Doe, CFP" is "Doe"). */
export function cleanNamePart(raw: string): string {
  const t = raw.replace(/\s+/g, ' ').trim().split(',')[0].trim();
  return tidyCase(t.split(' ').filter((w) => !TITLES.has(word(w).toLowerCase()) && !CREDENTIALS.test(word(w))).join(' '));
}
