'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import clsx from 'clsx';
import { flushTaskDrafts } from './draft-registry';
import { completeTaskAction, delegateTaskAction, finishFromTaskAction, moveToStepAction, removeFromSequenceAction, skipTaskAction, snoozeStepAction } from '@/lib/actions/tasks';
import type { ActionResult } from '@/lib/actions/users';
import { type ActionType } from '@/lib/sequences/steps';
import { formatLocalDate } from '@/lib/dates';
import { IconCheck, IconChevronLeft, IconChevronRight, IconClock, IconExternal, IconPhone, IconSkip } from '@/components/icons';
import { useConfirm } from '@/components/confirm-dialog';
import { optOutConfirm, rowControlLabel } from '@/lib/task-cues';
import { endSequenceConfirm, jumpToStepConfirm, skipEndsSequenceConfirm } from '@/lib/confirms';
import { InfoTip, Key } from '@/components/info-tip';
import { WorkingDayHint } from './working-day-hint';

/** `endsAsReplied`: logging this outcome finishes the sequence as replied (an answered call, while Settings > Rules count one as a reply). */
export type DispositionOption = { key: string; label: string; answered: boolean; endsAsReplied?: boolean };
/** `ends`: this reason ends the sequence as Settings > Rules stand ("Email bounced" only while "exit on bounce" is on). */
export type SkipReasonOption = { key: string; label: string; exit: string; ends: boolean; badEmail?: boolean; badPhone?: boolean };

type Props = {
  fixedCalendar?: boolean;
  taskId: string;
  action: ActionType;
  nextUrl: string | null;
  prevUrl: string | null;
  twentyUrl: string | null;
  nextWorkingDay: string;
  canPickSnoozeDate: boolean;
  dispositions: DispositionOption[];
  skipReasons: SkipReasonOption[];
  steps: { index: number; label: string }[];
  currentStep: number;
  canManageEnrollment: boolean;
  size?: 'md' | 'lg';
  keyboardEnabled?: boolean;
  /**
   * A step with several modules (email + LinkedIn) shows Done and Skip under each module and
   * one Snooze / Twenty / More / Next row for the step. 'full' is the single-module case.
   */
  variant?: 'full' | 'module' | 'step';
  /** Every open module of the step, so a snooze from the step row moves all of them. */
  snoozeTaskIds?: string[];
  /** Pod-mates this touchpoint can be handed to (managers only). */
  delegates?: { id: string; name: string }[];
  currentFoId?: string;
  /** Who the task is for and what the step is called, so each control names its contact (N105). */
  subjectName?: string;
  stepLabel?: string;
  /** Why Done is off for this module, shown under it: no email, no LinkedIn profile (N056). */
  doneBlocked?: string | null;
  /** A cold contact's call closes only with its call and its form (B161): Call and "Called from another phone?" stand where Done would. */
  callSlot?: React.ReactNode;
  /** Where "They replied" goes on to: for a cold contact, the prompt to set a next step or move it to the CRM (N031). */
  afterRepliedUrl?: string | null;
  /** The reasons a sequence can end with: every one (CRM), or the three a cold contact has (N031). */
  endReasons?: 'all' | 'cold';
  /** Settings > Rules' working days, for the weekend cue on the snooze date (N103). */
  workingDays?: number[];
  /** The campaign (or, outside one, the sequence) the step belongs to, named by the confirms that end it. */
  campaignName?: string | null;
  /** Settings > Rules: a reply pauses the firm's other people, which the End sequence confirm says. */
  replyPausesColleagues?: boolean;
};

type Panel = 'none' | 'call' | 'skip' | 'snooze' | 'more';

/**
 * Ending a sequence used to be four separate buttons whose names did not say what they did.
 * It is one question now: why are you stopping? The answer decides whether the enrollment is
 * finished as replied, finished unanswered, or exited with a reason.
 */
const END_REASONS = [
  { key: 'replied', label: 'They replied', detail: 'Counts as a reply for this person and the FO.' },
  { key: 'no_reply', label: 'Ran its course, no reply', detail: 'Every step was worked and nobody answered.' },
  { key: 'not_interested', label: 'Not interested', detail: 'They said no.' },
  { key: 'not_a_prospect', label: 'Not a prospect for this product', detail: 'They are not a fit for the product this outreach is about.' },
  { key: 'opted_out', label: 'Asked not to be contacted', detail: 'Stops all outreach to this person.' },
  { key: 'bad_data', label: 'Wrong or missing details', detail: 'Ends the sequence. Correct the record in the CRM or Enrichment.' },
  { key: 'removed', label: 'Another reason', detail: 'Ends the sequence without one of the labels above.' },
] as const;
/** A cold contact's sequence ends because they replied, said no, or asked to be left alone (N031). */
const COLD_END_REASONS = new Set<string>(['replied', 'not_interested', 'opted_out']);

