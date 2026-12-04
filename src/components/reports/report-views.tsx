import type { ComponentType, ReactNode } from 'react';
import { formatInstant, formatLocalDate, diffDays, toLocalDate } from '@/lib/dates';
import { PRODUCTS, workspaceTimezone } from '@/lib/workspace';
import { avatarHex, initialsOf } from '@/lib/avatar';
import { optionLabel } from '@/lib/twenty/labels';
import { NO_PRODUCT, parseMove, productLabel, productRank, SEVERAL_PRODUCTS, type ReportParams } from '@/lib/report-keys';
import type { GroupRow, Reports } from '@/lib/reports-query';
import { TIERS, tierNumber, type Tier, type TierActivity, type TierChangeCounts, type TierChanges } from '@/lib/reports-tiers';
import type { CampaignsData, OverviewData, ProductsData, RunningCampaign, TeamData } from '@/lib/reports-bundle';
import type { PersonOverdue } from '@/lib/overdue-by-person';
import { callStatusWords, CALLS_PAGE, type CallListRow, type CallReport } from '@/lib/calls/analytics';
import { CHANNEL_COLOURS, ColumnChart, pct } from './charts';

/**
 * Reports' tabs (owner, 4 Dec 2026), each answering one question, as plain server components with
 * their own stylesheet (rx-*, in report-export-styles.ts) so the page and the exported file show
 * the same thing. The rules the owner set while it was designed:
 * - every figure has the same three lines: what it is, the number, and how it moved;
 * - a person is their initials in their colour, then their name;
 * - one bar per row before columns of numbers, and nothing that needs an explanation to read;
 * - statuses are words in ink (green for good), red only for what stops work (overdue);
 * - the filters decide one level at a time: pods, then a pod's FOs, then one FO.
 * Links exist on the page only: the export passes no `nav`, and the same marks render as text.
 */

export type ReportNav = {
  href: (patch: Partial<ReportParams>) => string;
  /** A person's overdue tasks. */
  tasks: (foUserId: string) => string;
  Link: ComponentType<{ href: string; className?: string; title?: string; children: ReactNode }>;
} | null;

const fmt = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;
const hours = (sec: number) => `${(sec / 3600).toFixed(1)} h`;
const share = (n: number, of: number) => (of ? n / of : 0);
/** A day in the workspace's own calendar: "4 Dec". */
const day = (at: Date, style: 'short' | 'year' = 'short') => formatLocalDate(toLocalDate(at, workspaceTimezone()), style);

function Go({ nav, to, className, title, children }: { nav: ReportNav; to: Partial<ReportParams> | string; className?: string; title?: string; children: ReactNode }) {
  if (!nav) return <span className={className}>{children}</span>;
  const { Link } = nav;
  return <Link href={typeof to === 'string' ? to : nav.href(to)} className={className} title={title}>{children}</Link>;
}

/** The i that explains: a word or two of help, shown on hover or focus, no script needed. */
export function Tip({ label, children }: { label: string; children: ReactNode }) {
  return <span className="rx-i" tabIndex={0} role="note" aria-label={`About ${label}`}>i<span className="rx-tip">{children}</span></span>;
}

export function Face({ name, size = 26 }: { name: string; size?: number }) {
  const c = avatarHex(name);
  return <span className="rx-av" aria-hidden style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.38)), background: c.bg, color: c.fg }}>{initialsOf(name)}</span>;
}

/** A teammate: initials, then the name. */
export function Who({ name, sub, children }: { name: string; sub?: ReactNode; children?: ReactNode }) {
  return <span className="rx-who"><Face name={name} /><span className="rx-who-text">{children ?? name}{sub ? <span className="rx-sub">{sub}</span> : null}</span></span>;
}

const TIER_INK: Record<Tier, string> = { LEVEL_1: 'rx-t1', LEVEL_2: 'rx-t2', LEVEL_3: 'rx-t3', LEVEL_4: 'rx-t3' };
export const TierWord = ({ tier }: { tier: Tier }) => <span className={TIER_INK[tier]}>{optionLabel(tier)}</span>;

/** How a figure moved against the period before, in words: "Up 9% from 1,030". */
/** `neutral`: a figure that is neither good nor bad when it rises, so the direction is not coloured. */
export function Moved({ now, before, rate, invert, neutral, show = fmt }: { now: number; before: number | null | undefined; rate?: boolean; invert?: boolean; neutral?: boolean; show?: (n: number) => string }) {
  if (before === null || before === undefined) return <span className="rx-mut">&nbsp;</span>;
  if (rate) {
    const d = (now - before) * 100;
    if (Math.abs(d) < 0.05) return <span className="rx-mut">No change</span>;
    return <><span className={neutral ? undefined : (invert ? d < 0 : d > 0) ? 'rx-good' : 'rx-bad'}>{d > 0 ? 'Up' : 'Down'} {Math.abs(d).toFixed(1)} pts</span> <span className="rx-mut">from {pct(before)}</span></>;
  }
  const by = before >= 10 ? Math.round((Math.abs(now - before) / before) * 100) : null;
  if (now === before || by === 0) return <span className="rx-mut">No change</span>;
  const up = now > before;
  return <><span className={(invert ? !up : up) ? 'rx-good' : 'rx-bad'}>{up ? 'Up' : 'Down'}{by !== null ? ` ${by}%` : ''}</span> <span className="rx-mut">from {show(before)}</span></>;
}

export function Stat({ label, value, change }: { label: string; value: string; change?: ReactNode }) {
  return <div className="rx-card rx-stat"><div className="rx-k">{label}</div><div className="rx-v">{value}</div><div className="rx-s">{change ?? <span className="rx-mut">&nbsp;</span>}</div></div>;
}

function Card({ title, tip, aside, children }: { title: ReactNode; tip?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rx-card">
      {/* The title in a span of its own, so a heading reads as its words, without its i's text. */}
      <div className="rx-head"><h3 className="rx-title"><span>{title}</span>{tip}</h3>{aside ? <div className="rx-aside">{aside}</div> : null}</div>
      {children}
    </section>
  );
}

const Num = ({ n, red }: { n: number; red?: boolean }) => (n ? <span className={red ? 'rx-red' : undefined}>{fmt(n)}</span> : <span className="rx-zero">0</span>);

/** A share as a figure and a bar, from 0 to 100%. */
function Share({ n, of }: { n: number; of: number }) {
  const s = share(n, of);
  return <div className="rx-share"><span>{of ? pct(s) : '–'}</span><span className="rx-track"><span className="rx-fill" style={{ width: `${Math.round(s * 100)}%` }} /></span></div>;
}

/** One bar per row, on a scale shared by the rows, split into parts when there are several. */
function RowBar({ parts, max, shown }: { parts: Array<{ value: number; colour: string; label: string }>; max: number; shown?: string }) {
  const sum = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div className="rx-rowbar">
      <span className="rx-rowbar-track"><span className="rx-rowbar-fill" style={{ width: `${max && sum ? Math.max(1.5, (sum / max) * 100) : 0}%` }}>
        {parts.filter((p) => p.value > 0).map((p) => <span key={p.label} title={`${p.label}: ${fmt(p.value)}`} style={{ flex: `${p.value} 1 0`, background: p.colour }} />)}
      </span></span>
      <b>{shown ?? fmt(sum)}</b>
    </div>
  );
}

