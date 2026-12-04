/**
 * A value kept for a few seconds inside one server process. For option lists and other things
 * that change rarely and are read on every render; never for a number the page shows.
 */
// On globalThis, as the settings cache is: a page and the action that changes what it shows are
// separate module instances, and a forget in one has to reach the copy the other reads.
type Kept = Map<string, { at: number; value: unknown; loading: Promise<unknown> | null }>;
const shared = globalThis as unknown as { __cadenceKept?: Kept; __cadenceKeptForgets?: number };
const kept: Kept = (shared.__cadenceKept ??= new Map());
const store = new Map<string, { until: number; value: Promise<unknown> }>();

export function memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.until > now) return hit.value as Promise<T>;
  const value = load().catch((error) => { store.delete(key); throw error; });
  store.set(key, { until: now + ttlMs, value });
  return value;
}

export function forgetMemo(prefix?: string) {
  for (const key of [...store.keys()]) if (!prefix || key.startsWith(prefix)) store.delete(key);
  shared.__cadenceKeptForgets = (shared.__cadenceKeptForgets ?? 0) + 1;
  for (const key of [...kept.keys()]) if (!prefix || key.startsWith(prefix)) kept.delete(key);
}



/**
 * A value that is served at once and renewed behind the reader (4 Dec 2026). Younger than
 * `freshMs` it is simply returned; older, it is still returned and a new one is fetched for the
 * next reader; older than `maxMs`, or never read, the reader waits for it. For things every page
 * needs and that change a few times a day (the directory's rules, option lists): on production
 * reading them cost 0.1 to 0.7 s of every People and Accounts click. A write that changes one
 * calls `forgetMemo` with its prefix, so the writer's own next page is exact. Tests always read.
 */
export function keep<T>(key: string, freshMs: number, maxMs: number, load: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'test') return load();
  const now = Date.now();
  const hit = kept.get(key);
  const renew = () => {
    // A read that began before a forget must not put the old answer back after it.
    const began = shared.__cadenceKeptForgets ?? 0;
    const loading = load().then((value) => { if ((shared.__cadenceKeptForgets ?? 0) === began) kept.set(key, { at: Date.now(), value, loading: null }); else if (kept.get(key)?.loading === loading) kept.delete(key); return value; }, (error) => { const cur = kept.get(key); if (cur) cur.loading = null; throw error; });
    return loading;
  };
  if (!hit) {
    const loading = renew();
    kept.set(key, { at: 0, value: undefined, loading });
    loading.catch(() => { if (kept.get(key)?.at === 0) kept.delete(key); });
    return loading;
  }
  if (hit.at === 0 || now - hit.at > maxMs) return (hit.loading ?? (hit.loading = renew())) as Promise<T>;
  if (now - hit.at > freshMs && !hit.loading) { hit.loading = renew(); hit.loading.catch(() => undefined); }
  return Promise.resolve(hit.value as T);
}
