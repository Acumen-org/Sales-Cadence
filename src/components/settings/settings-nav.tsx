import Link from 'next/link';
import clsx from 'clsx';

export type SettingsGroup = { label: string; items: { key: string; label: string; count?: number }[] };

/**
 * Settings, grouped by what an admin is looking for (owner, 2 Dec 2026: fourteen tabs in one row ran
 * off the page and sat in no order). A list down the side: the group's name, then its pages. The page
 * that is open is marked by a rule and full ink, not a filled shape.
 */
export function SettingsNav({ groups, current }: { groups: SettingsGroup[]; current: string }) {
  return (
    <nav aria-label="Settings" className="surface p-3 lg:sticky lg:top-4">
      <div className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-4 lg:block lg:space-y-5">
        {groups.map((group) => (
          <div key={group.label}>
            <div className="px-3 pb-1.5 text-[11.5px] font-medium text-ink-400">{group.label}</div>
            <ul>
              {group.items.map((item) => {
                const active = item.key === current;
                return (
                  <li key={item.key}>
                    <Link
                      href={`/settings?tab=${item.key}`}
                      aria-current={active ? 'page' : undefined}
                      className={clsx('flex items-baseline justify-between gap-2 border-l-2 px-3 py-1.5 text-[13.5px] transition-colors', active ? 'border-brand-600 font-medium text-ink-900' : 'border-transparent text-ink-600 hover:text-ink-900')}
                    >
                      {item.label}
                      {typeof item.count === 'number' ? <span className="text-[12.5px] font-normal tabular-nums text-ink-500">{item.count}</span> : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </nav>
  );
}