const Legend = ({ items }: { items: Array<{ label: string; colour: string; value?: number }> }) => (
  <div className="rx-legend">{items.map((i) => <span key={i.label}><span className="rx-swatch" style={{ background: i.colour }} />{i.label}{i.value !== undefined ? <b>{fmt(i.value)}</b> : null}</span>)}</div>
);

const Empty = ({ children }: { children: ReactNode }) => <p className="rx-empty">{children}</p>;

/** The pod and FO tables show one level at a time, as the filters say. */
function levelWords(nav: ReportNav, params: ReportParams, what: string, podName: string | null) {
  const title = params.pod ? `${what} in ${podName ?? 'the pod'}, by FO` : `${what} by pod`;
  const aside = params.pod ? <Go nav={nav} to={{ pod: '', fo: '' }} className="rx-btn">All pods</Go> : <span>Pick a pod to see its FOs</span>;
  return { title, aside, head: params.pod ? 'FO' : 'Pod' };
}

const overdueCell = (nav: ReportNav, foId: string | null, n: number) =>
  n ? (foId && nav ? <Go nav={nav} to={nav.tasks(foId)} className="rx-red rx-link" title="Open their overdue tasks">{fmt(n)}</Go> : <span className="rx-red">{fmt(n)}</span>) : <span className="rx-zero">0</span>;

/* ------------------------------------------------------------------ Overview */

