import clsx from 'clsx';
import type { ReactNode } from 'react';

/*
 * The wait, in Cadence's own mark (owner, 3 December 2026: "the cadence logo to show up when the
 * page is loading instead of showing blank page"). The line draws itself and the two beats land,
 * over and over for as long as the wait lasts.
 *
 * All of it is CSS (globals.css, "the wait"), so it runs in the page the server sends, before any
 * script has loaded. It fades in after a tenth of a second: a wait shorter than that shows nothing,
 * so a quick page does not flash a logo. It never holds a page back: whatever was being waited for
 * replaces it the moment it is ready.
 */
export function CadenceLoader({ label = 'Loading workspace…', className }: { /** Read by a screen reader, and waited on by the browser tests; null where a shape beside it already says it. */ label?: string | null; className?: string }) {
  return (
    <div aria-busy="true" className={clsx('cadence-loader', className)}>
      {label ? <span className="sr-only">{label}</span> : null}
      <span aria-hidden className="cadence-loader-mark">
        <svg width="34" height="34" viewBox="0 0 28 28" fill="none"><path d="M5 18V12a4 4 0 0 1 8 0v4a4 4 0 0 0 8 0V9" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" /><circle cx="5" cy="22" r="1.8" fill="currentColor" /><circle cx="21" cy="5" r="1.8" fill="currentColor" /></svg>
      </span>
      <span aria-hidden className="cadence-loader-word">cadence<i>.</i></span>
    </div>
  );
}

/**
 * The logo first, then the page's own shape if the wait goes on: the logo says "this is Cadence",
 * the shape says "this is nearly here". The hand-over is timed in CSS from the moment this is drawn.
 */
export function LogoThenShape({ children, fullLoadOnly }: { children: ReactNode; /** The logo comes first only until the app is up in this tab; after that the shape is drawn at once. */ fullLoadOnly?: boolean }) {
  return (
    <div className={clsx('logo-then', fullLoadOnly && 'logo-then-full-load')}>
      <div className="logo-then-logo"><CadenceLoader label={null} /></div>
      <div className="logo-then-shape">{children}</div>
    </div>
  );
}

/**
 * The app is up in this tab: called from an effect once the first page has woken. From then on a
 * `fullLoadOnly` wait draws its shape at once. A mark on the document, not state, so the server's
 * page and the browser's first pass always draw the same thing.
 */
export function markAppUp() {
  document.documentElement.dataset.up = '1';
}
