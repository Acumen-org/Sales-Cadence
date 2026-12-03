'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, useTransition, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { useFlash } from '@/components/flash';
import { IconChevronRight } from '@/components/icons';
import { assignFollowUpAction, notAReplyAction } from '@/lib/actions/linkedin';

export type NeedsOwnerRow = {
  id: string;
  name: string;
  href: string | null;
  /** The whole reason in a sentence, for the row's tooltip: "Replied on 20 Nov". */
  why: string;
  /** What they sent: an email's subject, or what happened on LinkedIn. */
  what: string;
  /** How it reached us: "Email", or "LinkedIn" with the account it came to. */
  via: string;
  /** The day it came, "20 Nov". */
  when: string;
  company: string | null;
  podIds: string[];
};
type Owner = { id: string; name: string; podIds: string[] };

const SHOWN = 5;
/** Who, what they sent, when, and the three things to do with it: the same columns in the head and every row. */
const COLUMNS = 'md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_72px_264px] md:items-center md:gap-x-5';

function assign(id: string, foUserId: string | null) {
  const fd = new FormData();
  fd.set('id', id);
  if (foUserId) fd.set('foUserId', foUserId);
  return assignFollowUpAction(fd);
}

function notAReply(id: string) {
  const fd = new FormData();
  fd.set('id', id);
  return notAReplyAction(fd);
}

/** "Give to": a menu of the reps who may have them, drawn over the page so no card cuts it off. */
function GiveMenu({ row, owners, onPick, disabled }: { row: NeedsOwnerRow; owners: Owner[]; onPick: (id: string) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { const t = e.target as Node; if (!button.current?.contains(t) && !menu.current?.contains(t)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const close = () => setOpen(false);
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc); window.addEventListener('scroll', close, true); window.addEventListener('resize', close);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [open]);
  const toggle = () => {
    const r = button.current?.getBoundingClientRect();
    if (r) { const width = 220; const below = window.innerHeight - r.bottom - 12; const up = below < 200 && r.top > below; setPlace({ position: 'fixed', width, left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)), ...(up ? { bottom: window.innerHeight - r.top + 4, maxHeight: r.top - 12 } : { top: r.bottom + 4, maxHeight: below }) }); }
    setOpen((v) => !v);
  };
  return <>
    <button ref={button} type="button" className="btn-secondary btn-sm w-[92px] justify-between" aria-haspopup="menu" aria-expanded={open} aria-label={`Give ${row.name} to`} disabled={disabled} onClick={toggle}>Give to<IconChevronRight size={12} className="rotate-90 text-ink-400" /></button>
    {open && place ? createPortal(<div ref={menu} role="menu" aria-label={`Give ${row.name} to`} style={place} className="z-50 overflow-y-auto rounded-lg border border-line bg-white py-1 shadow-pop">
      {owners.map((o) => <button key={o.id} type="button" role="menuitem" className="block w-full truncate px-3.5 py-2 text-left text-[13px] text-ink-900 hover:bg-canvas" onClick={() => { setOpen(false); onPick(o.id); }}>{o.name}</button>)}
    </div>, document.body) : null}
  </>;
}

function Row({ row, owners, canTake, canGive }: { row: NeedsOwnerRow; owners: Owner[]; canTake: boolean; canGive: boolean }) {
  const [pending, start] = useTransition();
  const say = useFlash();
  const fit = owners.filter((o) => !row.podIds.length || o.podIds.some((p) => row.podIds.includes(p)));
  const run = (call: () => ReturnType<typeof assign>) => start(async () => { const r = await call(); say(r.ok ? r.message ?? 'Done.' : r.error, r.ok ? 'ok' : 'error'); });
  return <li className={clsx('space-y-2 px-5 py-3 md:space-y-0', COLUMNS, pending && 'opacity-60')} title={row.why}>
    <div className="min-w-0">
      {row.href ? <Link href={row.href} className="block truncate text-[13.5px] font-medium text-ink-900 hover:text-brand-700">{row.name}</Link> : <span className="block truncate text-[13.5px] font-medium text-ink-900">{row.name}</span>}
      {row.company ? <span className="block truncate text-[12.5px] text-ink-500">{row.company}</span> : null}
    </div>
    <div className="min-w-0">
      <span className="block truncate text-[13.5px] text-ink-800">{row.what}</span>
      <span className="block truncate text-[12.5px] text-ink-500">{row.via}<span className="md:hidden"> · {row.when}</span></span>
    </div>
    <div className="hidden text-[13px] tabular-nums text-ink-600 md:block">{row.when}</div>
    <div className="flex shrink-0 items-center gap-1.5 md:justify-end">
      {canTake ? <button type="button" className="btn-ghost btn-sm" disabled={pending} onClick={() => run(() => notAReply(row.id))}>Not a reply</button> : null}
      {canGive && fit.length ? <GiveMenu row={row} owners={fit} disabled={pending} onPick={(to) => run(() => assign(row.id, to))} /> : null}
      {canTake ? <button type="button" className="btn-secondary btn-sm w-[60px]" disabled={pending} onClick={() => run(() => assign(row.id, null))}>Take</button> : null}
    </div>
  </li>;
}

/**
 * Replies waiting for an owner (owner, 12 and 13 Nov 2026): someone with no owner answered us -
 * accepted our LinkedIn request, wrote back on LinkedIn, or replied to our email. Take them, or a pod
 * leader or an admin gives them to someone; their task is due 2 working days after the reply.
 *
 * Laid out as a list with columns (owner, 2 Dec 2026): who, what they sent, when, and the same three
 * buttons in the same place on every row. "Not a reply" closes one that is not an answer to us (a
 * machine's acknowledgement, an internal update), so the list holds only what someone should answer.
 */
export function LinkedInNeedsOwner({ rows, owners, canTake, canGive = true }: { rows: NeedsOwnerRow[]; owners: Owner[]; canTake: boolean; canGive?: boolean }) {
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, SHOWN);
  return <section className="surface overflow-hidden" aria-labelledby="li-needs-owner">
    <header className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 px-5 pb-3 pt-4">
      <h2 id="li-needs-owner" className="text-[15px] font-semibold text-ink-900">Replies waiting for an owner</h2>
      <span className="text-[14px] tabular-nums text-ink-500" aria-label={`${rows.length} waiting`}>{rows.length}</span>
      <p className="w-full text-[13px] text-ink-500 sm:ml-auto sm:w-auto">Whoever takes one gets a task to answer within 2 working days.</p>
    </header>
    <div className={clsx('hidden border-y border-line bg-[#fafbf9] px-5 py-2 text-[11.5px] font-medium text-ink-500', COLUMNS)} aria-hidden>
      <span>From</span><span>What they sent</span><span>Received</span><span />
    </div>
    <ul className="divide-y divide-line border-t border-line md:border-t-0">{shown.map((r) => <Row key={r.id} row={r} owners={owners} canTake={canTake} canGive={canGive} />)}</ul>
    {rows.length > SHOWN ? <button type="button" onClick={() => setAll(!all)} className="block w-full border-t border-line px-5 py-2.5 text-left text-[13px] font-medium text-brand-700 hover:bg-canvas">
      {all ? 'Show fewer' : `Show all ${rows.length}`}
    </button> : null}
  </section>;
}
