import Link from 'next/link';
import { diffDays, type LocalDate } from '@/lib/dates';
import type { PersonOverdue } from '@/lib/overdue-by-person';
import { Avatar, Surface } from '@/components/ui';
import { InfoTip } from '@/components/info-tip';

type Person = { id: string; name: string; podIds: string[] };

const daysLate = (oldest: LocalDate | null, today: LocalDate) => (oldest ? diffDays(oldest, today) : 0);
const lateWords = (n: number) => `${n} ${n === 1 ? 'day' : 'days'} late`;
const what = (o: PersonOverdue | undefined) => (o ? [o.byChannel.EMAIL ? `${o.byChannel.EMAIL} ${o.byChannel.EMAIL === 1 ? 'email' : 'emails'}` : null, o.byChannel.CALL ? `${o.byChannel.CALL} ${o.byChannel.CALL === 1 ? 'call' : 'calls'}` : null, o.byChannel.LINKEDIN ? `${o.byChannel.LINKEDIN} LinkedIn` : null].filter(Boolean).join(' · ') : '');

/**
 * Tasks > Overdue for admins, Biz Ops and pod leaders (owner, 4 Dec 2026: "see what tasks are
 * overdue for a person, directly in the tasks section"): everyone's overdue work at a glance, most
 * first. A name or a figure opens that person's overdue tasks; the counts are the ones their own
 * Overdue tab shows.
 */
export function OverdueByPerson({ people, overdue, pods, today, href }: { people: Person[]; overdue: Map<string, PersonOverdue>; pods: { id: string; name: string }[]; today: LocalDate; href: (foUserId: string) => string }) {
  const podName = new Map(pods.map((p) => [p.id, p.name]));
  const rows = people.map((p) => ({ ...p, o: overdue.get(p.id) })).sort((a, b) => (b.o?.overdue ?? 0) - (a.o?.overdue ?? 0) || daysLate(b.o?.oldest ?? null, today) - daysLate(a.o?.oldest ?? null, today) || a.name.localeCompare(b.name));
  const total = rows.reduce((n, r) => n + (r.o?.overdue ?? 0), 0);
  return (
    <Surface flush>
      <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
        <h2 className="inline-flex items-center text-[15px] font-semibold text-ink-900">Overdue by person<InfoTip title="Overdue by person">Each person&apos;s overdue tasks as of today, the same count their own Overdue tab shows. Click a name or a number to see their list.</InfoTip></h2>
        <span className="text-[13px] tabular-nums text-ink-500">{total} overdue in all</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse text-[13.5px]">
          <thead><tr className="border-y border-line bg-[#fafbf9] text-[12px] text-ink-500"><th className="px-5 py-2.5 text-left font-medium">Person</th><th className="px-4 py-2.5 text-left font-medium">Pod</th><th className="px-4 py-2.5 text-right font-medium">Overdue</th><th className="px-4 py-2.5 text-right font-medium">Oldest</th><th className="px-5 py-2.5 text-left font-medium">What</th></tr></thead>
          <tbody>{rows.map((r) => {
            const n = r.o?.overdue ?? 0;
            return (
              <tr key={r.id} className="border-b border-line/70 last:border-b-0 hover:bg-canvas/60">
                <td className="px-5 py-2.5"><Link href={href(r.id)} className="inline-flex items-center gap-2.5 font-medium text-ink-900 hover:text-brand-700"><Avatar name={r.name} shape="circle" size={26} />{r.name}</Link></td>
                <td className="px-4 py-2.5 text-ink-600">{r.podIds.map((id) => podName.get(id)).filter(Boolean).join(', ') || <span className="text-ink-400">No pod</span>}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{n ? <Link href={href(r.id)} className="font-medium text-red-700 underline decoration-red-700/30 underline-offset-[3px] hover:decoration-red-700">{n}</Link> : <span className="text-ink-300">0</span>}</td>
                <td className="px-4 py-2.5 text-right tabular-nums text-ink-600">{n ? lateWords(daysLate(r.o!.oldest, today)) : <span className="text-ink-300">–</span>}</td>
                <td className="px-5 py-2.5 text-ink-600">{what(r.o) || <span className="text-ink-300">–</span>}</td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
    </Surface>
  );
}

/** With one person picked on Overdue: who, how much and how late, and the way back to everyone. */
export function OverdueFor({ person, overdue, pods, today, everyone }: { person: Person; overdue: PersonOverdue | undefined; pods: { id: string; name: string }[]; today: LocalDate; everyone: string }) {
  const n = overdue?.overdue ?? 0;
  return (
    <Surface>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <span className="inline-flex items-center gap-3"><Avatar name={person.name} shape="circle" size={34} /><span><span className="block text-[15px] font-semibold text-ink-900">{person.name}</span><span className="block text-[12.5px] text-ink-500">{person.podIds.map((id) => pods.find((p) => p.id === id)?.name).filter(Boolean).join(', ') || 'No pod'}</span></span></span>
        <span className="text-[14px]">{n ? <><span className="font-medium text-red-700">{n} overdue</span><span className="text-ink-500">, the oldest {lateWords(daysLate(overdue!.oldest, today))}</span></> : <span className="text-ink-500">Nothing overdue</span>}</span>
        <Link href={everyone} className="btn-secondary btn-sm ml-auto">Show everyone</Link>
      </div>
    </Surface>
  );
}
