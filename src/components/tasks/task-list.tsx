'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import clsx from 'clsx';
import { bulkTasksAction } from '@/lib/actions/tasks';
import type { ActionResult } from '@/lib/actions/users';
import { relativeDays, formatLocalDate, type LocalDate } from '@/lib/dates';
import { ActionIcon } from '@/components/icons';
import { Avatar, Badge, PersonName } from '@/components/ui';
import { SubjectBadges } from '@/components/subject-badges';
import type { Cue } from '@/lib/sandbox/cues';
import type { DispositionOption, SkipReasonOption } from './task-actions';
import { flushTaskDrafts } from './draft-registry';
import { useConfirm } from '@/components/confirm-dialog';
import { bulkTasksConfirm } from '@/lib/confirms';
import { OPT_OUT_OUTCOME } from '@/lib/call-outcomes';

const STATE_LABELS: Record<string, string> = { DONE: 'Done', SKIPPED: 'Skipped', CANCELLED: 'Cancelled' };

/** Serialisable row for the client list. */
export type TaskListRow = {
  childActions?: Array<{ id: string; action: string; state: string }>;
  /** Each action of the step and whether it is finished, so a step whose email closed itself shows it. */
  parts?: Array<{ label: string; done: boolean }>;
  id: string;
  personName: string;
  companyName: string | null;
  label: string;
  action: string;
  stepIndex: number;
  stepDay: number;
  due: LocalDate;
  snoozed: boolean;
  state: string;
  foName: string;
  campaignName: string | null;
  /** "Email bounced" or "Possible bounce" on a cold contact (N097), beside the firm. */
  warning?: string | null;
  /** A cold contact's warning chips, as every Cold outreach screen shows them (PLAN 4.0: N073, N097, N046). */
  chips?: Cue[];
};

/** The ticked ids that are still open rows of the list (R01). */
export function liveSelection(ticked: ReadonlySet<string>, pendingRows: ReadonlyArray<{ id: string }>): Set<string> {
  return new Set(pendingRows.filter((r) => ticked.has(r.id)).map((r) => r.id));
}

type Props = {
  rows: TaskListRow[];
  selectedId: string | null;
  today: LocalDate;
  showFo: boolean;
  /** URL of a task row with `__ID__` in place of the task id (functions cannot cross to the client). */
  hrefTemplate: string;
  dispositions: DispositionOption[];
  skipReasons: SkipReasonOption[];
  fos: { id: string; name: string }[];
  nextWorkingDay: string;
  canPickSnoozeDate: boolean;
  bulkEnabled: boolean;
  /** Reassign is for those who lead a pod. */
  canReassign?: boolean;
};

