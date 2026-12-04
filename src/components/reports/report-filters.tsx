'use client';

import clsx from 'clsx';
import { parseMove, reportsHref, type ReportParams } from '@/lib/report-keys';
import { queryOf, ReportLink, useReportNav, useShownValue } from './report-navigation';

type Option = { value: string; label: string };

/**
 * One filter: its name, then the choice (owner, 4 Dec 2026: "I missed that there were filters at the
 * top"). It turns green while it narrows the page, so a narrowed page never looks like the whole.
 */
export function Filter({ name, label, value, options, on, onPick }: { name: string; /** For screen readers and tests, where the shown name alone is ambiguous. */ label?: string; value: string; options: Option[]; on: boolean; onPick: (v: string) => void }) {
  // The choice stays shown while the page with it is read, instead of springing back until it lands.
  const [shown, setShown] = useShownValue(value);
  return (
    <label className={clsx('inline-flex h-10 items-center rounded-xl border bg-white pl-3 text-[12px] font-medium transition focus-within:border-brand-400 focus-within:ring-4 focus-within:ring-brand-100/70', on ? 'border-[1.5px] border-brand-600 text-brand-700' : 'border-line text-ink-500')}>
      <span aria-hidden>{name}</span>
      <select aria-label={label ?? name} value={shown} onChange={(e) => { setShown(e.target.value); onPick(e.target.value); }} className={clsx('!h-[38px] !w-auto !border-0 !bg-transparent !py-0 !pl-2 !text-[13px] !font-medium !shadow-none !outline-none !ring-0', on ? '!text-brand-900' : '!text-ink-900')}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

/**
 * Reports' filters, in one bar that stays in view (owner: filters you can find without moving them):
 * the period, then whose figures, then which outreach where a tab has the choice. Every change keeps
 * the tab and the rest, so the same filters follow you from tab to tab.
 */
export function ReportFilters({ params, periods, pods, fos, showTier, showAudience }: {
  params: ReportParams;
  periods: { key: string; label: string; href: string; active: boolean }[];
  pods: { id: string; name: string }[];
  fos: { id: string; name: string; podIds: string[] }[];
  showTier: boolean;
  showAudience: boolean;
}) {
  const nav = useReportNav();
  const go = (patch: Partial<ReportParams>) => nav.go(reportsHref(params, patch));
  // The period being opened is shown as chosen at once, and pulses until its figures are in.
  const opening = nav.target ? periods.find((p) => { const a = queryOf(p.href), b = queryOf(nav.target!); return a.get('from') === b.get('from') && a.get('to') === b.get('to') && (a.get('custom') ?? '') === (b.get('custom') ?? ''); })?.key : undefined;
  const visibleFos = params.pod ? fos.filter((f) => f.podIds.includes(params.pod) || f.id === params.fo) : fos;
  const narrowed = Boolean(params.pod || params.fo || (showAudience && params.audience !== 'all'));
  return (
    // Pinned where there is room for it; on a phone it would cover half the screen.
    <div className="surface z-30 p-3 lg:sticky lg:top-[18px]">
      <div className="flex flex-wrap items-center gap-2.5">
        <nav aria-label="Period" className="inline-flex max-w-full gap-1 overflow-x-auto rounded-[14px] bg-[#eceeea] p-1 scroll-thin">
          {periods.map((p) => {
            const chosen = opening ? p.key === opening : p.active;
            return (
              <ReportLink key={p.key} href={p.href} current={chosen} className={clsx('relative shrink-0 whitespace-nowrap rounded-[10px] px-3.5 py-2 text-[13px] font-medium transition-colors', chosen ? 'bg-white text-ink-900 shadow-[0_1px_2px_rgba(25,43,41,0.12)]' : 'text-ink-600 hover:text-ink-900')}>
                {p.label}{p.key === opening ? <span aria-hidden className="pointer-events-none absolute inset-0 animate-pulse rounded-[10px] bg-brand-100/70" /> : null}
              </ReportLink>
            );
          })}
        </nav>
        {params.custom ? (
          <form
            key={`${params.from}|${params.to}`}
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); const d = new FormData(e.currentTarget); go({ from: String(d.get('from') ?? params.from), to: String(d.get('to') ?? params.to), custom: true }); }}
          >
            <input type="date" name="from" aria-label="From" defaultValue={params.from} required className="!w-[150px] !outline-none" />
            <input type="date" name="to" aria-label="Through" defaultValue={params.to} required className="!w-[150px] !outline-none" />
            <button type="submit" className="btn-secondary">Apply</button>
          </form>
        ) : null}
        {showTier ? <Filter name="Tier" value={params.tier} on={false} onPick={(v) => go({ tier: v, more: false })} options={['1', '2', '3', '4'].map((t) => ({ value: t, label: `Tier ${t}` }))} /> : null}
        {pods.length ? <Filter name="Pod" value={params.pod} on={Boolean(params.pod)} onPick={(v) => go({ pod: v, fo: '', more: false })} options={[{ value: '', label: 'All pods' }, ...pods.map((p) => ({ value: p.id, label: p.name }))]} /> : null}
        <Filter name="FO" value={params.fo} on={Boolean(params.fo)} onPick={(v) => go({ fo: v, more: false })} options={[{ value: '', label: 'All FOs' }, ...visibleFos.map((f) => ({ value: f.id, label: f.name }))]} />
        {showAudience ? <Filter name="Outreach" value={params.audience} on={params.audience !== 'all'} onPick={(v) => go({ audience: v as ReportParams['audience'] })} options={[{ value: 'all', label: 'All' }, { value: 'crm', label: 'CRM' }, { value: 'cold', label: 'Cold' }]} /> : null}
        {narrowed ? <ReportLink href={reportsHref(params, { pod: '', fo: '', audience: 'all', more: false })} className="btn-ghost btn-sm">Clear</ReportLink> : null}
      </div>
    </div>
  );
}

const TIER_CHOICES: Option[] = [{ value: '', label: 'Any tier' }, ...['1', '2', '3', '4'].map((t) => ({ value: t, label: `Tier ${t}` }))];

/**
 * From and To over Tier changes' list (owner, 4 Dec 2026: "select and see which people were changed
 * from one tier to other"). Either side can stay at any tier; both turn green while they narrow it.
 */
export function TierMoveFilter({ params }: { params: ReportParams }) {
  const nav = useReportNav();
  const move = parseMove(params.move);
  const [from, setFrom] = useShownValue(move.from ? String(move.from) : '');
  const [to, setTo] = useShownValue(move.to ? String(move.to) : '');
  const set = (f: string, t: string) => nav.go(reportsHref(params, { move: f || t ? `${f}-${t}` : '', more: false }));
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Filter name="From" label="From tier" value={from} on={Boolean(from)} options={TIER_CHOICES} onPick={(v) => { setFrom(v); set(v, to); }} />
      <Filter name="To" label="To tier" value={to} on={Boolean(to)} options={TIER_CHOICES} onPick={(v) => { setTo(v); set(from, v); }} />
    </span>
  );
}
