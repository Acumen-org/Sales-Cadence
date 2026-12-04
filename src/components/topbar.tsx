'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import clsx from 'clsx';
import { globalSearchAction, type SearchHit } from '@/lib/actions/search';
import { IconActivity, IconBell, IconBolt, IconCalendar, IconCampaigns, IconClose, IconColumns, IconCompany, IconHelp, IconHome, IconPeople, IconReports, IconSearch, IconSettings, IconTasks } from './icons';
import { findPlaces, type Place, type PlaceAccess } from '@/lib/find-places';
import { showMe, teachFor, type Teach } from './what-can-i-do';
import { Avatar } from './ui';
import { SubjectBadges } from './subject-badges';
import type { Role } from '@prisma/client';
import { NotificationsBell } from './notifications-bell';
import { Modal } from './modal';
import { useActiveSection } from './active-section';

type Props = { role: Role; unread: number; needsReview: number; timezone: string; /** Home's title: the reader's first name and today, in their time zone. */ greeting: { first: string; today: string }; /** What search may offer this reader: the sidebar's own rules. */ access: PlaceAccess };
const SECTIONS: Record<string, string> = {
  home: 'Home',
  tasks: 'Tasks',
  accounts: 'Accounts',
  people: 'People',
  meetings: 'Meetings',
  sequences: 'Sequences',
  campaigns: 'Campaigns',
  activity: 'Activity',
  reports: 'Reports',
  enrichment: 'Enrichment',
  settings: 'Settings',
  'cold-outreach': 'Cold outreach',
  tickets: 'Tickets',
  calls: 'Calls',
  'email-preferences': 'Email preferences',
};

