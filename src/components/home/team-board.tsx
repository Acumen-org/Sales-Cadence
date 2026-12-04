import Link from 'next/link';
import { barColour } from '@/lib/bar-colour';
import { formatLocalDate } from '@/lib/dates';
import { weekTotal, type TeamRow } from '@/lib/home-query';
import { Avatar, Surface } from '@/components/ui';
import { InfoTip } from '@/components/info-tip';

/**
 * The board's fixed columns, in pixels, after the FO (B185). At 1280px, with the 232px sidebar and
 * the page's margins, what is left is the week: its bar and the words beside it, never under 330px.
 */
export const TEAM_BOARD_WIDTHS = { fo: 216, replies: 88, meetings: 96, calls: 80, forms: 124 } as const;

/** One figure on the board, right-aligned in its column; zero is quiet so the eye lands on work. */
function Figure({ value }: { value: number }) {
  return value ? <span className="font-medium text-ink-900">{value.toLocaleString('en-US')}</span> : <span className="text-ink-300">0</span>;
}

type Week = Pick<TeamRow, 'done' | 'overdue' | 'today' | 'later'>;

/**
 * An FO's week in one place (owner, 2 Dec 2026: four more columns of figures were hard to read): how
 * much is done out of the week's total, the bar, and beside it what is left as words. The total is
 * exactly done + overdue + due today + later, so "X of Y" can still be checked at a glance; a part
 * that is zero is not written. Overdue is the one figure in red.
 */
function WeekProgress({ week, overdueHref }: { week: Week; /** Where the red overdue figure goes: that person's overdue tasks (owner, 4 Dec 2026). */ overdueHref: string }) {
  const total = weekTotal(week);
  const pct = total ? Math.min(100, Math.round((week.done / total) * 100)) : 0;
  const left = [
    week.overdue ? <Link key="overdue" href={overdueHref} title="Open the overdue tasks" className="font-medium text-red-700 underline decoration-red-700/30 underline-offset-[3px] hover:decoration-red-700">{week.overdue.toLocaleString('en-US')} overdue</Link> : null,
    week.today ? <span key="today" className="text-ink-900">{week.today.toLocaleString('en-US')} due today</span> : null,
    week.later ? <span key="later">{week.later.toLocaleString('en-US')} later</span> : null,
  ].filter(Boolean);
  return <div className="min-w-0">
    <div className="mb-2 flex items-baseline justify-between gap-4 text-[13.5px] tabular-nums text-ink-600">
      <span className="shrink-0"><span className="font-medium text-ink-900">{week.done.toLocaleString('en-US')}</span> of {total.toLocaleString('en-US')} done</span>
      <span className="flex min-w-0 flex-wrap justify-end gap-x-3 text-[13px] text-ink-500">{left.length ? left : 'Nothing left this week'}</span>
    </div>
    <div className="h-2 overflow-hidden rounded-full bg-line" role="img" aria-label={`${pct}% of this week's steps done`}><div className="h-full rounded-full transition-[width,background-color]" style={{ width: `${pct}%`, background: barColour(pct / 100) }} /></div>
  </div>;
}

/** How long the oldest waiting form has waited: "2 h", "3 d". */
export function waitedWords(since: Date, now = new Date()): string {
  const hours = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 3_600_000));
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

/**
 * The week's board, Monday to Sunday, CRM and cold work together with no distinction (B031). Each FO
 * with anything this week is a row; a rep with nothing simply has no row (B032). The week's work is
 * one column: the bar and its parts. Then four figures for what came of it: replies, meetings held
 * (those booked under them, never added), calls made, and the post-call forms still waiting, with the
 * oldest one's age (N046). An FO's name opens their tasks.
 */
