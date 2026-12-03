'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { ListSkeleton, TasksSkeleton } from './skeletons';

/*
 * A click on a section answers at once. The sidebar link knows the moment its page starts opening
 * (useLinkStatus); it says so here, and the page area shows the destination's shape over the page
 * being left until the new one arrives.
 *
 * This is deliberately not a Suspense boundary. Boundaries around Tasks, People and Accounts made the
 * address change at once, but paging, sorting and filters on those pages then sometimes never
 * landed: the click fetched the rows and the page stayed as it was, on a different page from one
 * build to the next (3 December 2026; the Activity page's note describes the same family of hang).
 * A cover drawn by the link's own pending state cannot do that: it adds nothing to what the server
 * streams or to what hydrates.
 */
let opening: string | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/**
 * How long a page may take before its shape is shown. On production a page the browser already
 * holds changes the address 130-210 ms after the click, and the quickest page that is fetched takes
 * about 430 ms (measured 2 December 2026): between the two, so only a page being fetched is covered.
 */
const SHOW_AFTER_MS = 250;

/** Called by a sidebar link: its section is opening (or no longer is). */
export function useOpeningMark(href: string, pending: boolean) {
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => { opening = href; emit(); }, SHOW_AFTER_MS);
    return () => {
      clearTimeout(timer);
      if (opening === href) { opening = null; emit(); }
    };
  }, [href, pending]);
}

/**
 * Only the sections whose shape is known here. Home and Activity show their own the moment their
 * address changes (their own boundaries); the others keep the sidebar's pulse rather than be given
 * a shape that is not theirs.
 */
function shapeOf(href: string) {
  if (href === '/tasks') return <div className="space-y-4 pb-8 pt-2"><TasksSkeleton /></div>;
  if (href === '/people') return <div className="space-y-3 pb-8 pt-2"><ListSkeleton /></div>;
  if (href === '/accounts') return <div className="space-y-5 pb-8 pt-2"><ListSkeleton tiles={5} gap="space-y-5" /></div>;
  return null;
}

/** Inside the page area: the opening section's shape, over the page being left. Nothing when nothing is opening. */
export function OpeningPage() {
  const href = useSyncExternalStore(subscribe, () => opening, () => null);
  const shape = href ? shapeOf(href) : null;
  if (!shape) return null;
  // Above anything a page raises (menus and sticky bars stop at z-30); the toasts (z-40 and up) stay on top.
  return <div className="absolute inset-0 z-[35] bg-canvas"><div className="sticky top-[var(--frame-gap)]">{shape}</div></div>;
}