/**
 * The controls under a task. Every control sits in one row, and every panel opens in the one
 * slot beneath it, so nothing moves when a panel opens or closes:
 *   Done / Log call · Skip · Snooze · Open in Twenty · More (becomes Less) · Previous / Next
 * Keyboard: D done, S skip, Z snooze, N or -> next, P or <- previous, O open, M more,
 * 1-9 pick a call outcome, Enter confirm, Esc close.
 */
export function TaskActions(p: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [panel, setPanel] = useState<Panel>('none');
  const [pendingAction, setPendingAction] = useState<ActionType>(p.action);
  const [disposition, setDisposition] = useState<string>('');
  // R10: the call notes and the skip detail are kept apart, so text typed for one action is never saved with another.
  const [callNote, setCallNote] = useState('');
  const [skipNote, setSkipNote] = useState('');
  const [reasonKey, setReasonKey] = useState(p.skipReasons[0]?.key ?? 'other');
  const [snoozeDate, setSnoozeDate] = useState(p.nextWorkingDay);
  const [moveTo, setMoveTo] = useState<number>(p.steps.find((s) => s.index > p.currentStep)?.index ?? p.currentStep + 1);
  const [endReason, setEndReason] = useState<string>('replied');
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const run = useCallback(
    (fn: () => Promise<ActionResult>, advance = true, goTo: string | null = null) => {
      start(async () => {
        try {
          if (!(await flushTaskDrafts())) { setError('Save or copy your draft before continuing.'); return; }
          const r = await fn();
          if (!r.ok) {
            setError(r.error);
            return;
          }
          setError(null);
          setPanel('none');
          setCallNote(''); setSkipNote('');
          setDisposition('');
          // The confirmation travels in the URL so it survives the navigation to the next task.
          const target = new URL(goTo ?? (advance && p.nextUrl ? p.nextUrl : window.location.pathname + window.location.search), window.location.origin);
          if (r.message) target.searchParams.set('flash', r.message);
          router.push(target.pathname + target.search);
          router.refresh();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    },
    [p.nextUrl, router],
  );

  const [ask, confirmDialog] = useConfirm();
  const submitComplete = useCallback(
    async (chosen: ActionType, dispositionKey?: string) => {
      // N042: "Asked not to be contacted" opts the person out for good, so it asks first, naming what it does.
      // The quick Log call offers only Settings > Rules' outcomes; this guards a rule set that ever holds that key.
      if (dispositionKey === 'do_not_contact' && !(await ask({ title: 'Asked not to be contacted?', effects: ['This person is opted out for good: do not email, call or message them again. Cadence blocks calls and campaigns.', 'This sequence ends as Opted out.', 'The CRM marks them Do not contact and clears their Next Action.'], confirmLabel: 'Opt out', tone: 'danger' }))) return;
      const fd = new FormData();
      fd.set('taskId', p.taskId);
      fd.set('chosenAction', chosen);
      if (dispositionKey) fd.set('disposition', dispositionKey);
      if (chosen === 'CALL' && callNote.trim()) fd.set('note', callNote.trim());
      run(() => completeTaskAction(fd));
    },
    [ask, callNote, p.taskId, run],
  );

  const who = p.subjectName ?? 'this person';
  const startDone = useCallback(
    (chosen: ActionType) => {
      // B161: a cold call closes with the call and its form; D says so instead of closing it.
      if (p.callSlot && chosen === 'CALL') { setError('Call first: press Call, or use "Called from another phone?" to log it and fill its form.'); return; }
      if (p.doneBlocked) { setError(p.doneBlocked); return; }
      setPendingAction(chosen);
      if (chosen === 'CALL') {
        setPanel('call');
        setTimeout(() => noteRef.current?.focus(), 0);
      } else submitComplete(chosen);
    },
    [p.callSlot, p.doneBlocked, submitComplete],
  );

  const submitSkip = useCallback(async () => {
    // B059: "Asked not to be contacted" opts the person out for good, so it asks first, naming what it does.
    // Any other reason that ends the sequence asks too (owner, 2 Dec 2026); a skip of the one step does not.
    const reason = p.skipReasons.find((r) => r.key === reasonKey);
    const confirm = optOutConfirm(reason?.exit, who) ?? (reason?.ends ? skipEndsSequenceConfirm({ name: p.subjectName, campaign: p.campaignName, cold: p.endReasons === 'cold', reasonLabel: reason.label, exit: reason.exit, badEmail: reason.badEmail, badPhone: reason.badPhone }) : null);
    if (confirm && !(await ask(confirm))) return;
    const fd = new FormData();
    fd.set('taskId', p.taskId);
    fd.set('reasonKey', reasonKey);
    if (skipNote.trim()) fd.set('note', skipNote.trim());
    run(() => skipTaskAction(fd));
  }, [ask, skipNote, p.campaignName, p.endReasons, p.skipReasons, p.subjectName, p.taskId, reasonKey, run, who]);

  const submitSnooze = useCallback(() => {
    const ids = p.snoozeTaskIds?.length ? p.snoozeTaskIds : [p.taskId];
    // R11: one request for the whole step, so its actions move together or not at all.
    const fd = new FormData();
    fd.set('taskIds', ids.join(','));
    fd.set('toDate', p.canPickSnoozeDate ? snoozeDate : 'next');
    run(() => snoozeStepAction(fd));
  }, [p.canPickSnoozeDate, p.snoozeTaskIds, p.taskId, run, snoozeDate]);

  const submitEnd = useCallback(async () => {
    // Ending a sequence always asks first (owner, 2 Dec 2026), whatever the reason.
    const confirm = optOutConfirm(endReason, who) ?? endSequenceConfirm({ name: p.subjectName, campaign: p.campaignName, cold: p.endReasons === 'cold', reason: endReason, pausesColleagues: p.replyPausesColleagues });
    if (!(await ask(confirm))) return;
    const fd = new FormData();
    fd.set('taskId', p.taskId);
    if (endReason === 'replied' || endReason === 'no_reply') {
      fd.set('kind', endReason);
      run(() => finishFromTaskAction(fd), true, endReason === 'replied' ? p.afterRepliedUrl ?? null : null);
    } else {
      fd.set('reason', endReason);
      run(() => removeFromSequenceAction(fd));
    }
  }, [ask, endReason, p.afterRepliedUrl, p.campaignName, p.endReasons, p.replyPausesColleagues, p.subjectName, p.taskId, run, who]);

  const [delegateTo, setDelegateTo] = useState('');
  const submitDelegate = useCallback(() => {
    const fd = new FormData();
    fd.set('taskIds', (p.snoozeTaskIds?.length ? p.snoozeTaskIds : [p.taskId]).join(','));
    fd.set('toUserId', delegateTo);
    run(() => delegateTaskAction(fd));
  }, [delegateTo, p.snoozeTaskIds, p.taskId, run]);

  const submitMove = useCallback(async () => {
    // The steps jumped over are never worked and there is no jumping back, so it asks first.
    if (!(await ask(jumpToStepConfirm({ name: p.subjectName, campaign: p.campaignName, cold: p.endReasons === 'cold', fromStep: p.currentStep + 1, toStep: moveTo + 1, toLabel: p.steps.find((s) => s.index === moveTo)?.label })))) return;
    const fd = new FormData();
    fd.set('taskId', p.taskId);
    fd.set('stepIndex', String(moveTo));
    run(() => moveToStepAction(fd), false);
  }, [ask, moveTo, p.campaignName, p.currentStep, p.endReasons, p.steps, p.subjectName, p.taskId, run]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (p.keyboardEnabled === false) return;
      if (pending || e.repeat || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[role="toolbar"]')) return;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (e.key === 'Escape') {
        setPanel('none');
        return;
      }
      if (panel === 'call' && !typing && /^[1-9]$/.test(e.key)) {
        const d = p.dispositions[Number(e.key) - 1];
        if (d) setDisposition(d.key);
        return;
      }
      if (e.key === 'Enter' && !target?.closest('[contenteditable="true"]') && (e.ctrlKey || e.metaKey || (!typing && !target?.closest('button,a,summary,[role="button"]')))) {
        if (panel === 'call' && disposition) {
          e.preventDefault();
          submitComplete(pendingAction, disposition);
        } else if (panel === 'skip') {
          e.preventDefault();
          void submitSkip();
        } else if (panel === 'snooze') {
          e.preventDefault();
          submitSnooze();
        }
        return;
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      // A module row has no snooze/navigation; a step row has no done/skip.
      if ((key === 'd' || key === 's') && p.variant === 'step') return;
      if (['z', 'm', 'n', 'arrowright', 'p', 'arrowleft', 'o'].includes(key) && p.variant === 'module') return;
      switch (key) {
        case 'd':
          e.preventDefault();
          startDone(p.action); // either/or: D takes the primary action, the second button the other
          break;
        case 's':
          e.preventDefault();
          setPanel((v) => (v === 'skip' ? 'none' : 'skip'));
          break;
        case 'z':
          e.preventDefault();
          setPanel((v) => (v === 'snooze' ? 'none' : 'snooze'));
          break;
        case 'm':
          e.preventDefault();
          setPanel((v) => (v === 'more' ? 'none' : 'more'));
          break;
        case 'n':
        case 'arrowright':
          if (p.nextUrl) router.push(p.nextUrl);
          break;
        case 'p':
        case 'arrowleft':
          if (p.prevUrl) router.push(p.prevUrl);
          break;
        case 'o':
          if (p.twentyUrl) window.open(p.twentyUrl, '_blank', 'noreferrer');
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel, disposition, pending, pendingAction, p, router, startDone, submitComplete, submitSkip, submitSnooze]);

  const big = p.size === 'lg';
  const variant = p.variant ?? 'full';
  const primary = clsx('btn-primary', big && 'px-4 py-2 text-[14.5px]');
  const secondary = clsx('btn-secondary', big && 'px-4 py-2 text-[14.5px]');
  const toggle = (x: Panel) => setPanel((v) => (v === x ? 'none' : x));
  const laterSteps = p.steps.filter((s) => s.index > p.currentStep);
  const delegates = (p.delegates ?? []).filter((d) => d.id !== p.currentFoId);
  const canDelegate = !p.fixedCalendar && p.canManageEnrollment && delegates.length > 0;

  // The key that does a button's work is printed on it, on the one set of controls the keys act on.
  const keys = p.keyboardEnabled !== false;

  return (
    <div>
      {confirmDialog}
      {/* One row of controls, in one place. Its height never changes and nothing above it grows,
          so the buttons are always where the FO last saw them. */}
      <div className="flex flex-wrap items-center gap-2">
        {variant !== 'step' ? <>
        {p.callSlot && p.action === 'CALL' ? p.callSlot : <button type="button" disabled={pending || Boolean(p.doneBlocked)} className={primary} onClick={() => startDone(p.action)} aria-label={p.subjectName ? rowControlLabel(p.action === 'CALL' ? 'Log call' : 'Done', p.stepLabel ?? 'this step', p.subjectName) : undefined}>
          {p.action === 'CALL' ? <IconPhone size={16} /> : <IconCheck size={16} />} {p.action === 'CALL' ? 'Log call' : 'Done'}{keys ? <Key>D</Key> : null}
        </button>}
        <button type="button" disabled={pending} className={clsx(secondary, panel === 'skip' && 'border-ink-300 bg-canvas')} onClick={() => toggle('skip')} aria-label={p.subjectName ? rowControlLabel('Skip', p.stepLabel ?? 'this step', p.subjectName) : undefined}>
          <IconSkip size={16} /> Skip{keys ? <Key>S</Key> : null}
        </button>
        </> : null}
        {variant !== 'module' ? <>
        <button type="button" disabled={pending} className={clsx(secondary, panel === 'snooze' && 'border-ink-300 bg-canvas')} onClick={() => toggle('snooze')}>
          <IconClock size={16} /> Snooze{keys ? <Key>Z</Key> : null}
        </button>
        {p.twentyUrl ? (
          <a href={p.twentyUrl} target="_blank" rel="noreferrer" className={secondary} title="Open this person in the CRM (O)">
            <IconExternal size={16} /> CRM{keys ? <Key>O</Key> : null}
          </a>
        ) : null}
        <button
          type="button"
          disabled={pending}
          aria-expanded={panel === 'more'}
          className={clsx(keys ? 'btn-ghost min-w-[96px] justify-center' : 'btn-ghost w-[74px] justify-center', big && 'text-[14.5px]', panel === 'more' && 'bg-canvas text-ink-900')}
          onClick={() => toggle('more')}
          title="End the sequence, or move to another step (M)"
        >
          {panel === 'more' ? 'Less' : 'More'}{keys ? <Key>M</Key> : null}
        </button>

        <span className="ml-auto flex items-center gap-1">
          {p.prevUrl ? (
            <button type="button" className="btn-icon-ghost" onClick={() => router.push(p.prevUrl!)} title="Previous task (P)" aria-label="Previous task">
              <IconChevronLeft size={16} />
            </button>
          ) : null}
          {p.nextUrl ? (
            <button type="button" className={clsx('btn-ghost', big && 'text-[14.5px]')} onClick={() => router.push(p.nextUrl!)} title="Next task, leaving this one alone (N)">
              Next <IconChevronRight size={16} />
            </button>
          ) : null}
        </span>
        </> : null}
      </div>

      {/* N056: why Done is off, as words beside the controls, not only on hover. */}
      {p.doneBlocked && variant !== 'step' ? <p className="mt-2 text-[12.5px] text-ink-600">{p.doneBlocked}</p> : null}
      {/* The one panel slot. Everything opens here, in this order, and nowhere else. */}
      {panel !== 'none' || error ? (
        <div className="mt-3">
          {error ? (
            <p className="mb-2 rounded-lg border border-line bg-white px-3 py-2 text-[12.5px] text-red-700" role="alert">
              {error}
            </p>
          ) : null}

          {panel === 'call' ? (
            <form
              className="rounded-xl border border-brand-200 bg-brand-50/50 p-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (disposition) submitComplete(pendingAction, disposition);
              }}
            >
              <p className="mb-2 text-[12.5px] font-medium text-brand-700">How did the call go?</p>
              <div className="grid gap-1.5 [grid-template-columns:repeat(auto-fill,minmax(190px,1fr))]">
                {p.dispositions.map((d, i) => (
                  <label
                    key={d.key}
                    className={clsx(
                      'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[13px] transition',
                      disposition === d.key ? 'border-brand-500 bg-white ring-2 ring-brand-100' : 'border-line bg-white hover:border-brand-300',
                    )}
                  >
                    <input type="radio" name="disposition" value={d.key} checked={disposition === d.key} onChange={() => setDisposition(d.key)} className="h-3.5 w-3.5" />
                    <span className="flex-1 font-normal text-ink-800">{d.label}</span>
                    {d.answered ? <span className="rounded bg-white px-1 text-[10px] text-emerald-700">answered</span> : null}
                    <span className="text-[10px] text-ink-300">{i + 1}</span>
                  </label>
                ))}
              </div>
              <div className="mt-3 space-y-1">
                <label htmlFor={`note-${p.taskId}`}>Call notes, saved to the CRM</label>
                <textarea id={`note-${p.taskId}`} ref={noteRef} rows={3} value={callNote} onChange={(e) => setCallNote(e.target.value)} className="w-full" placeholder="What was said, the next step, the best time to call back..." />
              </div>
              <div className="mt-3 flex items-center gap-2">
                <button type="submit" disabled={pending || !disposition} className="btn-primary">
                  Log call
                </button>
                <button type="button" className="btn-ghost" onClick={() => setPanel('none')}>
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {panel === 'skip' ? (
            <form
              className="rounded-xl border border-line bg-white p-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                void submitSkip();
              }}
            >
              <p className="mb-2 text-[12.5px] font-medium text-ink-900">Skip this one step</p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[220px] space-y-1">
                  <label htmlFor={`reason-${p.taskId}`}>Why?</label>
                  <select id={`reason-${p.taskId}`} value={reasonKey} onChange={(e) => setReasonKey(e.target.value)} className="w-full">
                    {p.skipReasons.map((r) => (
                      <option key={r.key} value={r.key}>
                        {r.label}
                        {r.ends ? ' - ends the sequence' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="min-w-[240px] flex-1 space-y-1">
                  <label htmlFor={`skipnote-${p.taskId}`}>Detail, optional</label>
                  <input id={`skipnote-${p.taskId}`} value={skipNote} onChange={(e) => setSkipNote(e.target.value)} className="w-full" placeholder="e.g. mailbox full, referred to a colleague" />
                </div>
                <button type="submit" disabled={pending} className="btn-secondary">
                  Skip step
                </button>
              </div>
            </form>
          ) : null}

          {panel === 'snooze' ? (
            <form
              className="rounded-xl border border-line bg-white p-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                submitSnooze();
              }}
            >
              <p className="mb-2 text-[12.5px] font-medium text-sky-800">Come back to this task later</p>
              <div className="flex flex-wrap items-end gap-2">
                {p.canPickSnoozeDate ? (
                  <div className="space-y-1">
                    <label htmlFor={`snooze-${p.taskId}`}>Snooze until</label>
                    <input id={`snooze-${p.taskId}`} type="date" value={snoozeDate} min={p.nextWorkingDay} onChange={(e) => setSnoozeDate(e.target.value)} />
                  </div>
                ) : null}
                {p.canPickSnoozeDate ? (
                  <WorkingDayHint date={snoozeDate} workingDays={p.workingDays ?? []} onMove={setSnoozeDate} />
                ) : (
                  <p className="text-[13px] text-sky-900">Moves to {formatLocalDate(p.nextWorkingDay, 'long')}.</p>
                )}
                <button type="submit" disabled={pending} className="btn-secondary">
                  Snooze
                </button>
              </div>
            </form>
          ) : null}

          {panel === 'more' ? (
            <div className="grid gap-3 rounded-xl border border-line bg-canvas/70 p-3.5">
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitEnd();
                }}
              >
                <p className="flex items-center text-[12.5px] font-medium text-ink-700">End the sequence<InfoTip title="End the sequence">Cancels every open step for this person in this sequence, for good. If they asked not to be contacted, pick that reason and they are also marked do not contact. Cadence asks you to confirm first.</InfoTip></p>
                <div className="flex overflow-hidden rounded-[10px] border border-line bg-white focus-within:border-brand-400 focus-within:ring-2 focus-within:ring-brand-100">
                  <select value={endReason} onChange={(e) => setEndReason(e.target.value)} aria-label="Why are you ending the sequence?" className="min-w-0 flex-1 !rounded-none !border-0 !bg-transparent !ring-0">
                    {END_REASONS.filter((r) => p.endReasons !== 'cold' || COLD_END_REASONS.has(r.key)).map((r) => (
                      <option key={r.key} value={r.key} title={r.detail}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  <button type="submit" disabled={pending} className="shrink-0 border-l border-line px-3 text-[12.5px] font-medium text-ink-700 transition hover:bg-canvas hover:text-brand-700">
                    End sequence
                  </button>
                </div>
              </form>

              {canDelegate ? (
                <form
                  className="space-y-2 border-t border-line pt-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitDelegate();
                  }}
                >
                  <p className="text-[12.5px] font-medium text-ink-700">Delegate this step</p>
                  <div className="flex overflow-hidden rounded-[10px] border border-line bg-white focus-within:border-brand-400 focus-within:ring-2 focus-within:ring-brand-100">
                    <select value={delegateTo} onChange={(e) => setDelegateTo(e.target.value)} aria-label="Delegate to" className="min-w-0 flex-1 !rounded-none !border-0 !bg-transparent !ring-0">
                      <option value="">Choose a pod-mate</option>
                      {delegates.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                    <button type="submit" disabled={pending || !delegateTo} className="shrink-0 border-l border-line px-3 text-[12.5px] font-medium text-ink-700 transition hover:bg-canvas hover:text-brand-700 disabled:opacity-50">
                      Delegate
                    </button>
                  </div>
                </form>
              ) : null}

              {!p.fixedCalendar && p.canManageEnrollment && laterSteps.length ? (
                <form
                  className="space-y-2 border-t border-line pt-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitMove();
                  }}
                >
                  <p className="text-[12.5px] font-medium text-ink-700">Jump to another step</p>
                  {/* One control, not a select sitting next to an unrelated button. */}
                  <div className="flex overflow-hidden rounded-[10px] border border-line bg-white focus-within:border-brand-400 focus-within:ring-2 focus-within:ring-brand-100">
                    <select
                      value={moveTo}
                      onChange={(e) => setMoveTo(Number(e.target.value))}
                      aria-label="Step to jump to"
                      className="min-w-0 flex-1 !rounded-none !border-0 !bg-transparent !ring-0"
                    >
                      {laterSteps.map((s) => (
                        <option key={s.index} value={s.index}>
                          Step {s.index + 1}: {s.label}
                        </option>
                      ))}
                    </select>
                    <button type="submit" disabled={pending} className="shrink-0 border-l border-line px-3 text-[12.5px] font-medium text-ink-700 transition hover:bg-canvas hover:text-brand-700">
                      Jump
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

    </div>
  );
}
