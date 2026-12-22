/**
 * The part of a meeting link that names the meeting: host and path, without the ?authuser=1 or
 * tracking a browser adds. "meet.google.com/abc-defg-hij" whatever was around it.
 */
export function linkKey(url: string): string | null {
  try {
    const u = new URL(url.trim());
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* keep it as written */ }
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^[a-z0-9-]+\.zoom\.us$/, 'zoom.us');
    return `${host}${path.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return null;
  }
}

/** The parts of a link that name one file where the path alone does not (a player page, a watch page). */
const NAMING_PARAMS = ['id', 'v', 'uniqueid', 'sourcedoc'];

/**
 * Two links to the same recording: the same host and path, and the same file named after the "?".
 * Every SharePoint recording of one person plays through the same stream.aspx page, so the path
 * alone would make all of their recordings one.
 */
export function sameRecording(a: string, b: string): boolean {
  const ka = linkKey(a), kb = linkKey(b);
  if (!ka || ka !== kb) return false;
  const params = (raw: string) => { const q = new URL(raw.trim()).searchParams; const lower = new Map([...q.entries()].map(([k, v]) => [k.toLowerCase(), v.toLowerCase()])); return NAMING_PARAMS.map((k) => lower.get(k) ?? '').join('|'); };
  try { return params(a) === params(b); } catch { return false; }
}

/**
 * What to search the stored links for: the link's longest run of letters and digits (a Meet code,
 * a Zoom number, a Teams meeting id), which reads the same whether the link was stored encoded or not.
 */
export function linkNeedle(url: string): string | null {
  const key = linkKey(url);
  if (!key) return null;
  const longest = (s: string) => (s.toLowerCase().match(/[a-z0-9_-]{6,}/g) ?? []).sort((a, b) => b.length - a.length)[0] ?? null;
  // A link that names its file after the "?" is searched by the file: one person's SharePoint
  // recordings share the whole path, so the path's longest run is their folder, which finds all of
  // them. Letters, digits, "_" and "-" are never percent-encoded, so the run reads the same in a link
  // stored encoded or not.
  let named: string | null = null;
  try {
    for (const [k, v] of new URL(url.trim()).searchParams) {
      if (!NAMING_PARAMS.includes(k.toLowerCase())) continue;
      const run = longest(v);
      if (run && (!named || run.length > named.length)) named = run;
    }
  } catch { /* the path below */ }
  return named ?? longest(key.slice(key.indexOf('/')));
}