export function OverviewView({ data, params, podName, nav, fos }: { data: OverviewData; params: ReportParams; podName: string | null; nav: ReportNav; fos: { id: string; name: string; podIds: string[] }[] }) {
  const t = data.reports.totals, p = data.previous.totals;
  const t1 = data.tier1.byTier[0];
  const missing = t1.contacts - t1.contacted;
  const inScope = fos.filter((f) => (!params.pod || f.podIds.includes(params.pod)) && (!params.fo || f.id === params.fo));
  const worst = inScope.map((f) => ({ f, o: data.overdue.byFo.get(f.id) })).filter((x) => x.o?.overdue).sort((a, b) => b.o!.overdue - a.o!.overdue)[0];
  const moved = data.changes.up + data.changes.down;
  const rows = params.fo ? [] : params.pod ? data.reports.byFo : data.reports.byPod;
  const tierBy = new Map(data.tier1.groups.map((g) => [g.key, g]));
  const level = levelWords(nav, params, 'Outreach', podName);
  return (
    <div className="rx">
      <div className="rx-stats rx-5">
        <Stat label="Outreach sent" value={fmt(t.sent)} change={<Moved now={t.sent} before={p.sent} />} />
        <Stat label="Replies" value={fmt(t.replies)} change={<Moved now={t.replies} before={p.replies} />} />
        <Stat label="Reply rate" value={t.sent ? pct(t.replyRate) : '–'} change={t.sent && p.sent ? <Moved now={t.replyRate} before={p.replyRate} rate /> : null} />
        <Stat label="Meetings booked" value={fmt(t.booked)} change={<Moved now={t.booked} before={p.booked} />} />
        <Stat label="Meetings held" value={fmt(t.meetings)} change={<Moved now={t.meetings} before={p.meetings} />} />
      </div>
      <div className="rx-two">
        <Card title="Outreach sent" aside={data.reports.unit === 'day' ? 'per day' : data.reports.unit === 'week' ? 'per week' : 'per month'}>
          <div className="rx-pad">
            <Legend items={[{ label: 'Email', colour: CHANNEL_COLOURS.EMAIL, value: t.emails }, { label: 'Calls', colour: CHANNEL_COLOURS.CALL, value: t.calls }, { label: 'LinkedIn', colour: CHANNEL_COLOURS.LINKEDIN, value: t.linkedin }]} />
            {t.sent ? <ColumnChart buckets={data.reports.series} unit={data.reports.unit} legend={false} /> : <Empty>Nothing sent in this period</Empty>}
          </div>
        </Card>
        <Card title="Worth a look">
          <ul className="rx-look">
            <li><span>{t1.contacts ? <><b>{fmt(missing)}</b> of {fmt(t1.contacts)} Tier 1 contacts {missing === 1 ? 'was' : 'were'} not contacted in this period.</> : 'No contact is in Tier 1.'}</span><Go nav={nav} to={{ tab: 'tiers', tier: '1' }} className="rx-go">Open Tier activity</Go></li>
            <li><span><b>{fmt(moved)}</b> {moved === 1 ? 'contact' : 'contacts'} changed tier: {fmt(data.changes.up)} moved up, {fmt(data.changes.down)} moved down.</span><Go nav={nav} to={{ tab: 'tier-changes' }} className="rx-go">Open Tier changes</Go></li>
            {worst ? <li><span><b>{worst.f.name}</b> has {plural(worst.o!.overdue, 'overdue task')}{worst.o!.oldest ? `, the oldest ${plural(diffDays(worst.o!.oldest, data.reports.today), 'day')} late` : ''}.</span>{nav ? <Go nav={nav} to={nav.tasks(worst.f.id)} className="rx-go">Open their tasks</Go> : null}</li> : <li><span className="rx-mut">Nothing is overdue.</span></li>}
            {t.doNotContactEmails ? <li><span className="rx-red"><b>{fmt(t.doNotContactEmails)}</b> {t.doNotContactEmails === 1 ? 'email went' : 'emails went'} to people who must not be contacted.</span></li> : null}
          </ul>
        </Card>
      </div>
      {rows.length || !params.fo ? (
        <Card title={level.title} aside={level.aside} tip={<Tip label="this table">Outreach counts for whoever did it. Tier 1 contacted counts the Tier 1 contacts each pod or FO owns. Overdue now is as of today.</Tip>}>
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>{level.head}</th><th className="rx-n">Outreach sent</th><th className="rx-n">Replies</th><th className="rx-n">Meetings booked</th><th className="rx-n">Meetings held</th><th className="rx-n">Tier 1 contacted</th><th className="rx-n">Overdue now</th></tr></thead>
            <tbody>{rows.filter((r) => r.sent || r.replies || r.meetings || r.booked || tierBy.get(r.key)).map((r) => {
              const tier = tierBy.get(r.key);
              const overdue = params.pod ? data.overdue.byFo.get(r.key)?.overdue ?? 0 : data.overdue.byPod.get(r.key) ?? 0;
              return (
                <tr key={r.key}>
                  <td className="rx-name">{params.pod ? (r.key === 'none' ? r.label : <Who name={r.label}><Go nav={nav} to={{ fo: r.key }} className="rx-link">{r.label}</Go></Who>) : r.key === 'none' ? r.label : <Go nav={nav} to={{ pod: r.key, fo: '' }} className="rx-link">{r.label}</Go>}</td>
                  <td className="rx-n"><Num n={r.sent} /></td><td className="rx-n"><Num n={r.replies} /></td><td className="rx-n"><Num n={r.booked} /></td><td className="rx-n"><Num n={r.meetings} /></td>
                  <td className="rx-n">{tier ? <Share n={tier.contacted} of={tier.contacts} /> : <span className="rx-zero">–</span>}</td>
                  <td className="rx-n">{overdueCell(nav, params.pod ? r.key : null, overdue)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        </Card>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ Tier activity */

/** The filters a list follows, written beside its heading, each one a link to the filter it names. */
function Following({ items }: { items: string[] }) {
  return <span className="rx-following">{items.map((i, n) => <span key={i}>{n ? <span className="rx-sep">·</span> : null}<span className="rx-live-word">{i}</span></span>)}</span>;
}

export function TierActivityView({ data, params, podName, foName, periodWords, nav }: { data: TierActivity; params: ReportParams; podName: string | null; foName: string | null; periodWords: string; nav: ReportNav }) {
  const chosen = data.byTier[tierNumber(data.tier) - 1];
  const missing = chosen.contacts - chosen.contacted;
  const missingBefore = chosen.contacts - chosen.contactedBefore;
  const name = optionLabel(data.tier);
  const level = levelWords(nav, params, name, podName);
  return (
    <div className="rx">
      <div className="rx-stats rx-4">
        <Stat label="Not contacted" value={fmt(missing)} change={<Moved now={missing} before={missingBefore} invert />} />
        <Stat label="Contacted" value={fmt(chosen.contacted)} change={<Moved now={chosen.contacted} before={chosen.contactedBefore} />} />
        <Stat label="Share contacted" value={chosen.contacts ? pct(share(chosen.contacted, chosen.contacts)) : '–'} change={chosen.contacts ? <Moved now={share(chosen.contacted, chosen.contacts)} before={share(chosen.contactedBefore, chosen.contacts)} rate /> : null} />
        <Stat label={`${name} contacts`} value={fmt(chosen.contacts)} change={<span className="rx-mut">today</span>} />
      </div>
      <Card title="Every tier" tip={<Tip label="how tiers are counted">A contact counts under the tier it has in the CRM today, and under the pod and FO it belongs to there. Contacted means at least one piece of outreach went out to it in the period, whoever sent it.</Tip>}>
        <div className="rx-scroll"><table className="rx-table">
          <thead><tr><th>Tier</th><th className="rx-n">Contacts</th><th className="rx-n">Contacted</th><th className="rx-n rx-w">Share contacted</th><th className="rx-n">Not contacted</th><th className="rx-n">Emails</th><th className="rx-n">Calls</th><th className="rx-n">LinkedIn</th><th className="rx-n">Replies</th><th className="rx-n">Meetings held</th></tr></thead>
          <tbody>{data.byTier.map((t) => (
            <tr key={t.tier} className={t.tier === data.tier ? 'rx-on' : undefined}>
              <td className="rx-name"><Go nav={nav} to={{ tier: String(tierNumber(t.tier)), more: false }} className="rx-link"><TierWord tier={t.tier} /></Go></td>
              <td className="rx-n">{fmt(t.contacts)}</td><td className="rx-n"><Num n={t.contacted} /></td>
              <td className="rx-n"><Share n={t.contacted} of={t.contacts} /><span className="rx-was">was {t.contacts ? pct(share(t.contactedBefore, t.contacts)) : '–'}</span></td>
              <td className="rx-n"><b>{fmt(t.contacts - t.contacted)}</b></td>
              <td className="rx-n"><Num n={t.emails} /></td><td className="rx-n"><Num n={t.calls} /></td><td className="rx-n"><Num n={t.linkedin} /></td><td className="rx-n"><Num n={t.replies} /></td><td className="rx-n"><Num n={t.meetings} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      </Card>
      {data.groupKind ? (
        <Card title={level.title} aside={level.aside}>
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>{level.head}</th><th className="rx-n">Contacts</th><th className="rx-n rx-w">Share contacted</th><th className="rx-n">Not contacted</th><th className="rx-n">Emails, calls, LinkedIn</th><th className="rx-n">Replies</th><th className="rx-n">Meetings held</th></tr></thead>
            <tbody>{data.groups.map((g) => (
              <tr key={g.key} className={g.kind === 'total' ? 'rx-total' : undefined}>
                <td className="rx-name">{g.kind === 'pod' && g.key !== 'none' ? <Go nav={nav} to={{ pod: g.key, fo: '' }} className="rx-link">{g.label}</Go> : g.kind === 'fo' && g.foId ? <Who name={g.label}><Go nav={nav} to={{ fo: g.foId }} className="rx-link">{g.label}</Go></Who> : g.label}</td>
                <td className="rx-n">{fmt(g.contacts)}</td><td className="rx-n"><Share n={g.contacted} of={g.contacts} /></td><td className="rx-n"><Num n={g.contacts - g.contacted} /></td>
                <td className="rx-n"><Num n={g.emails + g.calls + g.linkedin} /></td><td className="rx-n"><Num n={g.replies} /></td><td className="rx-n"><Num n={g.meetings} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      ) : null}
      <Card title={<><span className="rx-live">{fmt(data.notContactedTotal)}</span> not contacted</>} aside={<Following items={[name, foName ?? podName ?? 'All pods', periodWords]} />}>
        {data.notContacted.length ? (
          <>
            <div className="rx-scroll"><table className="rx-table">
              <thead><tr><th>Contact</th><th>Pod</th><th>FO</th><th className="rx-n">Last contacted</th></tr></thead>
              <tbody>{data.notContacted.map((c) => (
                <tr key={c.id}>
                  <td className="rx-name"><Who name={c.name} sub={c.company}><Go nav={nav} to={`/people/${c.id}`} className="rx-link">{c.name}</Go></Who></td>
                  <td>{c.podName ?? <span className="rx-mut">No pod</span>}</td>
                  <td>{c.foName ? <Who name={c.foName} /> : <span className="rx-mut">No owner</span>}</td>
                  <td className="rx-n">{c.lastContactedAt ? <>{day(c.lastContactedAt)}<span className="rx-sub">{plural(Math.max(1, Math.round((Date.now() - c.lastContactedAt.getTime()) / 86_400_000)), 'day')} ago</span></> : 'Never'}</td>
                </tr>
              ))}</tbody>
            </table></div>
            {data.notContactedTotal > data.notContacted.length || params.more ? <div className="rx-foot">{nav ? (params.more ? <Go nav={nav} to={{ more: false }} className="rx-btn">Show the first 8</Go> : <Go nav={nav} to={{ more: true }} className="rx-btn">Show all {fmt(data.notContactedTotal)}</Go>) : <span>Showing {fmt(data.notContacted.length)} of {fmt(data.notContactedTotal)}</span>}</div> : null}
          </>
        ) : <Empty>Every {name} contact was contacted in this period.</Empty>}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ Tier changes */

export function TierChangesView({ data, params, podName, nav, moveFilter }: { data: TierChanges; params: ReportParams; podName: string | null; nav: ReportNav; /** The page's From and To (an interactive control; the export has none). */ moveFilter?: ReactNode }) {
  const before: TierChangeCounts | null = data.previousCounts;
  // From and To (owner, 4 Dec 2026): either side may be any tier; Moved up or down narrows further.
  const move = parseMove(params.move);
  const fromTo = data.changes.filter((c) => (move.from === null || tierNumber(c.from) === move.from) && (move.to === null || tierNumber(c.to) === move.to));
  const shown = fromTo.filter((c) => params.kind === 'all' || c.move === params.kind);
  const listed = params.more ? shown.slice(0, 500) : shown.slice(0, 12);
  const cell = (from: Tier, to: Tier) => data.changes.filter((c) => c.from === from && c.to === to).length;
  const most = Math.max(1, ...data.tiers.map((t) => Math.max(t.cameIn, t.wentOut)));
  const level = levelWords(nav, params, 'Changes', podName);
  const kinds: Array<{ key: string; label: string; n: number }> = [
    { key: 'all', label: 'All', n: fromTo.length },
    { key: 'up', label: 'Moved up', n: fromTo.filter((c) => c.move === 'up').length },
    { key: 'down', label: 'Moved down', n: fromTo.filter((c) => c.move === 'down').length },
  ];
  // What the list was asked for, in words, for when it is empty.
  const asked = [params.kind === 'up' ? 'moved up' : params.kind === 'down' ? 'moved down' : 'moved', move.from ? `from Tier ${move.from}` : null, move.to ? `to Tier ${move.to}` : null].filter(Boolean).join(' ');
  const nothing = move.from !== null && move.from === move.to
    ? 'From and To are the same tier, so there is nothing to list. Pick two different tiers.'
    : params.move || params.kind !== 'all' ? `No contacts ${asked} in this period.` : 'No tier changes in this period.';
  return (
    <div className="rx">
      <p className="rx-note">Tier changes are recorded since <b>{day(data.recordedSince, 'year')}</b>.</p>
      <div className="rx-stats rx-5">
        <Stat label="Tiers changed" value={data.share.contacts ? pct(share(data.share.changed, data.share.contacts)) : '–'} change={data.share.changedBefore !== null && data.share.contacts ? <Moved now={share(data.share.changed, data.share.contacts)} before={share(data.share.changedBefore, data.share.contacts)} rate neutral /> : <span className="rx-mut">of {fmt(data.share.contacts)} contacts</span>} />
        <Stat label="Moved up" value={fmt(data.counts.up)} change={<Moved now={data.counts.up} before={before?.up} />} />
        <Stat label="Moved down" value={fmt(data.counts.down)} change={<Moved now={data.counts.down} before={before?.down} invert />} />
        <Stat label="Into Tier 1" value={fmt(data.counts.intoTier1)} change={<Moved now={data.counts.intoTier1} before={before?.intoTier1} />} />
        <Stat label="Out of Tier 1" value={fmt(data.counts.outOfTier1)} change={<Moved now={data.counts.outOfTier1} before={before?.outOfTier1} invert />} />
      </div>
      <section className="rx-card rx-duo">
        <div>
          <div className="rx-head"><h3 className="rx-title"><span>From what to what</span><Tip label="this table">Each row is the tier contacts had, each column the tier they moved to. Click a number to list those contacts below.</Tip></h3></div>
          <div className="rx-scroll"><table className="rx-table rx-even rx-matrix">
            <thead><tr><th>From</th>{TIERS.map((t) => <th key={t} className="rx-n">To {optionLabel(t)}</th>)}</tr></thead>
            <tbody>{TIERS.map((from) => (
              <tr key={from}><td className="rx-name"><TierWord tier={from} /></td>{TIERS.map((to) => {
                if (from === to) return <td key={to} className="rx-n rx-zero">·</td>;
                const n = cell(from, to);
                const key = `${tierNumber(from)}-${tierNumber(to)}`;
                return <td key={to} className="rx-n">{n ? <Go nav={nav} to={{ move: params.move === key ? '' : key, kind: 'all', more: false }} className={`rx-cell${tierNumber(to) < tierNumber(from) ? ' rx-good' : ''}${params.move === key ? ' rx-picked' : ''}`}>{fmt(n)}</Go> : <span className="rx-zero">0</span>}</td>;
              })}</tr>
            ))}</tbody>
          </table></div>
        </div>
        <div>
          <div className="rx-head"><h3 className="rx-title">The tier list now</h3></div>
          <div className="rx-scroll"><table className="rx-table rx-even">
            <thead><tr><th>Tier</th><th className="rx-n">Contacts</th><th>Came in</th><th>Went out</th><th className="rx-n">Net</th></tr></thead>
            <tbody>{data.tiers.map((t) => {
              const net = t.cameIn - t.wentOut;
              return (
                <tr key={t.tier}>
                  <td className="rx-name"><TierWord tier={t.tier} /></td><td className="rx-n">{fmt(t.contacts)}</td>
                  <td><span className="rx-mini"><b>{fmt(t.cameIn)}</b><span className="rx-track"><span className="rx-fill" style={{ width: `${(t.cameIn / most) * 100}%` }} /></span></span></td>
                  <td><span className="rx-mini"><b>{fmt(t.wentOut)}</b><span className="rx-track"><span className="rx-fill rx-fill-quiet" style={{ width: `${(t.wentOut / most) * 100}%` }} /></span></span></td>
                  <td className="rx-n">{net > 0 ? <span className="rx-good">+{fmt(net)}</span> : net < 0 ? <b>−{fmt(-net)}</b> : <span className="rx-zero">0</span>}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        </div>
      </section>
      <Card title="Contacts whose tier changed" aside={nav ? <span className="rx-tools">{moveFilter}{params.move || params.kind !== 'all' ? <Go nav={nav} to={{ move: '', kind: 'all', more: false }} className="rx-btn">Clear</Go> : null}<span className="rx-seg">{kinds.map((k) => <Go key={k.key} nav={nav} to={{ kind: k.key, more: false }} className={params.kind === k.key ? 'rx-seg-on' : undefined}>{k.label}<span className="rx-seg-n">{fmt(k.n)}</span></Go>)}</span></span> : null}>
        {listed.length ? (
          <>
            <div className="rx-scroll"><table className="rx-table">
              <thead><tr><th>Contact</th><th>From</th><th>To</th><th>Move</th><th className="rx-n">Changed</th><th>Pod</th><th>FO</th><th className="rx-n">Contacted since</th></tr></thead>
              <tbody>{listed.map((c) => (
                <tr key={c.id}>
                  <td className="rx-name"><Who name={c.name} sub={c.company}><Go nav={nav} to={`/people/${c.personId}`} className="rx-link">{c.name}</Go></Who></td>
                  <td><TierWord tier={c.from} /></td><td><TierWord tier={c.to} /></td>
                  <td>{c.move === 'up' ? <span className="rx-good">Up</span> : <b>Down</b>}</td>
                  <td className="rx-n">{day(c.at)}</td>
                  <td>{c.podName ?? <span className="rx-mut">No pod</span>}</td>
                  <td>{c.foName ? <Who name={c.foName} /> : <span className="rx-mut">No owner</span>}</td>
                  <td className="rx-n">{c.contactedSince ? day(c.contactedSince) : <b>Not yet</b>}</td>
                </tr>
              ))}</tbody>
            </table></div>
            <div className="rx-foot">Showing {fmt(listed.length)} of {fmt(shown.length)}{nav && shown.length > listed.length ? <Go nav={nav} to={{ more: true }} className="rx-btn">Show all</Go> : null}</div>
          </>
        ) : <Empty>{nothing}</Empty>}
      </Card>
      {data.groupKind ? (
        <Card title={level.title} aside={level.aside} tip={<Tip label="tiers changed">Tiers changed is the share of the contacts with a tier whose tier changed in the period, each contact once.</Tip>}>
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>{level.head}</th><th className="rx-n rx-w">Tiers changed</th><th className="rx-n">Moved up</th><th className="rx-n">Moved down</th><th className="rx-n">Into Tier 1</th><th className="rx-n">Out of Tier 1</th></tr></thead>
            <tbody>{data.groups.map((g) => (
              <tr key={g.key} className={g.kind === 'total' ? 'rx-total' : undefined}>
                <td className="rx-name">{g.kind === 'pod' && g.key !== 'none' ? <Go nav={nav} to={{ pod: g.key, fo: '' }} className="rx-link">{g.label}</Go> : g.kind === 'fo' && g.foId ? <Who name={g.label}><Go nav={nav} to={{ fo: g.foId }} className="rx-link">{g.label}</Go></Who> : g.label}</td>
                <td className="rx-n"><Share n={g.changed} of={g.contacts} /></td>
                <td className="rx-n"><Num n={g.up} /></td><td className="rx-n"><Num n={g.down} /></td><td className="rx-n"><Num n={g.intoTier1} /></td><td className="rx-n"><Num n={g.outOfTier1} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ Team */

const shortMoved = (now: number, before: number | undefined) => {
  if (!before) return <span className="rx-zero">–</span>;
  const by = Math.round((Math.abs(now - before) / before) * 100);
  if (!by) return <span className="rx-mut">Same</span>;
  return <span className={now > before ? 'rx-good' : 'rx-bad'}>{now > before ? 'Up' : 'Down'} {by}%</span>;
};

export function TeamView({ data, params, podName, nav, fos }: { data: TeamData; params: ReportParams; podName: string | null; nav: ReportNav; fos: { id: string; name: string; podIds: string[] }[] }) {
  const byFo = params.pod || params.fo;
  const rows: GroupRow[] = byFo ? data.reports.byFo.filter((r) => !params.fo || r.key === params.fo) : [...data.reports.byPod];
  const before = new Map((byFo ? data.previous.byFo : data.previous.byPod).map((r) => [r.key, r]));
  // Everyone in the pod is a row, even with nothing sent: a missing row would read as a missing person.
  if (params.pod && !params.fo) for (const f of fos) if (f.podIds.includes(params.pod) && !rows.some((r) => r.key === f.id)) rows.push({ key: f.id, label: f.name, sent: 0, emails: 0, calls: 0, answered: 0, linkedin: 0, reached: 0, replies: 0, meetings: 0, booked: 0, replyRate: 0, meetingRate: 0 });
  const max = Math.max(1, ...rows.map((r) => r.sent));
  const t = data.reports.totals, p = data.previous.totals;
  const overdueOf = (key: string) => (byFo ? data.overdue.byFo.get(key)?.overdue ?? 0 : data.overdue.byPod.get(key) ?? 0);
  const level = levelWords(nav, params, 'Who did what', podName);
  const total = rows.reduce((n, r) => n + overdueOf(r.key), 0);
  return (
    <div className="rx">
      <Card title={params.fo ? `Who did what, ${rows[0]?.label ?? fos.find((f) => f.id === params.fo)?.name ?? ''}` : level.title} aside={params.fo ? <Go nav={nav} to={{ fo: '' }} className="rx-btn">Whole pod</Go> : level.aside} tip={<Tip label="this table">Work counts for whoever did it and the pod they were in at the time. Hover a bar for its emails, calls and LinkedIn. Overdue now is as of today, whatever the period.</Tip>}>
        <div className="rx-pad-x"><Legend items={[{ label: 'Email', colour: CHANNEL_COLOURS.EMAIL }, { label: 'Calls', colour: CHANNEL_COLOURS.CALL }, { label: 'LinkedIn', colour: CHANNEL_COLOURS.LINKEDIN }]} /></div>
        <div className="rx-scroll"><table className="rx-table">
          <thead><tr><th>{params.fo ? 'FO' : level.head}</th><th className="rx-wide">Outreach sent</th><th className="rx-n">Against before</th><th className="rx-n">Replies</th><th className="rx-n">Meetings booked</th><th className="rx-n">Meetings held</th><th className="rx-n">Overdue now</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="rx-name">{byFo ? (r.key === 'none' ? r.label : <Who name={r.label}>{params.fo ? r.label : <Go nav={nav} to={{ fo: r.key }} className="rx-link">{r.label}</Go>}</Who>) : r.key === 'none' ? r.label : <Go nav={nav} to={{ pod: r.key, fo: '' }} className="rx-link">{r.label}</Go>}</td>
                <td><RowBar max={max} parts={[{ value: r.emails, colour: CHANNEL_COLOURS.EMAIL, label: 'Email' }, { value: r.calls, colour: CHANNEL_COLOURS.CALL, label: 'Calls' }, { value: r.linkedin, colour: CHANNEL_COLOURS.LINKEDIN, label: 'LinkedIn' }]} /></td>
                <td className="rx-n">{shortMoved(r.sent, before.get(r.key)?.sent)}</td>
                <td className="rx-n"><Num n={r.replies} /></td><td className="rx-n"><Num n={r.booked} /></td><td className="rx-n"><Num n={r.meetings} /></td>
                <td className="rx-n">{overdueCell(nav, byFo && r.key !== 'none' ? r.key : null, overdueOf(r.key))}</td>
              </tr>
            ))}
            {!params.fo && rows.length > 1 ? (
              <tr className="rx-total"><td>{params.pod ? 'Whole pod' : 'Everyone'}</td><td><RowBar max={0} parts={[]} shown={fmt(t.sent)} /></td><td className="rx-n">{shortMoved(t.sent, p.sent)}</td><td className="rx-n">{fmt(t.replies)}</td><td className="rx-n">{fmt(t.booked)}</td><td className="rx-n">{fmt(t.meetings)}</td><td className="rx-n">{total ? <span className="rx-red">{fmt(total)}</span> : <span className="rx-zero">0</span>}</td></tr>
            ) : null}
          </tbody>
        </table></div>
        {!rows.length ? <Empty>No outreach in this period</Empty> : null}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ Campaigns */

function paceWords(c: RunningCampaign) {
  if (c.paused) return <span className="rx-mut">Paused</span>;
  if (c.pace === null) return <span className="rx-mut">No end date</span>;
  if (c.pace < 0.97) return <b>{Math.round((1 - c.pace) * 100)}% behind plan</b>;
  return <span className="rx-good">{c.pace > 1.03 ? 'Ahead of plan' : 'On plan'}</span>;
}

const RANKS = [
  { key: 'rate', label: 'Reply rate', value: (r: GroupRow) => r.replyRate, show: (r: GroupRow) => (r.sent ? pct(r.replyRate) : '–') },
  { key: 'booked', label: 'Meetings booked', value: (r: GroupRow) => r.booked, show: (r: GroupRow) => fmt(r.booked) },
  { key: 'sent', label: 'Outreach sent', value: (r: GroupRow) => r.sent, show: (r: GroupRow) => fmt(r.sent) },
] as const;

export function CampaignsView({ data, params, nav }: { data: CampaignsData; params: ReportParams; nav: ReportNav }) {
  const rank = RANKS.find((r) => r.key === params.rank) ?? RANKS[0];
  // Every campaign (owner, 4 Dec 2026: "It should be all the campaigns listed"): each one with work in
  // the period, and each one running now even with none yet; outreach outside a campaign only if any.
  const listed = new Map(data.reports.byCampaign.filter((r) => r.key !== 'none' || r.sent || r.replies || r.meetings || r.booked).map((r) => [r.key, r]));
  for (const c of data.running) if (!listed.has(c.id)) listed.set(c.id, { key: c.id, label: c.name, cold: c.cold || undefined, sent: 0, emails: 0, calls: 0, answered: 0, linkedin: 0, reached: 0, replies: 0, meetings: 0, booked: 0, replyRate: 0, meetingRate: 0 });
  const campaigns = [...listed.values()].sort((a, b) => (a.key === 'none' ? 1 : 0) - (b.key === 'none' ? 1 : 0) || rank.value(b) - rank.value(a));
  const topCampaign = Math.max(0.0001, ...campaigns.map(rank.value));
  return (
    <div className="rx">
      <Card title="Running now">
        {data.running.length ? (
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>Campaign</th><th className="rx-wide">Work done</th><th>Pace</th><th className="rx-n">Replied</th><th className="rx-n">Meetings</th><th className="rx-n">Ends</th></tr></thead>
            <tbody>{data.running.map((c) => (
              <tr key={c.id}>
                <td className="rx-name"><Go nav={nav} to={`/campaigns/${c.id}`} className="rx-link">{c.name}</Go><span className="rx-sub">{[c.podName, ...c.products.map(productLabel), c.cold ? 'Cold' : null].filter(Boolean).join(' · ')}</span></td>
                <td><Share n={c.done} of={c.planned} /></td>
                <td>{paceWords(c)}</td>
                <td className="rx-n"><Num n={c.replied} /></td><td className="rx-n"><Num n={c.meetings} /></td>
                <td className="rx-n">{c.endDate ? formatLocalDate(c.endDate, 'short') : <span className="rx-mut">–</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No campaign is running for this choice.</Empty>}
      </Card>
      <Card title="All campaigns" aside={nav ? <span className="rx-seg">{RANKS.map((r) => <Go key={r.key} nav={nav} to={{ rank: r.key }} className={rank.key === r.key ? 'rx-seg-on' : undefined}>{r.label}</Go>)}</span> : <span>by {rank.label.toLowerCase()}</span>}>
        {campaigns.length ? (
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>Campaign</th><th className="rx-wide">{rank.label}</th><th className="rx-n">Outreach sent</th><th className="rx-n">Replies</th><th className="rx-n">Meetings booked</th><th className="rx-n">Meetings held</th></tr></thead>
            <tbody>{campaigns.map((r) => (
              <tr key={r.key}>
                <td className="rx-name">{r.key === 'none' ? <span className="rx-mut">Not in a campaign</span> : r.label}{r.cold ? <span className="rx-sub">Cold</span> : null}</td>
                <td><RowBar max={topCampaign} parts={[{ value: rank.value(r), colour: '#24735e', label: rank.label }]} shown={rank.show(r)} /></td>
                <td className="rx-n"><Num n={r.sent} /></td><td className="rx-n"><Num n={r.replies} /></td><td className="rx-n"><Num n={r.booked} /></td><td className="rx-n"><Num n={r.meetings} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No campaign ran or sent outreach in this period.</Empty>}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ Products */

const CONTACTED = '#24735e';
const NOT_CONTACTED = '#b3ddcc';

/**
 * Products (owner, 4 Dec 2026: "one tab dedicated to product level data ... well presented and only
 * the important stuff"; 5 Dec: "look better and easier to follow and be bit more visual"). Two
 * cards, a row per product in the same order in both, one bar per row on a scale its rows share:
 * what each product brought (meetings held, then booked, replies and outreach), and who wants it
 * (the interested contacts, split into contacted in the period and not). Each figure shows once.
 * No share of a whole across products: outreach for two products counts for both.
 */
export function ProductsView({ data }: { data: ProductsData }) {
  const keys = new Set<string>(PRODUCTS);
  for (const r of data.reports.byProduct) keys.add(r.key);
  for (const r of data.interest) keys.add(r.product);
  for (const k of data.discussed.keys()) keys.add(k);
  keys.delete(NO_PRODUCT);
  keys.delete(SEVERAL_PRODUCTS);
  const products = [...keys].sort((a, b) => productRank(a) - productRank(b) || a.localeCompare(b));
  const now = new Map(data.reports.byProduct.map((r) => [r.key, r]));
  const before = new Map(data.previous.byProduct.map((r) => [r.key, r]));
  const interest = new Map(data.interest.map((r) => [r.product, r]));
  const zero = { sent: 0, replies: 0, booked: 0, meetings: 0, replyRate: 0 };
  // A row for each product the team sells, and for another only when it has results in the period;
  // one known only from contacts' interest is in the interest card alone (seen on production, 4 Dec 2026).
  const results = (p: string) => { const r = now.get(p); return Boolean(r && (r.sent || r.replies || r.booked || r.meetings)); };
  const worked = products.filter((p) => (PRODUCTS as readonly string[]).includes(p) || results(p));
  const mostHeld = Math.max(1, ...worked.map((p) => now.get(p)?.meetings ?? 0));
  const mostInterested = Math.max(1, ...data.interest.map((r) => r.interested));
  return (
    <div className="rx">
      <Card title="Results by product" tip={<Tip label="product figures">A meeting held counts for the products it was tagged with. A meeting booked counts for the products discussed on the call that booked it, else for its campaign&apos;s. Outreach and replies count for the products of their campaign, so outreach for two products counts for both.</Tip>}>
        <div className="rx-scroll"><table className="rx-table rx-even">
          <thead><tr><th className="rx-w">Product</th><th className="rx-wide">Meetings held</th><th className="rx-n">Against before</th><th className="rx-n">Meetings booked</th><th className="rx-n">Replies</th><th className="rx-n">Reply rate</th><th className="rx-n">Outreach sent</th></tr></thead>
          <tbody>{worked.map((p) => {
            const r = now.get(p) ?? zero;
            return (
              <tr key={p}>
                <td className="rx-name">{productLabel(p)}</td>
                <td><RowBar max={mostHeld} parts={[{ value: r.meetings, colour: CONTACTED, label: 'Meetings held' }]} /></td>
                <td className="rx-n"><Moved now={r.meetings} before={before.get(p)?.meetings ?? 0} /></td>
                <td className="rx-n"><Num n={r.booked} /></td>
                <td className="rx-n"><Num n={r.replies} /></td>
                <td className="rx-n">{r.sent ? pct(r.replyRate) : <span className="rx-zero">–</span>}</td>
                <td className="rx-n"><Num n={r.sent} /></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      </Card>
      <Card title="Interest in each product" tip={<Tip label="interest">CRM contacts whose product interest names the product today, owned by the pod and FO chosen above. Contacted means at least one piece of outreach went out to them in the period. Discussed on calls counts the calls whose form named the product.</Tip>}>
        {data.interest.length || data.discussed.size ? (
          <>
            <div className="rx-pad-x"><Legend items={[{ label: 'Contacted in the period', colour: CONTACTED }, { label: 'Not contacted', colour: NOT_CONTACTED }]} /></div>
            <div className="rx-scroll"><table className="rx-table rx-even">
              <thead><tr><th className="rx-w">Product</th><th className="rx-wide">Interested contacts</th><th className="rx-n">Contacted</th><th className="rx-n">Tier 1</th><th className="rx-n">Discussed on calls</th></tr></thead>
              <tbody>{products.map((p) => {
                const r = interest.get(p);
                return (
                  <tr key={p}>
                    <td className="rx-name">{productLabel(p)}</td>
                    <td>{r ? <RowBar max={mostInterested} parts={[{ value: r.contacted, colour: CONTACTED, label: 'Contacted in the period' }, { value: r.interested - r.contacted, colour: NOT_CONTACTED, label: 'Not contacted' }]} /> : <RowBar max={0} parts={[]} shown="0" />}</td>
                    <td className="rx-n">{r?.interested ? <span title={`${fmt(r.contacted)} of ${fmt(r.interested)}, was ${pct(share(r.contactedBefore, r.interested))} in the period before`}>{pct(share(r.contacted, r.interested))}</span> : <span className="rx-zero">–</span>}</td>
                    <td className="rx-n"><Num n={r?.tier1 ?? 0} /></td>
                    <td className="rx-n"><Num n={data.discussed.get(p) ?? 0} /></td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          </>
        ) : <Empty>No CRM contact names a product interest for this choice, and no call discussed one.</Empty>}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ Calls */

const OUTCOME_SHADES = ['#24735e', '#5f6f69', '#98a59f', '#c4cbc6', '#dfe5e0', '#b3ddcc', '#82c4ac'];

export function CallsView({ data, timezone, nav, links, unmatchedControls }: { data: CallReport; timezone: string; nav: ReportNav; links: { call: (id: string) => string; page: (patch: { page?: number; upage?: number }) => string } | null; unmatchedControls?: ((c: CallListRow) => { rep: ReactNode; contact: ReactNode }) | null }) {
  const t = data.totals, b = data.previous;
  const maxDials = Math.max(1, ...data.byRep.map((r) => r.dials));
  const outcomes = data.byOutcome;
  const outcomeTotal = outcomes.reduce((n, o) => n + o.count, 0);
  const hoursShown = [...data.bestHours].sort((x, y) => Number(x.slot) - Number(y.slot));
  const topRate = Math.max(0.0001, ...hoursShown.map((h) => h.rate));
  const best = [...hoursShown].sort((x, y) => y.rate - x.rate).slice(0, 2).map((h) => h.slot);
  const hourWords = (slot: number | string) => { const h = Number(slot); return `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`; };
  const Pager = ({ page, pages, total, shown, go }: { page: number; pages: number; total: number; shown: number; go: (n: number) => string }) => (total > shown || page > 1 ? <div className="rx-foot">Showing {fmt((page - 1) * CALLS_PAGE + 1)} to {fmt((page - 1) * CALLS_PAGE + shown)} of {fmt(total)}{links && page > 1 ? <Go nav={nav} to={go(page - 1)} className="rx-btn">Previous</Go> : null}{links && page < pages ? <Go nav={nav} to={go(page + 1)} className="rx-btn">Next</Go> : null}</div> : null);
  return (
    <div className="rx">
      <div className="rx-stats rx-5">
        <Stat label="Calls out" value={fmt(t.dials)} change={<Moved now={t.dials} before={b?.dials} />} />
        <Stat label="Connects" value={fmt(t.connects)} change={<Moved now={t.connects} before={b?.connects} />} />
        <Stat label="Connect rate" value={t.dials ? pct(t.connectRate) : '–'} change={t.dials && b?.dials ? <Moved now={t.connectRate} before={b.connectRate} rate /> : null} />
        <Stat label="Meetings booked" value={fmt(t.meetings)} change={<Moved now={t.meetings} before={b?.meetings} />} />
        <Stat label="Talk time" value={hours(t.talkSec)} change={<Moved now={t.talkSec} before={b?.talkSec} show={hours} />} />
      </div>
      {t.formsOutstanding ? <p className="rx-card rx-alert"><span className="rx-red"><b>{fmt(t.formsOutstanding)}</b> post-call {t.formsOutstanding === 1 ? 'form is' : 'forms are'} waiting now.</span></p> : null}
      <Card title="By rep">
        <div className="rx-pad-x"><Legend items={[{ label: 'Connected', colour: '#24735e' }, { label: 'Not connected', colour: '#b3ddcc' }]} /></div>
        {data.byRep.length ? (
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>Rep</th><th className="rx-wide">Calls out</th><th className="rx-n">Connect rate</th><th className="rx-n">Talk time</th><th className="rx-n">Meetings booked</th><th className="rx-n">Forms waiting</th></tr></thead>
            <tbody>{data.byRep.map((r) => (
              <tr key={r.userId}>
                <td className="rx-name"><Who name={r.name} /></td>
                <td><RowBar max={maxDials} parts={[{ value: r.connects, colour: '#24735e', label: 'Connected' }, { value: Math.max(0, r.dials - r.connects), colour: '#b3ddcc', label: 'Not connected' }]} /></td>
                <td className="rx-n">{r.dials ? pct(r.connectRate) : '–'}</td><td className="rx-n">{hours(r.talkSec)}</td><td className="rx-n"><Num n={r.meetings} /></td><td className="rx-n"><Num n={r.formsOutstanding} red /></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No calls in this period</Empty>}
      </Card>
      <div className="rx-two rx-even-two">
        <Card title="How calls ended">
          {outcomeTotal ? (
            <div className="rx-pad">
              <div className="rx-stack">{outcomes.map((o, i) => <span key={o.key} title={`${o.label}: ${fmt(o.count)}`} style={{ flex: `${o.count} 1 0`, background: OUTCOME_SHADES[i % OUTCOME_SHADES.length] }} />)}</div>
              <ul className="rx-keys">{outcomes.map((o, i) => <li key={o.key}><span className="rx-swatch" style={{ background: OUTCOME_SHADES[i % OUTCOME_SHADES.length] }} /><span>{o.label}</span><b>{fmt(o.count)}</b><span className="rx-mut">{pct(share(o.count, outcomeTotal))}</span></li>)}</ul>
            </div>
          ) : <Empty>No call forms in this period</Empty>}
        </Card>
        <Card title="Best hours" aside="share of calls answered">
          {hoursShown.length ? (
            <div className="rx-hours">{hoursShown.map((h) => (
              <div key={h.slot} className="rx-hour" title={`${fmt(h.connects)} of ${fmt(h.dials)} calls answered`}>
                <b>{pct(h.rate)}</b>
                <span className="rx-hour-col"><span style={{ height: `${Math.max(4, (h.rate / topRate) * 100)}%`, background: best.includes(h.slot) ? '#24735e' : '#b3ddcc' }} /></span>
                <span>{hourWords(h.slot)}</span>
              </div>
            ))}</div>
          ) : <Empty>Not enough calls out yet</Empty>}
        </Card>
      </div>
      <Card title="Calls" aside={plural(data.callsTotal, 'call')}>
        {data.calls.length ? (
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>When</th><th>Rep</th><th>Who</th><th>Result</th><th className="rx-n">Talk</th></tr></thead>
            <tbody>{data.calls.map((c) => {
              const who = c.subject ? `${c.subject.firstName} ${c.subject.lastName}`.trim() || 'No name' : null;
              return (
                <tr key={c.id}>
                  <td>{links ? <Go nav={nav} to={links.call(c.id)} className="rx-link">{formatInstant(c.startedAt ?? c.createdAt, timezone)}</Go> : formatInstant(c.startedAt ?? c.createdAt, timezone)}</td>
                  <td>{c.user ? <Who name={c.user.name} /> : <span className="rx-mut">No rep yet</span>}</td>
                  <td className="rx-name">{who ? <>{links && c.subject ? <Go nav={nav} to={c.subject.href} className="rx-link">{who}</Go> : who}<span className="rx-sub">{[c.subject?.companyName, c.audience === 'SANDBOX' ? 'Cold' : null].filter(Boolean).join(' · ')}</span></> : (c.direction === 'OUTBOUND' ? c.toNumber : c.fromNumber) ?? '–'}</td>
                  <td>{c.form ? data.outcomes.find((o) => o.key === c.form!.outcome)?.label ?? 'Other' : callStatusWords(c)}{c.direction === 'INBOUND' ? <span className="rx-sub">Call in</span> : null}</td>
                  <td className="rx-n">{c.talkSec ? `${Math.floor(c.talkSec / 60)}:${String(c.talkSec % 60).padStart(2, '0')}` : '–'}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <Empty>No calls in this period</Empty>}
        {links ? <Pager page={data.page} pages={data.pages} total={data.callsTotal} shown={data.calls.length} go={(n) => links.page({ page: n })} /> : null}
      </Card>
      {data.unmatchedTotal ? (
        <Card title="Not matched yet" aside={plural(data.unmatchedTotal, 'call')}>
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>When</th><th>From</th><th>To</th><th>Rep</th><th>Who</th></tr></thead>
            <tbody>{data.unmatched.map((c) => {
              const controls = unmatchedControls?.(c) ?? null;
              return (
                <tr key={c.id}>
                  <td>{formatInstant(c.startedAt ?? c.createdAt, timezone)}</td>
                  <td className="rx-num">{c.fromNumber ?? '–'}</td><td className="rx-num">{c.toNumber ?? '–'}</td>
                  <td>{c.user ? <Who name={c.user.name} /> : controls?.rep ?? <span className="rx-mut">No rep yet</span>}</td>
                  <td>{c.subject ? <>{`${c.subject.firstName} ${c.subject.lastName}`.trim()}<span className="rx-sub">Contact found, rep missing</span></> : controls?.contact ?? <span className="rx-mut">Nobody found for this number</span>}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
          {links ? <Pager page={data.unmatchedPage} pages={data.unmatchedPages} total={data.unmatchedTotal} shown={data.unmatched.length} go={(n) => links.page({ upage: n })} /> : null}
        </Card>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ LinkedIn */

export function LinkedInView({ reports }: { reports: Reports }) {
  const li = reports.linkedin;
  const rows = li.byRep.filter((x) => x.requests || x.messages || x.replies || x.open);
  const t = li.totals;
  return (
    <div className="rx">
      <div className="rx-stats rx-4">
        <Stat label="Requests sent" value={fmt(t.requests)} />
        <Stat label="Acceptance rate" value={t.requests ? pct(t.acceptanceRate) : '–'} />
        <Stat label="Messages sent" value={fmt(t.messages)} />
        <Stat label="Replies" value={fmt(t.replies)} />
      </div>
      <Card title="By rep" tip={<Tip label="LinkedIn figures">From the LinkedIn Console. Accepted counts requests sent in this period that have been accepted so far. Replies here are part of Replies on Overview.</Tip>}>
        {rows.length ? (
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>Rep</th><th className="rx-n">Requests sent</th><th className="rx-n">Accepted</th><th className="rx-n rx-w">Acceptance rate</th><th className="rx-n">Messages sent</th><th className="rx-n">Replies</th><th className="rx-n">Open tasks</th><th className="rx-n">Overdue</th></tr></thead>
            <tbody>
              {rows.map((x) => (
                <tr key={x.key}>
                  <td className="rx-name"><Who name={x.label} /></td>
                  <td className="rx-n"><Num n={x.requests} /></td><td className="rx-n"><Num n={x.accepted} /></td><td className="rx-n"><Share n={x.accepted} of={x.requests} /></td>
                  <td className="rx-n"><Num n={x.messages} /></td><td className="rx-n"><Num n={x.replies} /></td><td className="rx-n"><Num n={x.open} /></td><td className="rx-n"><Num n={x.overdue} red /></td>
                </tr>
              ))}
              {rows.length > 1 ? <tr className="rx-total"><td>Everyone</td><td className="rx-n">{fmt(t.requests)}</td><td className="rx-n">{fmt(t.accepted)}</td><td className="rx-n"><Share n={t.accepted} of={t.requests} /></td><td className="rx-n">{fmt(t.messages)}</td><td className="rx-n">{fmt(t.replies)}</td><td className="rx-n">{fmt(t.open)}</td><td className="rx-n"><Num n={t.overdue} red /></td></tr> : null}
            </tbody>
          </table></div>
        ) : <Empty>No LinkedIn activity in this period</Empty>}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ Cold outreach */

export function ColdView({ reports }: { reports: Reports }) {
  const cold = reports.cold;
  if (!cold) return <div className="rx"><Empty>No cold outreach in this period</Empty></div>;
  const f = cold.funnel;
  const stages = [
    { label: 'Added', value: f.added },
    { label: 'Claimed', value: f.claimed },
    { label: 'Worked', value: f.worked },
    { label: 'Connected', value: f.connected },
    { label: 'Meeting booked', value: f.booked },
    { label: 'Moved to CRM', value: f.moved },
  ];
  const max = Math.max(1, ...stages.map((s) => s.value));
  const most = Math.max(1, ...cold.byRep.map((r) => r.worked));
  return (
    <div className="rx">
      <Card title="Cold outreach funnel" tip={<Tip label="the funnel">Contacts, each counted once per stage. Under each stage is the share carried over from the stage before.</Tip>}>
        <div className="rx-scroll"><div className="rx-funnel">{stages.map((s, i) => (
          <div key={s.label} className="rx-step">
            <span className="rx-step-col"><span style={{ height: `${Math.max(3, (s.value / max) * 100)}%` }} /></span>
            <b>{fmt(s.value)}</b>
            <span className="rx-step-name">{s.label}</span>
            <span className="rx-sub">{i ? `${stages[i - 1].value ? pct(share(s.value, stages[i - 1].value)) : '–'} of ${stages[i - 1].label.toLowerCase()}` : f.fromBellwether ? `${fmt(f.fromBellwether)} from Bellwether` : ' '}</span>
          </div>
        ))}</div></div>
        <div className="rx-foot">Left along the way: <b>{fmt(f.optedOut)}</b> opted out · <b>{fmt(f.removed)}</b> removed</div>
      </Card>
      <Card title="By rep">
        <div className="rx-pad-x"><Legend items={[{ label: 'Connected', colour: '#24735e' }, { label: 'Worked, not connected', colour: '#b3ddcc' }]} /></div>
        {cold.byRep.length ? (
          <div className="rx-scroll"><table className="rx-table">
            <thead><tr><th>Rep</th><th className="rx-wide">Worked</th><th className="rx-n">Claimed</th><th className="rx-n">Connected</th><th className="rx-n">Meeting booked</th><th className="rx-n">Moved to CRM</th></tr></thead>
            <tbody>{cold.byRep.map((r) => (
              <tr key={r.key}>
                <td className="rx-name">{r.key === 'none' ? r.label : <Who name={r.label} />}</td>
                <td><RowBar max={most} parts={[{ value: r.connected, colour: '#24735e', label: 'Connected' }, { value: Math.max(0, r.worked - r.connected), colour: '#b3ddcc', label: 'Worked, not connected' }]} /></td>
                <td className="rx-n"><Num n={r.claimed} /></td><td className="rx-n"><Num n={r.connected} /></td><td className="rx-n"><Num n={r.booked} /></td><td className="rx-n"><Num n={r.moved} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty>No cold outreach in this period</Empty>}
      </Card>
    </div>
  );
}

/** Each person's overdue work in a few words: "7 emails · 5 calls · 2 LinkedIn". */
export function overdueWhat(o: PersonOverdue | undefined): string {
  if (!o) return '';
  return [o.byChannel.EMAIL ? plural(o.byChannel.EMAIL, 'email') : null, o.byChannel.CALL ? plural(o.byChannel.CALL, 'call') : null, o.byChannel.LINKEDIN ? `${fmt(o.byChannel.LINKEDIN)} LinkedIn` : null].filter(Boolean).join(' · ');
}
