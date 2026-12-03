import clsx from 'clsx';
import type { ReactNode } from 'react';

/*
 * What a page shows the moment its link is clicked, while its reads run: the page's own shape in
 * quiet grey, so nothing jumps when the content lands. The page area shows it over the page being
 * left as soon as a sidebar link starts opening (opening-page.tsx), PageFrame shows the same picture
 * as its placeholder while the page mounts, and Home's own Suspense boundary uses its as its fallback.
 *
 * Shapes only: no words, no figures and no column that claims to be a real one, so a redesign of a
 * page's table does not have to be copied here.
 */

/** One grey bar. Width and height come from the caller, as Tailwind classes. */
function Bone({ className }: { className?: string }) {
  return <span aria-hidden className={clsx('block rounded-md bg-line', className)} />;
}

/**
 * The whole placeholder, pulsing gently as one piece. It carries the words the plain placeholder
 * shows ("Loading workspace…"), unseen: a screen reader reads them, and the browser tests that wait
 * for a page by waiting for those words to go keep waiting for the content, not the skeleton. No
 * `status` role: the flash messages are the page's status, and a test or a reader asks for one.
 */
function Waiting({ children, className }: { children: ReactNode; className?: string }) {
  return <div aria-busy="true" className={clsx('animate-pulse', className)}><span className="sr-only">Loading workspace…</span>{children}</div>;
}

/** A surface holding a header line and some rows: any list or table. */
function RowsSkeleton({ rows = 8, header = true, toolbar = false, className }: { rows?: number; header?: boolean; toolbar?: boolean; className?: string }) {
  return (
    <div className={clsx('surface overflow-hidden', className)}>
      {header ? <div className="flex items-center justify-between gap-3 px-5 py-5"><Bone className="h-5 w-36" /><Bone className="h-5 w-20" /></div> : null}
      {toolbar ? <div className="flex flex-wrap items-center gap-2 px-4 pb-3">{['w-56', 'w-24', 'w-24', 'w-28', 'w-24'].map((w, i) => <Bone key={i} className={clsx('h-9', w)} />)}</div> : null}
      <div className="border-t border-line/70">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-3 border-b border-line/70 px-5 py-3 last:border-b-0">
            <Bone className="h-8 w-8 shrink-0" />
            <Bone className={clsx('h-4', i % 3 === 0 ? 'w-44' : i % 3 === 1 ? 'w-56' : 'w-36')} />
            <Bone className="ml-auto hidden h-4 w-24 sm:block" />
            <Bone className="hidden h-4 w-16 md:block" />
            <Bone className="hidden h-4 w-20 lg:block" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** A figure tile: label, number, one line under it. */
function TileSkeleton({ hint = true }: { hint?: boolean }) {
  return <div className="surface px-5 py-5"><Bone className="h-3.5 w-24" /><Bone className="mt-4 h-8 w-14" />{hint ? <Bone className="mt-3 h-3 w-28" /> : null}</div>;
}

/** Home: the greeting, four tiles, the focus panel beside Up next, and the team's table. */
export function HomeSkeleton() {
  return (
    <Waiting className="space-y-5 pb-8 pt-7">
      <div className="flex flex-wrap items-center justify-between gap-3"><Bone className="h-9 w-64" /><Bone className="h-4 w-40" /></div>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <TileSkeleton key={i} />)}</div>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.5fr)_minmax(300px,1fr)]">
        <div className="surface overflow-hidden">
          <div className="space-y-4 bg-canvas px-6 py-6"><Bone className="h-11 w-56" /><Bone className="h-3.5 w-64" /><Bone className="h-10 w-40" /></div>
          <div className="grid grid-cols-3 divide-x divide-line">{[0, 1, 2].map((i) => <div key={i} className="px-3 py-4 sm:px-5"><Bone className="h-3.5 w-20" /><Bone className="mt-2 h-7 w-12" /></div>)}</div>
        </div>
        <RowsSkeleton rows={4} />
      </div>
      <RowsSkeleton rows={5} />
    </Waiting>
  );
}

/** The inside of a directory page: optional figure tiles, then a surface with its toolbar and rows. */
export function ListSkeleton({ tiles = 0, rows = 10, gap = 'space-y-3' }: { tiles?: number; rows?: number; gap?: string }) {
  return (
    <Waiting className={gap}>
      {tiles ? <div className={clsx('grid grid-cols-2 gap-3', tiles >= 5 ? 'xl:grid-cols-5' : 'xl:grid-cols-4')}>{Array.from({ length: tiles }, (_, i) => <TileSkeleton key={i} hint={false} />)}</div> : null}
      <RowsSkeleton rows={rows} toolbar />
    </Waiting>
  );
}

/** Meetings: the month's best, the scoreboard, then the list. */
export function MeetingsSkeleton() {
  return (
    <Waiting className="space-y-3">
      <Bone className="h-[84px] w-full !rounded-[22px]" />
      <div className="surface grid gap-6 px-5 py-5 md:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="space-y-3"><Bone className="h-3.5 w-28" /><Bone className="h-8 w-24" /><Bone className="h-2.5 w-full" /><Bone className="h-3 w-36" /></div>)}</div>
      <RowsSkeleton rows={6} toolbar />
    </Waiting>
  );
}

/** Reports: the filters, two rows of figures, then the charts. */
export function ReportsSkeleton() {
  return (
    <Waiting className="space-y-5">
      <div className="surface flex flex-wrap items-center gap-2 px-5 py-5">{['w-64', 'w-72', 'w-32', 'w-32', 'w-28'].map((w, i) => <Bone key={i} className={clsx('h-9', w)} />)}</div>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <TileSkeleton key={i} />)}</div>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.6fr)_minmax(280px,1fr)]"><div className="surface h-72" /><div className="surface h-72" /></div>
    </Waiting>
  );
}

/** Settings: the list of pages down the side, and the page beside it. */
export function SettingsSkeleton() {
  return (
    <Waiting className="grid items-start gap-5 lg:grid-cols-[212px_minmax(0,1fr)]">
      <div className="surface space-y-3 p-4">{['w-16', 'w-28', 'w-20', 'w-12', 'w-24', 'w-32', 'w-28', 'w-20', 'w-24', 'w-28'].map((w, i) => <Bone key={i} className={clsx('h-3.5', w)} />)}</div>
      <div className="space-y-3"><Bone className="h-6 w-48" /><Bone className="h-3.5 w-80 max-w-full" /><RowsSkeleton rows={7} /></div>
    </Waiting>
  );
}

/** The inside of Tasks: the tab bar with its filters, the list on the left, the open task beside it. */
export function TasksSkeleton() {
  return (
    <Waiting className="space-y-4">
      <div className="surface overflow-hidden">
        <div className="flex flex-wrap items-center gap-6 px-5 py-4">{['w-16', 'w-20', 'w-24', 'w-14'].map((w, i) => <Bone key={i} className={clsx('h-5', w)} />)}</div>
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">{['w-20', 'w-16', 'w-20', 'w-20', 'w-28', 'w-28'].map((w, i) => <Bone key={i} className={clsx('h-8', w)} />)}</div>
      </div>
      <div className="grid items-start gap-4 xl:grid-cols-[360px_minmax(0,1fr)]">
        <RowsSkeleton rows={7} header={false} />
        <div className="surface space-y-4 p-5"><Bone className="h-6 w-64" /><Bone className="h-4 w-80 max-w-full" /><Bone className="h-40 w-full" /><Bone className="h-9 w-32" /></div>
      </div>
    </Waiting>
  );
}
