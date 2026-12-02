'use client';

import { useEffect, useState } from 'react';

/** A section's title as a reader would say it: without a count that trails it. */
const titleOf = (el: Element) => (el.textContent ?? '').replace(/\s+\d+$/, '').trim();

/**
 * The sections of the Settings page that is open, as links that scroll to them. Read from the page
 * itself (each card's title), so it never falls behind what the page shows, including the parts that
 * arrive after the page opens. Nothing is shown for a page with fewer than three sections.
 */
export function OnThisPage({ containerId }: { containerId: string }) {
  const [titles, setTitles] = useState<string[]>([]);
  useEffect(() => {
    const root = document.getElementById(containerId);
    if (!root) return;
    const read = () => {
      const next = [...root.querySelectorAll('.card-title')].map(titleOf);
      setTitles((prev) => (prev.length === next.length && prev.every((t, i) => t === next[i]) ? prev : next));
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [containerId]);
  if (titles.filter(Boolean).length < 3) return null;
  const go = (index: number) => document.getElementById(containerId)?.querySelectorAll('.card-title')[index]?.closest('section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return (
    <nav aria-label="On this page" className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px]">
      <span className="text-ink-400">On this page</span>
      {titles.map((title, index) => (title ? <button key={`${title}-${index}`} type="button" onClick={() => go(index)} className="text-ink-600 hover:text-brand-700 hover:underline">{title}</button> : null))}
    </nav>
  );
}