export function TopBar({ role, unread, needsReview, timezone, greeting, access }: Props) {
  const pathname = usePathname();
  const key = pathname.split('/')[1];
  // A page of one section under another's address (a cold campaign under /campaigns) names its section.
  const section = useActiveSection();
  const title = (section ? SECTIONS[section.split('/')[1]] : null) ?? SECTIONS[key] ?? 'Cadence';
  // A campaign's own page carries its name as the heading, so there the section's name is a label.
  const Title = key === 'campaigns' && pathname.split('/').length > 2 ? 'p' : 'h1';
  const [searchOpen, setSearchOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setHelpOpen(false); setSearchOpen((value) => !value); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <>
    <header className="workspace-topbar">
      {/* Home's greeting is its title, in the same row as on every page (owner, 4 Dec 2026: no empty band above it). */}
      <div className="mr-auto flex min-w-0 items-baseline gap-4 pl-9 lg:pl-0">{key !== 'home' ? <Title className="truncate text-[22px] font-semibold leading-none tracking-[-0.04em] text-ink-900 sm:text-[28px] sm:tracking-[-0.045em]">{title}</Title> : <>
        <h1 className="truncate text-[22px] font-semibold leading-none tracking-[-0.04em] text-ink-900 sm:text-[28px] sm:tracking-[-0.045em]">Good day, {greeting.first}<span className="text-brand-500">.</span></h1>
        <span className="hidden shrink-0 items-center gap-2 text-[12px] text-ink-500 md:inline-flex"><IconCalendar size={14} />{greeting.today}</span>
      </>}</div>
      <button type="button" title="Search (Ctrl+K)" aria-label="Search" onClick={() => setSearchOpen(true)} className="flex h-10 items-center gap-2 rounded-lg bg-white px-3.5 text-[12.5px] text-ink-500 shadow-surface transition hover:text-ink-800 sm:w-[300px]"><IconSearch size={15} /><span className="hidden sm:inline">Search your workspace</span><kbd className="ml-auto hidden !bg-white sm:inline">Ctrl K</kbd></button>
      <div className="mx-1 hidden h-5 w-px bg-line sm:block" />
      <NotificationsBell unread={unread} timezone={timezone} />
      <button type="button" className="btn-ghost btn-sm" title="What can I do here?" aria-label="Help" onClick={() => setHelpOpen(true)}>Help</button>
    </header>
    {searchOpen ? <SearchDialog onClose={() => setSearchOpen(false)} access={access} /> : null}
    {helpOpen ? <HelpDialog onClose={() => setHelpOpen(false)} needsReview={needsReview} isAdmin={role === 'ADMIN'} section={key} /> : null}
  </>;
}

/** The sidebar's icon for where a place is, so a page found here looks like the way to it. */
function placeIcon(href: string) {
  const at = href.split(/[?/]/)[1];
  const Icon = { home: IconHome, tasks: IconTasks, people: IconPeople, accounts: IconCompany, enrichment: IconColumns, meetings: IconCalendar, tickets: IconHelp, campaigns: IconCampaigns, 'cold-outreach': IconBolt, activity: IconActivity, reports: IconReports, 'email-preferences': IconBell, settings: IconSettings }[at] ?? IconSearch;
  return <span aria-hidden className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-canvas text-ink-700"><Icon size={17} /></span>;
}

type Row = { key: string; title: string; sub: string | null; href: string; chip: string; place?: Place; hit?: SearchHit };

function SearchDialog({ onClose, access }: { onClose: () => void; access: PlaceAccess }) {
  const router = useRouter();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setHits([]); setActive(0); setError(null);
    if (q.trim().length < 2) { setPending(false); return; }
    setPending(true);
    const timer = setTimeout(async () => {
      try { const result = await globalSearchAction(q); if (!cancelled) setHits(result); }
      catch { if (!cancelled) setError('Search is unavailable. Please try again.'); }
      finally { if (!cancelled) setPending(false); }
    }, 180);
    return () => { clearTimeout(timer); cancelled = true; };
  }, [q]);
  const places = findPlaces(q, access, q.trim() ? 4 : 5);
  const rows: Row[] = [
    ...places.map((p) => ({ key: `place-${p.href}`, title: p.title, sub: p.sub, href: p.href, chip: p.kind, place: p })),
    ...hits.map((h) => ({ key: `${h.kind}-${h.id}`, title: h.title, sub: h.sub, href: h.href, chip: h.chip, hit: h })),
  ];
  const go = useCallback((row: Row | undefined) => { if (row) { onClose(); router.push(row.href); } }, [onClose, router]);
  const typed = q.trim().length >= 2;
  return <Modal label="Search workspace" onClose={onClose}>
    <div className="flex items-center gap-2.5 border-b border-line px-5">
      <IconSearch size={20} className="text-brand-600" />
      <input autoFocus value={q} maxLength={200} role="combobox" aria-autocomplete="list" aria-expanded={rows.length > 0} aria-controls="workspace-results" aria-activedescendant={rows[active] ? `search-hit-${active}` : undefined} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => rows.length ? (a + 1) % rows.length : 0); }
        if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => rows.length ? (a - 1 + rows.length) % rows.length : 0); }
        if (e.key === 'Enter') { e.preventDefault(); go(rows[active]); }
      }} placeholder="Search people, pages and things to do" aria-label="Search" className="!border-0 !bg-transparent !py-5 !text-[14px] !ring-0" />
      <button type="button" onClick={onClose} aria-label="Close search" className="btn-icon-ghost"><IconClose size={17} /></button>
    </div>
    <div className="max-h-[52vh] overflow-y-auto p-2 scroll-thin" aria-busy={pending}>
      {!typed ? <p className="px-3 pb-1 pt-2 text-[11.5px] font-medium text-ink-500">Try one of these, or type a name, a page or what you want to do</p> : null}
      <ul id="workspace-results" role="listbox" aria-label="Search results">{rows.map((r, i) => <li key={r.key} id={`search-hit-${i}`} role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => go(r)} className={clsx('flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3', i === active ? 'bg-brand-50' : 'hover:bg-canvas')}>
        {r.place ? placeIcon(r.href) : <Avatar name={r.title} size={34} shape={r.hit?.kind === 'person' || r.hit?.kind === 'cold' ? 'circle' : 'square'} />}<span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium text-ink-900">{r.title}</span>{r.sub ? <span className="block truncate text-[11.5px] text-ink-500">{r.sub}</span> : null}{r.hit?.badge ? <SubjectBadges badge={r.hit.badge} links={false} className="mt-1" /> : null}</span><span className="shrink-0 text-[11px] text-ink-500">{r.chip}</span>
      </li>)}</ul>
      <p role="status" className={clsx('px-4 py-6 text-center text-[13px] text-ink-500', (!typed || rows.length > 0) && !error && !(typed && pending && !rows.length) && 'sr-only')}>{error ?? (!typed ? 'Suggestions shown.' : pending ? 'Searching your workspace…' : rows.length ? `${rows.length} found.` : 'Nothing found. Try a name, an email, a page or a word like "meeting".')}</p>
    </div>
    <div className="flex gap-4 border-t border-line px-5 py-3 text-[10px] text-ink-500"><span><kbd>↑ ↓</kbd> to choose</span><span><kbd>Enter</kbd> to open</span><span className="ml-auto"><kbd>Esc</kbd> to close</span></div>
  </Modal>;
}

