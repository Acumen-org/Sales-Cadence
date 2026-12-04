import Link from 'next/link';
import type { ReactNode } from 'react';
import { ACTION_LABELS } from '@/lib/sequences/steps';
import { formatInstant, formatLocalDate } from '@/lib/dates';
import { REPEAT_LABELS } from '@/lib/next-actions';
import { refOf, subjectHref } from '@/lib/subject';
import type { NextActionListRow } from '@/lib/tasks-query';
import { ActionIcon, IconRefresh } from '@/components/icons';
import { Avatar, Badge, Notice, PersonName, RecordFields, Surface } from '@/components/ui';
import { SubjectBadges } from '@/components/subject-badges';
import type { Cue } from '@/lib/sandbox/cues';
import { NextActionControls } from './next-action-controls';
import { InfoTip } from '@/components/info-tip';

/*
 * Tasks created for a person or a cold contact, outside any campaign (next actions), as the Tasks
 * screen lists and opens them. Both kinds share these: rows carry no tag, and every link goes
 * through the subject layer, so a cold contact's opens its own page, never /people (PLAN 8.13).
 */

/** Whoever the row is about: the CRM person, or the cold contact. */
export function nextSubject(n: Pick<NextActionListRow, 'person' | 'sandboxContact'>) {
  const who = n.person ?? n.sandboxContact;
  return { name: (who ? `${who.firstName} ${who.lastName}`.trim() || who.email : null) || 'Unnamed', firstName: who?.firstName ?? '', who };
}

const dueLabel = (due: string, today: string) => (due === today ? 'Today' : formatLocalDate(due));

/** A group of the Tasks list: what it holds, how many, and one line on where they come from. */
export function GroupHeader({ title, count, hint }: { title: string; count: number; hint?: string }) {
  return <div className="border-b border-line bg-canvas/70 px-3 py-2">
    <div className="flex items-center gap-2"><span className="text-[12px] font-semibold text-ink-800">{title}</span>{hint ? <InfoTip title={title}>{hint}</InfoTip> : null}<span className="text-[12px] tabular-nums text-ink-500">{count}</span></div>
  </div>;
}

/**
 * Follow-ups a rep set by hand (after a call, or from a person's page), at the top of a tab's list:
 * whom, what to do (wrapping, never cut off), when, who set it and whose it is (owner, 13 Nov 2026).
 */
export function NextActionList({ items, selectedId, today, showFo, href, setBy = {} }: { items: NextActionListRow[]; selectedId: string | null; today: string; showFo: boolean; href: (id: string) => string; /** User id to name, for "Set by Bryan". */ setBy?: Record<string, string> }) {
  return <div className="border-b border-line">
    <GroupHeader title="Follow-ups set by reps" count={items.length} hint="Set by hand after a call or on a person's page. They are not part of a campaign." />
    <ul className="divide-y divide-line">{items.map((n) => {
      const name = nextSubject(n).name;
      return <li key={n.id}>
        <Link href={href(n.id)} prefetch={false} aria-current={n.id === selectedId ? 'true' : undefined} className={`flex items-start gap-3 px-3 py-2.5 transition hover:bg-brand-50/50 ${n.id === selectedId ? 'bg-brand-50' : ''}`}>
          <Avatar name={name} shape="circle" size={30} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink-900">{name}</span><span className={`shrink-0 text-[12px] ${n.state === 'OPEN' && n.dueDate < today ? 'text-red-700' : 'text-ink-500'}`}>{n.state === 'OPEN' ? dueLabel(n.dueDate, today) : 'Done'}</span></span>
            <span className="mt-0.5 flex items-start gap-1.5 text-[12.5px] text-ink-700"><span className="mt-0.5 shrink-0 text-ink-500"><ActionIcon action={n.kind === 'MEETING' ? 'MEETING' : n.action} size={12} /></span><span className="line-clamp-2 break-words">{n.label}</span>{n.repeat !== 'NONE' ? <span className="mt-0.5 shrink-0 text-ink-400" title={REPEAT_LABELS[n.repeat]}><IconRefresh size={11} /></span> : null}</span>
            <span className="mt-0.5 flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap text-[11.5px] text-ink-500">{n.createdById && setBy[n.createdById] ? <>Set by <PersonName name={setBy[n.createdById]} size={18} className="min-w-0" /> on {formatLocalDate(n.createdAt.toISOString().slice(0, 10) as never)}</> : null}{showFo && (!n.createdById || n.createdById !== n.foUserId) ? <>for <PersonName name={n.fo.name} size={18} className="min-w-0" /></> : null}</span>
          </span>
        </Link>
      </li>;
    })}</ul>
  </div>;
}