export function TeamBoard({ rows, week, title, now = new Date() }: { rows: TeamRow[]; week: { from: string; to: string }; title: string; now?: Date }) {
  const total = rows.reduce(
    (a, r) => ({ done: a.done + r.done, overdue: a.overdue + r.overdue, today: a.today + r.today, later: a.later + r.later, replies: a.replies + r.replies, meetings: a.meetings + r.meetings, booked: a.booked + r.booked, calls: a.calls + r.calls, formsWaiting: a.formsWaiting + r.formsWaiting }),
    { done: 0, overdue: 0, today: 0, later: 0, replies: 0, meetings: 0, booked: 0, calls: 0, formsWaiting: 0 },
  );
  const w = TEAM_BOARD_WIDTHS;
  const head = 'whitespace-nowrap px-4 py-2.5 text-right font-medium';
  const cell = 'px-4 py-3.5 text-right align-top text-[15px] tabular-nums';
  const sub = 'block text-[12px] font-normal text-ink-500';
  const figures = (r: typeof total & { oldestFormAt?: Date | null }) => <>
    <td className={cell}><Figure value={r.replies} /></td>
    <td className={cell}><Figure value={r.meetings} />{r.booked ? <span className={sub}>{r.booked} booked</span> : null}</td>
    <td className={cell}><Figure value={r.calls} /></td>
    <td className={`${cell} pr-5`}><Figure value={r.formsWaiting} />{r.formsWaiting && r.oldestFormAt ? <span className={sub}>oldest {waitedWords(r.oldestFormAt, now)}</span> : null}</td>
  </>;
  return (
    <Surface flush>
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 py-4">
        <h2 className="text-[15px] font-semibold text-ink-900">{title}</h2>
        <p className="text-[13px] text-ink-500">{formatLocalDate(week.from)} to {formatLocalDate(week.to)}</p>
      </div>
      <table className="w-full table-fixed border-collapse text-[15px]">
        <colgroup><col style={{ width: w.fo }} /><col /><col style={{ width: w.replies }} /><col style={{ width: w.meetings }} /><col style={{ width: w.calls }} /><col style={{ width: w.forms }} /></colgroup>
        <thead>
          <tr className="border-y border-line bg-[#fafbf9] text-[12px] text-ink-500">
            <th className="px-5 py-2.5 text-left font-medium">FO</th>
            <th className="px-4 py-2.5 text-left font-medium">This week</th>
            <th className={head}>Replies</th>
            <th className={head} title="Meetings held this week; those booked are under the figure">Meetings</th>
            <th className={head} title="Calls made this week">Calls</th>
            <th className={`${head} pr-5`}><span className="inline-flex items-center">Forms waiting<InfoTip title="Forms waiting">Calls that have ended but still need their short form, as of now. Nobody can place another call until their own form is filled in.</InfoTip></span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.id} className="border-b border-line/70 transition last:border-b-0 hover:bg-canvas/60">
              <td className="px-5 py-3.5 align-top">
                <div className="flex items-center gap-3">
                  <Avatar name={t.name} shape="circle" size={32} />
                  <span className="min-w-0">
                    <Link href={`/tasks?tab=${t.overdue ? 'overdue' : t.today ? 'today' : 'upcoming'}&pod=&fo=${t.id}`} aria-label={`${t.name}'s tasks`} title={`${t.name}'s tasks`} className="block truncate text-[14.5px] font-medium text-ink-900 hover:text-brand-700 hover:underline">{t.name}</Link>
                    {t.pod ? <span className="block truncate text-[12.5px] text-ink-500">{t.pod}</span> : null}
                  </span>
                </div>
              </td>
              <td className="px-4 py-3.5 align-top">{weekTotal(t) ? <WeekProgress week={t} overdueHref={`/tasks?tab=overdue&pod=&fo=${t.id}`} /> : <span className="text-[13.5px] text-ink-400">Nothing planned</span>}</td>
              {figures(t)}
            </tr>
          ))}
          {!rows.length ? <tr><td colSpan={6} className="px-5 py-8 text-center text-[14px] text-ink-500">Nothing planned for anyone this week</td></tr> : null}
        </tbody>
        {rows.length > 1 ? (
          <tfoot>
            <tr className="border-t border-line bg-[#fafbf9] text-ink-700">
              <td className="px-5 py-3.5 align-top text-[14.5px] font-medium text-ink-900">Everyone</td>
              <td className="px-4 py-3.5 align-top">{weekTotal(total) ? <WeekProgress week={total} overdueHref="/tasks?tab=overdue&pod=&fo=" /> : null}</td>
              {figures(total)}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </Surface>
  );
}
