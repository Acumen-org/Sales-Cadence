import Link from 'next/link';
import { Avatar, Badge, type BadgeTone, Count, PersonName } from '@/components/ui';

export type TreePerson = {
  id: string;
  name: string;
  jobTitle: string | null;
  dnd: boolean;
  optedOut: boolean;
  enrollment: { status: string; label: string; tone: BadgeTone; foName: string; stepIndex: number; steps: number } | null;
  lastTouch: string | null;
  touches: number;
};
/** Title bands describe known titles, without claiming a reporting relationship. */
export function OrgTree({ everyone }: { everyone: TreePerson[] }) {
  const bands = [
    { label: 'Executive titles', match: /\b(chief|ceo|cfo|cio|cto|coo|cmo|president|founder|owner|partner)\b/i },
    { label: 'Leadership titles', match: /\b(vp|vice president|director|head)\b/i },
    { label: 'Management titles', match: /\b(manager|lead)\b/i },
    { label: 'Other titles', match: /\S/ },
    { label: 'Title missing', match: /^$/ },
  ];
  const grouped = bands.map((band, index) => ({
    ...band,
    people: everyone.filter((person) => bands.findIndex((b) => b.match.test(person.jobTitle?.trim() ?? '')) === index)
      .sort((a, b) => (a.jobTitle ?? '').localeCompare(b.jobTitle ?? '') || a.name.localeCompare(b.name)),
  })).filter((band) => band.people.length);

  return <div className="space-y-5">
    {grouped.map((band) => <section key={band.label} className="space-y-2.5">
      <div className="flex items-center gap-3"><h4 className="text-[13px] font-medium text-ink-600">{band.label}</h4><span className="text-[13px] tabular-nums text-ink-500">{band.people.length}</span><div className="h-px flex-1 bg-line" /></div>
      <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">{band.people.map((p) => <article key={p.id} className="rounded-xl border border-line bg-white px-3.5 py-3">
        <div className="flex items-start gap-2.5">
          <Avatar name={p.name} shape="circle" size={30} />
          <div className="min-w-0 flex-1">
            <Link href={`/people/${p.id}`} className="block truncate text-[13.5px] font-medium text-ink-900 hover:text-brand-700 hover:underline">{p.name}</Link>
            <div className="truncate text-[12.5px] text-ink-500">{p.jobTitle ?? 'Title missing'}</div>
          </div>
          {p.dnd || p.optedOut ? <Badge tone="red">Do not contact</Badge> : p.enrollment ? <Badge tone={p.enrollment.tone}>{p.enrollment.label}</Badge> : null}
        </div>
        {/* One quiet line: how often they were reached, when last, and by whom. */}
        <div className="mt-2 border-t border-line pt-2 text-[12px] text-ink-500">
          {p.touches ? <><Count value={p.touches} className="!font-normal text-ink-700" /> touch{p.touches === 1 ? '' : 'es'}{p.lastTouch ? ` · last ${p.lastTouch}` : ''}</> : 'Not contacted yet'}{p.enrollment ? <> · <PersonName name={p.enrollment.foName} size={18} /></> : null}
        </div>
      </article>)}</div>
    </section>)}
  </div>;
}
