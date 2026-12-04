'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { createContext, useContext, useEffect, useState, useTransition, type MouseEvent, type ReactNode } from 'react';
import { CadenceLoader } from '@/components/cadence-loader';

/*
 * Reports answers a click at once (owner, 4 Dec 2026: "every single button and thing in reports
 * section is slow or does not load properly"). A tab, a period, a filter or a link inside a report
 * changes only the address's query, so the sidebar's cover never sees it, and the page used to stay
 * exactly as it was until the server had read the new figures: on production 0.3 to 3 s, longer
 * after a quiet spell. Now the choice shows as made the moment it is clicked, and the report under
 * it dims with Cadence's mark over it until the new one is in.
 *
 * A transition around the router's push, not a Suspense boundary: boundaries made filters on Tasks,
 * People and Accounts sometimes never land (opening-page.tsx, 3 Dec 2026). This adds nothing to what
 * the server streams; it only knows that a push is under way.
 */

type Nav = { pending: boolean; target: string | null; go: (href: string, opts?: { scroll?: boolean }) => void };
const ReportNavContext = createContext<Nav>({ pending: false, target: null, go: () => {} });
export const useReportNav = () => useContext(ReportNavContext);

/**
 * A click made while another is still being read builds on it: what the earlier click changed is kept
 * unless this one changes the same thing (a period, then an outreach, gives both). Links are drawn
 * from the page on screen, which does not know yet of the click in flight.
 */
export function mergePending(href: string, pendingHref: string | null, shownSearch: string): string {
  if (!pendingHref) return href;
  const shown = new URLSearchParams(shownSearch);
  const pending = queryOf(pendingHref);
  const next = queryOf(href);
  const keys = new Set([...shown.keys(), ...pending.keys()]);
  for (const k of keys) {
    if (next.get(k) !== shown.get(k)) continue; // this click sets it
    const p = pending.get(k);
    if (p === shown.get(k)) continue;
    if (p === null) next.delete(k);
    else next.set(k, p);
  }
  return `/reports?${next.toString()}`;
}

export function ReportNavigation({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [target, setTarget] = useState<string | null>(null);
  const go = (href: string, opts: { scroll?: boolean } = {}) => {
    const to = mergePending(href, pending ? target : null, window.location.search);
    setTarget(to);
    start(() => router.push(to, { scroll: opts.scroll ?? false }));
  };
  return <ReportNavContext.Provider value={{ pending, target: pending ? target : null, go }}>{children}</ReportNavContext.Provider>;
}

/** The query of an address, as a map, so two addresses can be compared on one key. */
export const queryOf = (href: string) => new URLSearchParams(href.includes('?') ? href.slice(href.indexOf('?') + 1) : '');

/**
 * A link inside Reports. To another Reports view it goes through the transition (plain clicks only:
 * a new tab or window opens as any link does); anywhere else it is an ordinary link, not prefetched.
 */
export function ReportLink({ href, className, title, children, scroll, current, ...rest }: { href: string; className?: string; title?: string; children: ReactNode; scroll?: boolean; current?: boolean; 'aria-current'?: 'page' | 'true' }) {
  const { go } = useReportNav();
  if (!href.startsWith('/reports?') && href !== '/reports') return <Link href={href} prefetch={false} className={className} title={title}>{children}</Link>;
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(href, { scroll });
  };
  return <a href={href} onClick={onClick} className={className} title={title} aria-current={rest['aria-current'] ?? (current ? 'true' : undefined)}>{children}</a>;
}

/** The tabs, the one clicked shown as open at once. */
export function ReportTabs({ tabs, current }: { tabs: { key: string; label: string; href: string }[]; current: string }) {
  const { target } = useReportNav();
  const opening = target ? tabs.find((t) => (queryOf(t.href).get('tab') ?? 'overview') === (queryOf(target).get('tab') ?? 'overview'))?.key : undefined;
  const shown = opening ?? current;
  return (
    <div className="overflow-x-auto px-3 pb-3 pt-1 scroll-thin sm:px-5">
      <div className="inline-flex gap-1 rounded-[14px] bg-[#eceeea] p-1">
        {tabs.map((t) => (
          <ReportLink
            key={t.key}
            href={t.href}
            scroll
            aria-current={t.key === shown ? 'page' : undefined}
            className={clsx('flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] px-3.5 py-2 text-[13px] font-medium transition-colors', t.key === shown ? 'bg-white text-ink-900 shadow-[0_1px_2px_rgba(25,43,41,0.12)]' : 'text-ink-600 hover:text-ink-900')}
          >
            {t.label}
          </ReportLink>
        ))}
      </div>
    </div>
  );
}

/** The report itself: dimmed, with Cadence's mark over it, while the next one is being read. */
export function ReportBody({ children }: { children: ReactNode }) {
  const { pending } = useReportNav();
  return (
    <div className="relative" aria-busy={pending || undefined}>
      <div className={clsx(pending ? 'opacity-40 [transition:opacity_.2s_ease_.12s]' : 'opacity-100 [transition:opacity_.12s_ease]')}>{children}</div>
      {pending ? (
        <div className="pointer-events-none absolute inset-0 z-20">
          <div className="sticky top-[30vh]"><CadenceLoader label="Loading report…" className="!min-h-0 py-6" /></div>
        </div>
      ) : null}
    </div>
  );
}

/** A select's value follows the page, and shows the choice just made while the page catches up. */
export function useShownValue(value: string): [string, (v: string) => void] {
  const [shown, setShown] = useState(value);
  useEffect(() => setShown(value), [value]);
  return [shown, setShown];
}
