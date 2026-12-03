'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/*
 * The small "i" beside anything that needs a word (owner, 3 December 2026: "we can and should add a
 * {i} button near things that can give explanation ... dumb it down").
 *
 * One or two short sentences in plain words: what it is, then what to do. It opens on a press, not
 * on hover, so it works on a phone and stays open while it is read. It is drawn at the top of the
 * page (a portal, placed from the button's own position), so a table that scrolls sideways or a
 * card with clipped corners cannot cut it off. Escape, a press anywhere else, or "Got it" closes it.
 */
export function InfoTip({ title, children, action }: { /** What is being explained, as it is written on the screen. */ title: string; children: ReactNode; /** One more thing to do from here, where there is one. */ action?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  // Inside an open dialog the card has to live in it: a modal dialog's top layer covers the page.
  const [home, setHome] = useState<Element | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useCallback(() => { setOpen(false); setPlace(null); }, []);

  // Under the button, kept inside the window; above it when there is no room below.
  useLayoutEffect(() => {
    if (!open || !button.current || !card.current) return;
    const b = button.current.getBoundingClientRect();
    const c = card.current.getBoundingClientRect();
    const left = Math.max(12, Math.min(b.left + b.width / 2 - 28, window.innerWidth - c.width - 12));
    const below = b.bottom + 8;
    setPlace({ top: below + c.height > window.innerHeight - 12 && b.top - 8 - c.height > 12 ? b.top - 8 - c.height : below, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); button.current?.focus(); } };
    const onDown = (e: PointerEvent) => { const t = e.target; if (!(t instanceof Node) || (!card.current?.contains(t) && !button.current?.contains(t))) close(); };
    // The card is placed once; a scroll or a resize would leave it behind, so either closes it.
    const onMove = (e: Event) => { if (!(e.target instanceof Node && card.current?.contains(e.target))) close(); };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, close]);

  return <>
    <button ref={button} type="button" className="info-tip" aria-label={`What is ${title}?`} aria-expanded={open} aria-controls={open ? id : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (open) close(); else { setHome(e.currentTarget.closest('dialog') ?? document.body); setOpen(true); } }}>i</button>
    {open && home ? createPortal(
      <div ref={card} id={id} role="dialog" aria-label={title} className="info-tip-card" style={place ? { top: place.top, left: place.left } : { top: 0, left: 0, visibility: 'hidden' }}>
        <p className="text-[13px] font-semibold text-ink-900">{title}</p>
        <div className="mt-1 text-[12.5px] font-normal leading-relaxed text-ink-600">{children}</div>
        <div className="mt-3 flex flex-wrap items-center gap-2"><button type="button" className="btn-secondary btn-sm" onClick={() => { close(); button.current?.focus(); }}>Got it</button>{action}</div>
      </div>,
      home,
    ) : null}
  </>;
}

/** The key that does what this button does, printed on it. Unseen by a screen reader, so the button keeps its name. */
export function Key({ children }: { children: ReactNode }) {
  return <kbd aria-hidden className="keycap">{children}</kbd>;
}