function HelpDialog({ onClose, needsReview, isAdmin, section }: { onClose: () => void; needsReview: number; isAdmin: boolean; section: string }) {
  const [items, setItems] = useState<Teach[] | null>(null);
  // Read once the dialog is open: what is on the page behind it right now.
  useEffect(() => { setItems(teachFor(section)); }, [section]);
  const show = (target: string) => { onClose(); window.setTimeout(() => showMe(target), 80); };
  return <Modal label="What can I do here?" onClose={onClose} className="!max-w-md">
    <div className="p-6"><div className="mb-1 flex items-center justify-between"><h2 className="text-[17px] font-semibold tracking-tight">What can I do here?</h2><button type="button" aria-label="Close help" onClick={onClose} className="btn-icon-ghost"><IconClose size={17} /></button></div>
      <p className="mb-4 text-[12px] leading-relaxed text-ink-500">Press Show me and the screen points at it.</p>
      <ul className="divide-y divide-line/70">{(items ?? []).map((t) => <li key={t.text} className="flex items-center gap-3 py-3"><span className="min-w-0 flex-1"><span className="block text-[13px] font-medium text-ink-900">{t.text}</span><span className="block text-[12px] leading-snug text-ink-500">{t.sub}</span></span><button type="button" className="btn-secondary btn-sm shrink-0" onClick={() => show(t.target)}>Show me</button></li>)}</ul>
      {section === 'tasks' ? <><h3 className="mb-3 mt-5 text-[12px] font-semibold text-ink-700">Keys for tasks</h3><p className="mb-3 text-[12px] leading-relaxed text-ink-500">They work when you are not typing in a box.</p>
      <ul className="space-y-2.5 text-[12px] text-ink-600">{[['D', 'Mark done'], ['S', 'Skip with a reason'], ['Z', 'Snooze'], ['N / P', 'Next / previous task'], ['O', 'Open in the CRM'], ['M', 'More actions'], ['1-9', 'Pick a call outcome']].map(([k, v]) => <li key={k} className="flex items-center justify-between gap-3"><span>{v}</span><kbd>{k}</kbd></li>)}</ul></> : null}
      <p className="mt-5 flex items-center justify-between gap-3 text-[12px] text-ink-600"><span>Search anything</span><kbd>Ctrl K</kbd></p>
      {isAdmin && needsReview > 0 ? <Link href="/settings?tab=activity" onClick={onClose} className="mt-5 block rounded-lg bg-white px-3 py-3 text-[12px] font-medium text-ink-900">{needsReview} event{needsReview === 1 ? ' needs' : 's need'} review</Link> : null}
    </div>
  </Modal>;
}