type PanelProps = {
  item: NextActionListRow;
  today: string;
  timezone: string;
  nextUrl: string;
  nextWorkingDay: string;
  mayWork: boolean;
  /** Why this reader cannot work it (B159), said where the controls would be. */
  whyNot?: string | null;
  done?: boolean;
  workingDays?: number[];
  /** A cold contact's call: Call and "Called from another phone?" instead of Done (B161). */
  callSlot?: ReactNode;
  /** "Email bounced" or "Possible bounce" on a cold contact (N097). */
  warning?: string | null;
  /** A cold contact's warning chips (PLAN 4.0), in place of `warning`. */
  chips?: Cue[];
  /** On a cold Email next step: whether it closes itself when the rep sends from Outlook (N088). */
  closeWords?: string | null;
  /** Who set it, for the band: "Follow-up set by Alisa". */
  setByName?: string | null;
};

/** An open created task: the band says it is one and what it is; below, the person and the controls. */
export function NextActionPanel({ item: n, today, timezone, nextUrl, nextWorkingDay, mayWork, whyNot = null, done = false, workingDays = [], callSlot = null, warning = null, chips = [], closeWords = null, setByName = null }: PanelProps) {
  const { name, firstName, who } = nextSubject(n);
  const ref = refOf(n);
  const cold = !n.person;
  const overdue = !done && n.state === 'OPEN' && n.dueDate < today;
  const meeting = n.kind === 'MEETING';
  const how = meeting ? <span className="inline-flex items-center gap-1.5"><ActionIcon action="MEETING" size={14} />Meeting{n.meetingAt ? ` at ${new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit' }).format(n.meetingAt)}` : ''}</span> : <span className="inline-flex items-center gap-1.5"><ActionIcon action={n.action} size={14} />{ACTION_LABELS[n.action]}</span>;
  return <Surface flush>
    <div className="flex items-start gap-3 rounded-t-[inherit] bg-brand-900 px-5 py-3.5 text-white">
      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/10 text-[#d5e9ad]"><IconRefresh size={16} /></span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-3">
          <span className="flex-1 text-[12px] text-brand-200">{setByName ? `Follow-up set by ${setByName}` : 'Follow-up'}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-[11px] leading-none"><span className="text-white/80">{REPEAT_LABELS[n.repeat]}</span></span>
        </div>
        <div className="mt-1 break-words text-[19px] font-semibold leading-snug tracking-[-0.01em]">{n.label}</div>
      </div>
    </div>
    <header className="border-b border-line bg-gradient-to-r from-brand-50/70 to-white p-5">
      <div className="mb-4 flex items-center gap-3"><Avatar name={name} shape="circle" size={44} /><div>{ref ? <Link href={subjectHref(ref)} className="text-xl font-semibold tracking-tight hover:text-brand-700">{name}</Link> : <span className="text-xl font-semibold tracking-tight">{name}</span>}<div className="mt-1 text-sm text-ink-500">{who?.jobTitle ?? 'Title missing'}</div></div><div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">{cold ? <Badge tone="sky">Cold contact</Badge> : null}{chips.length ? <SubjectBadges badge={null} chips={chips} /> : warning ? <Badge tone="amber">{warning}</Badge> : null}<Badge tone={done || n.state !== 'OPEN' ? 'gray' : overdue ? 'red' : n.dueDate === today ? 'green' : 'blue'}>{done ? 'Done' : n.state !== 'OPEN' ? (n.state === 'CANCELLED' ? 'Stopped' : 'Done') : overdue ? 'Overdue' : n.dueDate === today ? 'Due today' : 'Upcoming'}</Badge></div></div>
      <RecordFields items={[{ label: 'Company', value: who?.companyName ?? null }, { label: 'How', value: how }, { label: 'Due', value: formatLocalDate(n.dueDate, 'long') }, { label: 'Assigned to', value: <PersonName name={n.fo.name} /> }, { label: 'Email', value: who?.email ?? null }, { label: 'Phone', value: who?.phone ?? null }, ...(n.lastDoneAt ? [{ label: 'Last done', value: formatInstant(n.lastDoneAt, timezone) }] : [])]} />
      {closeWords && n.action === 'EMAIL' && !meeting ? <p className="mt-3 text-[12px] text-ink-500">{closeWords}</p> : null}
    </header>
    {n.state === 'OPEN' && !done ? (mayWork
      ? <div className="p-5"><NextActionControls dueDate={n.dueDate} id={n.id} nextUrl={nextUrl} nextWorkingDay={nextWorkingDay} repeats={n.repeat !== 'NONE'} kind={n.kind} meetingHref={meeting && n.personId ? `/meetings/new?personId=${encodeURIComponent(n.personId)}` : null} callSlot={cold && n.action === 'CALL' && !meeting ? callSlot : null} subjectName={name || firstName} label={n.label} workingDays={workingDays} /></div>
      : whyNot ? <div className="p-5"><Notice tone="info">{whyNot}</Notice></div> : null) : null}
  </Surface>;
}