export function TaskList({ rows, selectedId, today, showFo, hrefTemplate, dispositions, skipReasons, fos, nextWorkingDay, canPickSnoozeDate, bulkEnabled, canReassign = true }: Props) {
  const router = useRouter();
  const hrefFor = (id: string) => hrefTemplate.replace('__ID__', encodeURIComponent(id));
  const [ticked, setSelected] = useState<Set<string>>(new Set());
  const [op, setOp] = useState<'complete' | 'skip' | 'snooze' | 'reassign'>('complete');
  const [reasonKey, setReasonKey] = useState(skipReasons[0]?.key ?? 'other');
  const [disposition, setDisposition] = useState(dispositions[0]?.key ?? '');
  const [toDate, setToDate] = useState(nextWorkingDay);
  const [foUserId, setFoUserId] = useState(fos[0]?.id ?? '');
  const [pending, start] = useTransition();
  const [result, setResult] = useState<ActionResult | null>(null);
  const [ask, confirmDialog] = useConfirm();

  const pendingRows = rows.filter((r) => r.state === 'PENDING');
  // R01: only ticked rows still listed and still open count, so the bar, the boxes and Apply always agree
  // after a filter change, Load more or a refresh that removed some of them.
  const selected = liveSelection(ticked, pendingRows);
  const allSelected = pendingRows.length > 0 && pendingRows.slice(0, 200).every((r) => selected.has(r.id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(pendingRows.slice(0, 200).map((r) => r.id)));
  const toggleOne = (id: string) =>
    setSelected((s) => {
      const n = liveSelection(s, pendingRows);
      if (n.has(id)) n.delete(id);
      else if (n.size < 200) n.add(id);
      return n;
    });
  const selectedHasCalls = rows.some(r => selected.has(r.id) && (r.childActions?.some(a => a.action === 'CALL' && a.state === 'PENDING') ?? r.action === 'CALL'));

  const runBulk = async () => {
    // Mark done and Skip cannot be taken back, for up to 200 steps at once, so they ask first (owner,
    // 2 Dec 2026); Snooze and Reassign are put right the same way, and do not.
    if (op === 'complete' || op === 'skip') {
      const reason = skipReasons.find((r) => r.key === reasonKey);
      const outcome = op === 'complete' && selectedHasCalls ? dispositions.find((d) => d.key === disposition) : null;
      const words = op === 'skip'
        ? bulkTasksConfirm({ op, steps: selected.size, reasonLabel: reason?.label, ends: reason?.ends, exit: reason?.exit })
        : bulkTasksConfirm({ op, steps: selected.size, callOutcome: outcome ? { label: outcome.label, optsOut: outcome.key === OPT_OUT_OUTCOME, replied: outcome.endsAsReplied } : null });
      if (!(await ask(words))) return;
    }
    start(async () => {
      if (!(await flushTaskDrafts())) { setResult({ ok: false, error: 'Save or copy your draft before continuing.' }); return; }
      const fd = new FormData();
      fd.set('taskIds', rows.filter(r => selected.has(r.id)).flatMap(r => r.childActions ? r.childActions.filter(a => a.state === 'PENDING').map(a => a.id) : [r.id]).join(','));
      fd.set('op', op);
      if (op === 'skip') fd.set('reasonKey', reasonKey);
      if (op === 'snooze') fd.set('toDate', canPickSnoozeDate ? toDate : 'next');
      if (op === 'reassign') fd.set('foUserId', foUserId);
      if (op === 'complete' && selectedHasCalls) fd.set('disposition', disposition);
      try {
        const r = await bulkTasksAction(fd);
        setResult(r);
        if (r.ok) { setSelected(new Set()); router.refresh(); }
      } catch { setResult({ ok: false, error: 'Unable to update these tasks. Please try again.' }); }
    });
  };

  return (
    <div>
      {confirmDialog}
      {bulkEnabled ? (
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-line bg-white/95 px-3 py-2 text-[12px] backdrop-blur">
          <label data-teach="select-several" className="inline-flex items-center gap-2 font-normal text-ink-500">
            <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={!pendingRows.length} />
            {selected.size ? `${selected.size} selected` : pendingRows.length > 200 ? 'Select first 200' : 'Select all'}
          </label>
          {/* The controls are always there, greyed until a row is ticked: they say what a tick is for. */}
          {selected.size || pendingRows.length ? (
            <>
              <select value={op} onChange={(e) => setOp(e.target.value as typeof op)} disabled={!selected.size} aria-label="What to do with the ticked tasks" title={selected.size ? undefined : 'Tick tasks first'} className="!w-auto !py-1 !text-[12px]">
                <option value="complete">Mark done</option>
                <option value="skip">Skip</option>
                <option value="snooze">Snooze</option>
                {canReassign && fos.length > 1 ? <option value="reassign">Reassign</option> : null}
              </select>
              {selected.size && op === 'complete' && selectedHasCalls ? (
                <select value={disposition} onChange={(e) => setDisposition(e.target.value)} className="!w-auto !py-1 !text-[12px]" title="Call outcome for the selected calls">
                  {dispositions.map((d) => (
                    <option key={d.key} value={d.key}>
                      Calls: {d.label}
                    </option>
                  ))}
                </select>
              ) : null}
              {selected.size && op === 'skip' ? (
                <select value={reasonKey} onChange={(e) => setReasonKey(e.target.value)} className="!w-auto !py-1 !text-[12px]">
                  {skipReasons.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.label}
                      {r.ends ? ' - ends the sequence' : ''}
                    </option>
                  ))}
                </select>
              ) : null}
              {selected.size && op === 'snooze' && canPickSnoozeDate ? <input type="date" value={toDate} min={nextWorkingDay} onChange={(e) => setToDate(e.target.value)} className="!w-auto !py-1 !text-[12px]" /> : null}
              {selected.size && op === 'reassign' ? (
                <select value={foUserId} onChange={(e) => setFoUserId(e.target.value)} className="!w-auto !py-1 !text-[12px]">
                  {fos.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <button type="button" className="btn-primary btn-sm" disabled={pending || !selected.size} title={selected.size ? undefined : 'Tick tasks first'} onClick={() => { void runBulk(); }}>
                Apply
              </button>
            </>
          ) : null}
          {result ? <span className={result.ok ? 'text-emerald-700' : 'text-red-700'}>{result.ok ? result.message : result.error}</span> : null}
        </div>
      ) : null}

      <ul className="divide-y divide-line">
        {rows.map((t) => {
          const overdue = t.state === 'PENDING' && t.due < today;
          const isSelected = t.id === selectedId;
          return (
            <li key={t.id} className={clsx('relative flex items-stretch', isSelected ? 'bg-brand-50 ring-1 ring-inset ring-brand-200' : 'hover:bg-canvas/70')}>
              {bulkEnabled ? (
                <label className="flex items-center pl-3">
                  <input type="checkbox" checked={selected.has(t.id)} onChange={() => toggleOne(t.id)} disabled={t.state !== 'PENDING'} aria-label={`Select ${t.personName}`} />
                </label>
              ) : null}
              <Link href={hrefFor(t.id)} prefetch={false} className="flex min-w-0 flex-1 items-start gap-2.5 px-3 py-2.5">
                <Avatar name={t.personName} shape="circle" size={30} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span data-testid="task-person" className="truncate text-[13.5px] font-medium text-ink-900">{t.personName}</span>
                    <span className={clsx('shrink-0 text-[11.5px] font-medium', overdue ? 'text-red-700' : 'text-ink-700')} title={formatLocalDate(t.due, 'long')}>
                      {t.state === 'PENDING' ? relativeDays(t.due, today) : STATE_LABELS[t.state] ?? t.state}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-start gap-1.5 text-[12.5px] text-ink-700">
                    <ActionIcon action={t.action} size={12} className="mt-1 shrink-0 text-ink-400" />
                    <span className="line-clamp-2 break-words">
                      {t.state === 'PENDING' && t.parts && t.parts.some((p) => p.done) ? t.parts.map((p, i) => <span key={p.label}>{i ? ' + ' : ''}<span className={p.done ? 'text-emerald-700' : undefined}>{p.done ? '✓ ' : ''}{p.label}</span></span>) : t.label}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-2 text-[11.5px] text-ink-500">
                    <span className="min-w-0 flex-1 truncate">{t.companyName ?? 'No company'}</span>
                    <span className="shrink-0" title={t.campaignName ?? undefined}>Day <span className="font-medium text-ink-700">{t.stepDay}</span></span>
                    {t.chips?.length ? <SubjectBadges badge={null} chips={t.chips} limit={1} links={false} className="shrink-0 flex-nowrap" /> : t.warning ? <Badge tone="amber">{t.warning}</Badge> : null}
                    {t.snoozed ? <Badge tone="sky">snoozed</Badge> : null}
                  </span>
                  {showFo ? <span className="mt-1 flex min-w-0 items-center gap-1 text-[11px] text-ink-500">FO <PersonName name={t.foName} size={18} className="min-w-0 font-medium text-ink-700" /></span> : null}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
