'use client';

import { useFilterNavigation } from '@/components/filter-navigation';
import clsx from 'clsx';

type Props = {
  pods: { id: string; name: string }[];
  fos: { id: string; name: string; podIds: string[] }[];
  podId: string | null;
  foUserId: string | null;
  mode: 'list' | 'flow';
};

/** Pod / FO filters and the list-vs-flow toggle. All state lives in the URL. */
export function TaskFilters({ pods, fos, podId, foUserId, mode }: Props) {
  const navigate = useFilterNavigation();

  const update = (patch: Record<string, string | null>) => {
    navigate((next) => {
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      // "All pods" / "All FOs" is a choice: kept in the URL as an empty value so it outlives the default.
      else if (k === 'pod' || k === 'fo') next.set(k, '');
      else next.delete(k);
    }
    next.delete('task');
    next.delete('next');
    next.delete('flash');
    });
  };

  const visibleFos = podId ? fos.filter((f) => f.podIds.includes(podId) || f.podIds.length === 0) : fos;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {pods.length ? (
        <select value={podId ?? ''} onChange={(e) => update({ pod: e.target.value || null, fo: null })} aria-label="Filter by pod" className="!w-auto !py-1.5 !text-[12.5px]">
          <option value="">All pods</option>
          {pods.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      ) : null}
      {fos.length ? (
        <select value={foUserId ?? ''} onChange={(e) => update({ fo: e.target.value || null })} aria-label="Filter by FO" className="!w-auto !py-1.5 !text-[12.5px]">
          <option value="">All FOs</option>
          {visibleFos.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      ) : null}
      <div data-teach="task-flow" className="inline-flex h-10 items-stretch gap-1 rounded-lg bg-[#eceeea] p-1 text-[12.5px]">
        {(['list', 'flow'] as const).map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={mode === m}
            onClick={() => update({ mode: m === 'flow' ? 'flow' : null })}
            className={clsx('rounded-md px-3 font-medium transition', mode === m ? 'bg-white text-ink-900 shadow-[0_1px_2px_rgba(25,43,41,0.12)]' : 'text-ink-600 hover:text-ink-900')}
          >
            {m === 'list' ? 'List' : 'Task flow'}
          </button>
        ))}
      </div>
    </div>
  );
}
