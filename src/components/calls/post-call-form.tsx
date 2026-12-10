'use client';

import { WorkingDayHint } from '@/components/tasks/working-day-hint';
import Link from 'next/link';
import { useCallback, useEffect, useId, useRef, useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { addCallContactAction, chooseCallContactAction, discardCallAction, loadCallFormAction, markNotSalesCallAction, searchCallContactsAction, submitCallFormAction } from '@/lib/actions/call-forms';
import type { CallContactOption, CallFormContext, FormOutcomeView } from '@/lib/calls/form-context';
import { Modal } from '@/components/modal';
import { ConfirmDialog, useConfirm } from '@/components/confirm-dialog';
import { InfoTip } from '@/components/info-tip';
import { Notice } from '@/components/ui';
import { OPEN_FORM_EVENT } from '@/lib/calls/words';
import { addDays, isLocalDate, type LocalDate } from '@/lib/dates';
import { nextWorkingDay } from '@/lib/engine/clock';
import { shortDay } from '@/lib/task-cues';
import {
  addMonths, CALL_BACK_RULE_INFO, CALLED_BECAUSE, CALLED_WORDS, cleanAnswers, CUSTODIAN_WORDS, CUSTODIANS, DEFAULT_CALL_BACK_RULES, ENDING, ENDING_WORDS, GATEKEEPER, GATEKEEPER_WORDS, HELP, INCOMING_WHO_WORDS, missingAnswer, NO_ANSWERS,
  outcomeOf, parseAnswers, REACH_WORDS, reachChoices, reachedAdvisor, REASON_WORDS, REASONS, ruleDate, ruleKeyFor, waitWords, WHO_WORDS,
  type CallAnswers, type CallBackRuleKey, type Who,
} from '@/lib/calls/answers';

/** A call waiting for its form, as the waiting notice lists it. */
export type PendingCall = { id: string; name: string; at: string; incoming: boolean };

const DATED = new Set(['call_again', 'email', 'linkedin', 'meeting']);
const STEP_LABELS: Record<string, string> = { call_again: 'Call again', email: 'Email', linkedin: 'LinkedIn', meeting: 'Meeting', keep: 'Keep the current next step', campaign: 'The campaign continues', none: 'No further action' };
const draftKey = (callId: string) => `cadence.callForm.${callId}`;

/** Which day the next step is on: the rule's, a quick choice, or one picked (owner, 9 Dec 2026). */
type DayKey = 'rule' | 'tomorrow' | 'week' | 'two_weeks' | 'month' | 'pick';
const DAY_KEYS: DayKey[] = ['rule', 'tomorrow', 'week', 'two_weeks', 'month', 'pick'];

type Draft = { /** Forms opened before 9 Dec 2026 kept the outcome itself; it is read as nothing now. */ outcome?: string; answers?: Partial<CallAnswers>; notes: string; rating: number | null; step: string; date: string; dayKey?: DayKey; time: string; what: string; interest: string; decisionMaker: string; products: string[]; /** Why there is no next step. */ why?: string };

export function readDraft(callId: string): Partial<Draft> | null {
  try { const raw = window.localStorage.getItem(draftKey(callId)); return raw ? JSON.parse(raw) as Partial<Draft> : null; } catch { return null; }
}
export function writeDraft(callId: string, d: Draft) {
  try { window.localStorage.setItem(draftKey(callId), JSON.stringify(d)); } catch { /* storage off: the form still works */ }
}
export function dropDraft(callId: string) {
  try { window.localStorage.removeItem(draftKey(callId)); } catch { /* ignore */ }
}

/** Busy, Wrong number and Not in service: answers of the second row, under "Busy, wrong number or not in service". */
const isLineProblem = (who: string) => who === 'busy' || who === 'wrong_number' || who === 'not_in_service';

/** The answers a call starts on: a draft's, else what Twilio's status says (busy, or rang out), unless talk time rules it out (B025). */
function startingAnswers(c: CallFormContext, draft: Partial<Draft> | null): CallAnswers {
  if (draft?.answers) return parseAnswers(draft.answers as Record<string, unknown>);
  const who: Who | '' = c.incoming || c.talked ? '' : c.prefill === 'busy' ? 'busy' : c.prefill === 'no_answer' ? 'nobody' : '';
  return { ...NO_ANSWERS, reasons: [], who };
}

/** Where the form starts: a draft kept from before (B087), else what the call's status suggests. */
export function startingValues(c: CallFormContext, draft: Partial<Draft> | null) {
  const answers = startingAnswers(c, draft);
  return {
    answers, rating: draft?.rating ?? null, notes: draft?.notes ?? '', step: draft?.step ?? '', stepTouched: Boolean(draft?.step), date: draft?.date ?? '', dayKey: draft?.dayKey && DAY_KEYS.includes(draft.dayKey) ? draft.dayKey : 'rule' as DayKey, time: draft?.time ?? '',
    what: draft?.what ?? '', whatTouched: Boolean(draft?.what), why: draft?.why ?? '', interest: draft?.interest ?? '', decisionMaker: draft?.decisionMaker ?? '', products: draft?.products ?? [],
    closes: c.closes.linked?.key ?? (c.closes.choices.length ? '' : 'none'),
  };
}

/** B028: the next step that fits the outcome, worked out again each time it changes unless the rep picked one. */
export function defaultStep(outcome: FormOutcomeView | undefined, ctx: Pick<CallFormContext, 'campaign' | 'open' | 'incoming' | 'who'>): string {
  if (!ctx.who || !ctx.who.active) return 'none';
  if (!outcome) return ctx.incoming && ctx.open ? 'keep' : ctx.campaign ? 'campaign' : 'call_again';
  if (outcome.key === 'meeting_booked') return 'meeting';
  if (outcome.group === 'stop') return 'none';
  // B093: a call they made to us leaves the step we had planned alone unless the rep changes it.
  // N054: so does a call on a repeating next step: the series rolls on unless the rep replaces it.
  if (ctx.open && (ctx.incoming || ctx.open.repeats)) return 'keep';
  if (outcome.group === 'reached') return 'call_again';
  if (ctx.campaign) return 'campaign';
  return ctx.open ? 'keep' : 'call_again';
}

/**
 * The next step the answers propose (owner, 9 Dec 2026). The rules of B028, B093 and N054 stand: a
 * campaign that continues, a step that is kept, a meeting, nothing after a Stop. Where they give a
 * dated step, the call-back rule picks Call or Email and the day. A rule's email goes to a call when
 * there is no address; a wrong number proposes an email only when there is one.
 */
export function proposedStep(outcome: FormOutcomeView | undefined, answers: CallAnswers, ctx: CallFormContext): { step: string; rule: CallBackRuleKey | null } {
  const base = defaultStep(outcome, ctx);
  const rule = outcome ? ruleKeyFor(answers, ctx.incoming) : null;
  if (outcome?.key === 'wrong_number') return { step: ctx.who?.active && ctx.canEmail ? 'email' : base, rule: ctx.who?.active && ctx.canEmail ? rule : null };
  if (base !== 'call_again' || !rule) return { step: base, rule: null };
  const ruled = CALL_BACK_RULE_INFO[rule].step;
  return { step: ruled === 'email' && !ctx.canEmail ? 'call_again' : ruled, rule };
}

/** The next steps the select offers for an outcome (B028, B023, N042), as the server allows them. */
export function stepChoices(chosen: FormOutcomeView | undefined, reached: boolean, ctx: Pick<CallFormContext, 'who' | 'open' | 'campaign'>): string[] {
  if (!ctx.who || !ctx.who.active) return ['none'];
  if (chosen?.key === 'do_not_contact' || chosen?.key === 'not_interested') return ['none'];
  if (chosen?.group === 'stop') return ['email', 'linkedin', 'none'];
  return [...(ctx.open ? ['keep'] : []), ...(ctx.campaign && !reached ? ['campaign'] : []), 'call_again', 'email', 'linkedin', 'meeting', ...(chosen?.key === 'meeting_booked' ? [] : ['none'])];
}

/** The quick days under the next step: the rule's day first, then tomorrow, a week, two weeks and a month, each moved off a day nobody works. */
export function dayChoices(ctx: CallFormContext, rule: CallBackRuleKey | null): { key: DayKey; date: LocalDate; label: string }[] {
  const today = ctx.today as LocalDate;
  const wd = ctx.workingDays?.length ? ctx.workingDays : [1, 2, 3, 4, 5];
  const rules = ctx.callBackRules ?? DEFAULT_CALL_BACK_RULES;
  const first = rule ? ruleDate(rules[rule], today, wd) : (ctx.defaultDate as LocalDate);
  const list: { key: DayKey; date: LocalDate; label: string }[] = [{ key: 'rule', date: first, label: shortDay(first) }];
  const more: [DayKey, LocalDate, string][] = [['tomorrow', nextWorkingDay(addDays(today, 1), wd), 'Tomorrow'], ['week', nextWorkingDay(addDays(today, 7), wd), 'In 1 week'], ['two_weeks', nextWorkingDay(addDays(today, 14), wd), 'In 2 weeks'], ['month', nextWorkingDay(addMonths(today, 1), wd), 'In 1 month']];
  for (const [key, date, label] of more) if (!list.some((x) => x.date === date)) list.push({ key, date, label });
  return list;
}

/** What a Stop outcome does, named before it is saved (N042). */
export function stopEffects(outcome: FormOutcomeView, ctx: CallFormContext): string[] {
  const who = ctx.who?.firstName ?? 'This person';
  const campaign = ctx.campaign ? [`${ctx.campaign.name} ends.`] : [];
  const open = ctx.open ? [`The next step (${ctx.open.words}) is cancelled.`] : [];
  if (outcome.key === 'do_not_contact') return [`${who} is opted out for good: do not email, call or message them again. Cadence blocks calls and campaigns.`, ...campaign.map((c) => c.replace('ends.', 'ends as Opted out.')), ...open, ...(ctx.who?.kind === 'person' ? ['The CRM marks them Do not contact and clears their Next Action.'] : ['Bellwether shows them as Do not contact.']), 'An admin can lift it if it was a mistake.'];
  if (outcome.key === 'not_interested') return [`${who} is closed: no next step.`, ...campaign, ...open];
  return [`The number is marked wrong: nobody is asked to call it again.`, 'Only an Email, a LinkedIn message or nothing can follow.'];
}

/* ---------- the pieces of the form ---------- */

/** A question's title: bold when required, "(optional)" in words when not, and its i. */
function Title({ text, help, optional, hint }: { text: string; help?: string; optional?: boolean; hint?: string }) {
  return <span className="flex items-center text-[13px] font-semibold text-ink-900">
    {text}{optional ? <span className="ml-1 font-normal text-ink-600">(optional)</span> : null}{hint ? <span className="ml-1 font-normal text-ink-600">{hint}</span> : null}
    {help ? <InfoTip title={text.replace(/\?$/, '')} hover>{help}</InfoTip> : null}
  </span>;
}

const GRID: Record<number, string> = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-2 sm:grid-cols-4', 5: 'grid-cols-2 sm:grid-cols-5', 6: 'grid-cols-2 sm:grid-cols-3' };

type Choice = { value: string; label: string; stop?: boolean; off?: string | null };

/** One question answered by a tap: a row of buttons, the chosen one filled. Several may be chosen when `many`. */
function Choices({ name, title, help, optional, hint, choices, value, onPick, many }: { name: string; title: string; help?: string; optional?: boolean; hint?: string; choices: Choice[]; value: string | string[]; onPick: (v: string) => void; many?: boolean }) {
  const chosen = (v: string) => (Array.isArray(value) ? value.includes(v) : value === v);
  // Short labels sit on one row; long ones take three to a row, so no button breaks its words badly.
  const letters = choices.reduce((n, c) => n + c.label.length, 0);
  const cols = choices.every((c) => c.label.length <= 2) ? 'grid-cols-5' : choices.length > 3 && letters > 50 && choices.length !== 4 ? GRID[6] : GRID[Math.min(choices.length, 6)] ?? GRID[6];
  return <fieldset data-question={name}>
    <legend className="w-full"><Title text={title} help={help} optional={optional} hint={hint} /></legend>
    <div className={clsx('mt-1.5 grid gap-1 rounded-xl bg-[#eef0ec] p-1', cols)} role={many ? 'group' : 'radiogroup'} aria-label={title}>
      {choices.map((c) => {
        const on = chosen(c.value);
        return <button key={c.value} type="button" role={many ? undefined : 'radio'} aria-checked={many ? undefined : on} aria-pressed={many ? on : undefined} disabled={Boolean(c.off)} title={c.off ?? undefined} data-answer={`${name}:${c.value}`}
          onClick={() => onPick(c.value)}
          className={clsx('rounded-lg px-2 py-2 text-center text-[13px] font-medium leading-tight transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500',
            c.off ? 'cursor-not-allowed text-ink-400 line-through decoration-ink-300' : on ? (c.stop ? 'bg-red-700 text-white shadow-surface' : 'bg-brand-900 text-white shadow-surface') : c.stop ? 'text-red-700 hover:bg-white' : 'text-ink-800 hover:bg-white')}>
          {c.label}
        </button>;
      })}
    </div>
  </fieldset>;
}

/** A typed answer. Its label names only the field; the i beside it is its own button. */
function TextAnswer({ name, title, help, optional, value, onChange, rows, placeholder, maxLength }: { name: string; title: string; help?: string; optional?: boolean; value: string; onChange: (v: string) => void; rows?: number; placeholder?: string; maxLength?: number }) {
  const id = `${useId()}-${name}`;
  return <div data-question={name}>
    <span className="flex items-center text-[13px] font-semibold text-ink-900">
      <label htmlFor={id} className="m-0 text-[13px] font-semibold text-ink-900">{title}{optional ? <span className="ml-1 font-normal text-ink-600">(optional)</span> : null}</label>
      {help ? <InfoTip title={title} hover>{help}</InfoTip> : null}
    </span>
    {rows ? <textarea id={id} name={name} rows={rows} value={value} maxLength={maxLength} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="mt-1.5 w-full" />
      : <input id={id} name={name} value={value} maxLength={maxLength} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="mt-1.5 w-full" />}
  </div>;
}

/** A fact about the call: a small label over its dark value (owner, 8 Dec 2026: never a grey row of facts). */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0">
    <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-600">{label}</dt>
    <dd className="mt-0.5 text-[14px] font-semibold leading-snug text-ink-900">{children}</dd>
  </div>;
}

/**
 * The post-call form (PLAN 4.6; questions from the owner and Bryan, 9 Dec 2026). Top to bottom: who
 * the call was with and what it closes, then one question at a time, each shown only when the answer
 * before it calls for it: who answered, what the gatekeeper did, whether you got through, how it
 * ended and why. The answers decide the outcome Reports count and propose the next step and its day
 * from the call-back rules. Save names what is still missing. Kept as a draft until it is in (B087).
 */
export function PostCallForm({ callId, onClose, initial }: { callId: string; onClose: () => void; /** Already read: the form starts at once (and renders on the server, for the tests). */ initial?: CallFormContext }) {
  const [loaded, setLoaded] = useState<{ ok: true; context: CallFormContext } | { ok: false; error: string; retry?: boolean } | null>(initial ? { ok: true, context: initial } : null);
  const start0 = initial ? startingValues(initial, typeof window === 'undefined' ? null : readDraft(callId)) : null;
  const [answers, setAnswers] = useState<CallAnswers>(start0?.answers ?? { ...NO_ANSWERS, reasons: [] });
  const [rating, setRating] = useState<number | null>(start0?.rating ?? null);
  const [notes, setNotes] = useState(start0?.notes ?? '');
  const [chosenStep, setChosenStep] = useState(start0?.step ?? '');
  const [stepTouched, setStepTouched] = useState(start0?.stepTouched ?? false);
  const [dayKey, setDayKey] = useState<DayKey>(start0?.dayKey ?? 'rule');
  const [picked, setPicked] = useState(start0?.date ?? '');
  const [time, setTime] = useState(start0?.time ?? '');
  const [what, setWhat] = useState(start0?.what ?? '');
  const [whatTouched, setWhatTouched] = useState(start0?.whatTouched ?? false);
  // Owner, 20 Nov 2026: No further action says why, unless the outcome left no other choice.
  const [why, setWhy] = useState(start0?.why ?? '');
  const [closes, setCloses] = useState<string | null>(start0?.closes ?? null);
  const [claim, setClaim] = useState(true);
  // Owner, 10 Nov 2026: the form can give an owned cold contact to someone in its pod; '' keeps the owner.
  const [newOwner, setNewOwner] = useState('');
  const [interest, setInterest] = useState(start0?.interest ?? '');
  const [decisionMaker, setDecisionMaker] = useState(start0?.decisionMaker ?? '');
  const [products, setProducts] = useState<string[]>(start0?.products ?? []);
  const [lineOpen, setLineOpen] = useState(Boolean(start0 && isLineProblem(start0.answers.who)));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ message: string; followUp: { addMeeting: string | null; moveToCrm: string | null } | null } | null>(null);
  const [pending, start] = useTransition();
  const [ask, dialog] = useConfirm();
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);

  const load = useCallback(async () => {
    // M47: a failed read (a network blip, a deploy) says so and offers Try again, instead of waiting for ever.
    const r = await loadCallFormAction(callId).catch(() => ({ ok: false as const, error: 'Cadence could not open the form just now. Check your connection and try again.', retry: true }));
    setLoaded(r);
    if (!r.ok) return;
    const v = startingValues(r.context, readDraft(callId));
    setAnswers(v.answers); setRating(v.rating); setNotes(v.notes); setChosenStep(v.step); setStepTouched(v.stepTouched); setDayKey(v.dayKey); setPicked(v.date); setTime(v.time);
    setWhat(v.what); setWhatTouched(v.whatTouched); setWhy(v.why); setInterest(v.interest); setDecisionMaker(v.decisionMaker); setProducts(v.products); setCloses(v.closes);
    setLineOpen(isLineProblem(v.answers.who));
  }, [callId]);
  useEffect(() => { void load(); }, [load]);

  const ctx = loaded?.ok ? loaded.context : null;
  // N045: focus starts on the first question, on the answer already chosen if there is one.
  useEffect(() => {
    if (!ctx) return;
    const first = formRef.current?.querySelector<HTMLElement>('[data-question] button[aria-checked="true"]') ?? formRef.current?.querySelector<HTMLElement>('[data-question] button:not(:disabled)');
    first?.focus({ preventScroll: true });
  }, [ctx]);
  // B087: what is typed survives closing the form and a refresh, until the form is in.
  useEffect(() => {
    if (ctx && !saved) writeDraft(callId, { answers, notes, rating, step: stepTouched ? chosenStep : '', date: picked, dayKey, time, what: whatTouched ? what : '', interest, decisionMaker, products, why });
  }, [callId, ctx, saved, answers, notes, rating, chosenStep, stepTouched, picked, dayKey, time, what, whatTouched, interest, decisionMaker, products, why]);

  if (!loaded) return <p className="text-[13px] text-ink-600" role="status">Opening the form</p>;
  if (!loaded.ok || !ctx) {
    // B184: saved in another tab: say so, and keep what was typed here so it can be copied.
    const draft = readDraft(callId);
    return <div className="space-y-3">
      <Notice tone="warn">{loaded.ok ? 'This form could not be opened.' : loaded.error}</Notice>
      {draft?.notes ? <label className="block text-xs text-ink-600">What you typed here<textarea readOnly rows={4} value={draft.notes} className="mt-1 w-full" /></label> : null}
      <div className="flex justify-end gap-2">
        {!loaded.ok && 'retry' in loaded ? <button type="button" className="btn-primary" onClick={() => { setLoaded(null); void load(); }}>Try again</button> : null}
        <button type="button" className="btn-secondary" onClick={() => { if (loaded.ok || !('retry' in loaded)) dropDraft(callId); onClose(); router.refresh(); }}>Close</button>
      </div>
    </div>;
  }

  if (saved) {
    return <div className="space-y-4" role="status">
      <Notice tone="success">{saved.message}</Notice>
      {saved.followUp ? <div className="flex flex-wrap gap-2">
        {saved.followUp.addMeeting ? <Link href={saved.followUp.addMeeting} className="btn-primary btn-sm" onClick={onClose}>Add meeting</Link> : null}
        {saved.followUp.moveToCrm ? <Link href={saved.followUp.moveToCrm} className="btn-primary btn-sm" onClick={onClose}>Move to CRM</Link> : null}
      </div> : null}
      <div className="flex justify-end"><button type="button" className="btn-secondary" onClick={onClose}>Close</button></div>
    </div>;
  }

  const incoming = ctx.incoming;
  // The open next step, once picked under "This call closes", is closed by this call: there is nothing left to keep.
  const view: CallFormContext = ctx.open?.key && closes === ctx.open.key && !ctx.open.repeats ? { ...ctx, open: null } : ctx;
  const outcomeKey = outcomeOf(answers, incoming);
  const chosen = outcomeKey ? ctx.outcomes.find((o) => o.key === outcomeKey) : undefined;
  const reached = reachedAdvisor(answers, incoming);
  const first = ctx.who?.firstName ?? 'them';
  const plan = proposedStep(chosen, answers, view);
  const steps = stepChoices(chosen, reached, view);
  const step = stepTouched && steps.includes(chosenStep) ? chosenStep : plan.step;
  const rules = ctx.callBackRules ?? DEFAULT_CALL_BACK_RULES;
  // The rule's day holds while the step is the one the rule proposed; another step starts two working days on.
  const rule = plan.rule && step === plan.step ? plan.rule : null;
  const days = dayChoices(ctx, rule);
  const date = step === 'meeting' ? picked : dayKey === 'pick' ? picked : (days.find((d) => d.key === dayKey) ?? days[0]).date;
  const stepWords = (key: string) => key === 'keep' && view.open ? `Keep: ${view.open.words}${view.open.repeats ? ' (repeats)' : ''}` : key === 'campaign' && ctx.campaign ? `The campaign continues${ctx.campaign.next ? `: next is ${ctx.campaign.next}` : ''}` : ctx.campaign && !reached && DATED.has(key) && key !== 'meeting' ? `Take ${first} out: ${STEP_LABELS[key].toLowerCase()}` : STEP_LABELS[key];
  // N043 (PLAN 4.6): "What" starts as "Follow up: <first line of the notes>", for the rep to edit.
  const firstLine = notes.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const whatShown = whatTouched ? what : DATED.has(step) && firstLine ? `Follow up: ${firstLine}`.slice(0, 200) : '';
  // Mirrors noNextStepNeedsReason (src/lib/calls/form.ts): a chosen No further action says why.
  const whyNeeded = step === 'none' && Boolean(ctx.who?.active) && chosen?.group !== 'stop';
  const missing = missingAnswer(answers, incoming)
    ?? (!chosen ? 'Settings > Rules is missing this call\'s outcome. Ask an admin.' : null)
    ?? (reached && !rating ? 'Rate the call.' : null)
    ?? (reached && !notes.trim() ? 'Write what was said.' : null)
    ?? (!steps.includes(step) ? 'Pick the next step.' : null)
    ?? (DATED.has(step) && !(date && isLocalDate(date)) ? step === 'meeting' ? 'Pick the day of the meeting.' : 'Pick the day of the next step.' : null)
    ?? (DATED.has(step) && date && date < ctx.today ? 'The next step cannot be in the past.' : null)
    ?? (step === 'meeting' && !time ? 'Give the meeting its time.' : null)
    ?? (whyNeeded && !why.trim() ? 'Say why there is no next step.' : null)
    ?? (closes === '' ? 'Say which step this call closes, or none.' : null);

  /** An answer changed: what depends on it is asked again, and the next step goes back to what the answers propose. */
  const answer = (patch: Partial<CallAnswers>) => {
    setAnswers((a) => {
      const next = { ...a, ...patch };
      if ('who' in patch && patch.who !== a.who) { next.gatekeeper = ''; next.reach = ''; }
      if ('gatekeeper' in patch && patch.gatekeeper !== a.gatekeeper) next.reach = '';
      if (!reachedAdvisor(next, incoming)) { next.ending = ''; next.reasons = []; }
      if (next.ending !== 'not_interested') next.reasons = [];
      return next;
    });
    setStepTouched(false); setDayKey('rule'); setError(null);
  };
  const toggle = <T,>(v: T, set: (fn: (list: T[]) => T[]) => void) => set((list) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]));

  const submit = async () => {
    if (missing || !chosen) return;
    // N042: an outcome that stops the outreach asks first, naming every effect.
    if (chosen.group === 'stop') {
      const yes = await ask({ title: `${chosen.label}?`, effects: stopEffects(chosen, view), confirmLabel: `Save: ${chosen.label}`, tone: 'danger' });
      if (!yes) return;
    }
    const fd = new FormData();
    fd.set('callId', callId);
    fd.set('outcome', chosen.key);
    fd.set('answers', JSON.stringify(cleanAnswers(answers, incoming)));
    fd.set('notes', notes);
    // M33: what belongs to a conversation is sent only when there was one.
    if (reached) {
      if (rating) fd.set('rating', String(rating));
      if (interest) fd.set('interest', interest);
      if (decisionMaker) fd.set('decisionMaker', decisionMaker);
      for (const p of products) fd.append('productsDiscussed', p);
    }
    fd.set('nextStep', step);
    if (DATED.has(step)) fd.set('nextStepDate', date);
    if (step === 'meeting' && time) fd.set('meetingTime', time);
    fd.set('what', whatShown);
    if (whyNeeded) fd.set('noNextStepReason', why);
    if (closes !== null) fd.set('closes', closes);
    if (ctx.claim) { fd.set('claimShown', '1'); fd.set('claim', claim ? '1' : '0'); }
    if (ctx.owner && newOwner && newOwner !== ctx.owner.currentId) fd.set('newOwnerId', newOwner);
    start(async () => {
      const r = await submitCallFormAction(fd);
      if (!r.ok) { setError(r.error); return; }
      dropDraft(callId);
      setSaved({ message: r.message ?? 'Saved.', followUp: (r.data as { followUp?: { addMeeting: string | null; moveToCrm: string | null } | null } | undefined)?.followUp ?? null });
      router.refresh();
    });
  };

  const silentOff = ctx.talked ? `This call lasted ${ctx.talk ?? 'a while'}, so someone or something picked up.` : null;
  const lineChosen = isLineProblem(answers.who);
  const whoChoices: Choice[] = incoming
    ? (['advisor', 'gatekeeper', 'nobody'] as Who[]).map((w) => ({ value: w, label: INCOMING_WHO_WORDS[w]!, off: w === 'nobody' ? silentOff : null }))
    : (['advisor', 'gatekeeper', 'menu', 'voicemail', 'nobody'] as Who[]).map((w) => ({ value: w, label: WHO_WORDS[w], off: w === 'nobody' ? silentOff : null }));
  const reach = reachChoices(answers, incoming);
  const reachTitle = answers.who === 'menu' ? 'Where did the menu get you?' : answers.who === 'voicemail' || answers.gatekeeper === 'to_voicemail' ? 'Did you leave a voicemail?' : 'Did you get through?';
  const subject = ctx.who ? <Link href={ctx.who.href} className="hover:underline">{ctx.name}</Link> : ctx.firm ? <>{ctx.firm} ({ctx.number ?? 'unknown number'})</> : ctx.number ?? 'Unknown number';

  return <form ref={formRef} aria-label={`Form for your ${incoming ? 'call from' : 'call with'} ${ctx.name ?? 'an unknown number'}`} className="space-y-5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    {dialog}
    <div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-y border-line py-3 sm:grid-cols-3">
        <Fact label={incoming ? 'From' : 'With'}>{subject}{ctx.about?.firm || ctx.about?.title ? <span className="block text-[12.5px] font-medium text-ink-700">{[ctx.about.title, ctx.about.firm].filter(Boolean).join(', ')}</span> : null}</Fact>
        <Fact label="When">{ctx.at}{incoming ? <span className="block text-[12.5px] font-medium text-ink-700">They called you</span> : null}</Fact>
        <Fact label="Talk time">{ctx.talk ?? 'None'}</Fact>
      </dl>
      <ClosesLine ctx={ctx} closes={closes} setCloses={setCloses} />
    </div>
    {ctx.who?.standing ? <Notice tone="warn">{ctx.who.standing}</Notice> : null}
    {!ctx.who ? <WhoWasIt ctx={ctx} onChosen={() => { setLoaded(null); void load(); }} notSales={<NotSalesButton ctx={ctx} className="btn-secondary btn-sm" onMarked={() => { dropDraft(callId); onClose(); router.refresh(); }} />} /> : null}
    {ctx.colleague && !(newOwner && newOwner !== ctx.owner?.currentId) ? <Notice tone="info">{ctx.colleague}</Notice> : null}

    <div className="space-y-4">
      <div>
        <Choices name="who" title={incoming ? 'Who did you speak to?' : 'Who answered?'} help={incoming ? HELP.incomingWho : HELP.who} choices={whoChoices} value={lineChosen ? '' : answers.who} onPick={(v) => { setLineOpen(false); answer({ who: answers.who === v ? '' : v as Who }); }} />
        {!incoming && !lineOpen && !lineChosen ? <p className="mt-1.5 text-right"><button type="button" className="text-[13px] font-medium text-ink-700 underline decoration-ink-300 underline-offset-4 hover:text-ink-900" onClick={() => setLineOpen(true)}>Busy, wrong number or not in service</button></p> : null}
        {silentOff && !incoming ? <p className="mt-1.5 text-[12.5px] text-ink-700">Nobody and Busy are off: {silentOff.charAt(0).toLowerCase() + silentOff.slice(1)}</p> : null}
      </div>
      {!incoming && (lineOpen || lineChosen) ? <Choices name="line" title="What was wrong with the line?" help={HELP.line} choices={[{ value: 'busy', label: 'Busy', off: silentOff }, { value: 'wrong_number', label: 'Wrong number', stop: true }, { value: 'not_in_service', label: 'Not in service', stop: true }]} value={lineChosen ? answers.who : ''} onPick={(v) => answer({ who: answers.who === v ? '' : v as Who })} /> : null}
      {!incoming && answers.who === 'gatekeeper' ? <Choices name="gatekeeper" title="What did the gatekeeper do?" help={HELP.gatekeeper} choices={GATEKEEPER.map((g) => ({ value: g, label: GATEKEEPER_WORDS[g] }))} value={answers.gatekeeper} onPick={(v) => answer({ gatekeeper: answers.gatekeeper === v ? '' : v as CallAnswers['gatekeeper'] })} /> : null}
      {reach ? <Choices name="reach" title={reachTitle} help={HELP.reach} choices={reach.map((r) => ({ value: r, label: REACH_WORDS[r] }))} value={answers.reach} onPick={(v) => answer({ reach: answers.reach === v ? '' : v as CallAnswers['reach'] })} /> : null}
      {answers.who === 'gatekeeper' ? <TextAnswer name="gatekeeperName" title={incoming ? 'Their name' : "Gatekeeper's name"} help={HELP.gatekeeperName} optional value={answers.gatekeeperName} maxLength={120} onChange={(v) => setAnswers((a) => ({ ...a, gatekeeperName: v }))} /> : null}

      {reached ? <>
        <Choices name="ending" title="How did it end?" help={HELP.ending} choices={ENDING.map((e) => ({ value: e, label: ENDING_WORDS[e], stop: e === 'not_interested' || e === 'do_not_contact' }))} value={answers.ending} onPick={(v) => answer({ ending: answers.ending === v ? '' : v as CallAnswers['ending'] })} />
        {answers.ending === 'not_interested' ? <Choices name="reasons" many title="Why did they say no?" hint="Tap all that apply." help={HELP.reasons} choices={REASONS.map((r) => ({ value: r, label: REASON_WORDS[r] }))} value={answers.reasons} onPick={(v) => answer({ reasons: answers.reasons.includes(v as CallAnswers['reasons'][number]) ? answers.reasons.filter((x) => x !== v) : [...answers.reasons, v as CallAnswers['reasons'][number]] })} /> : null}
        {answers.ending && answers.ending !== 'do_not_contact' ? <TextAnswer name="theirWords" title="Their objection, in their words" help={HELP.theirWords} optional value={answers.theirWords} maxLength={2000} placeholder="We've been with the same custodian for 12 years." onChange={(v) => setAnswers((a) => ({ ...a, theirWords: v }))} /> : null}
        <Choices name="rating" title="How did the call go?" hint="1 poor, 5 great" help={HELP.rating} choices={[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: String(n) }))} value={rating ? String(rating) : ''} onPick={(v) => setRating(rating === Number(v) ? null : Number(v))} />
        <TextAnswer name="notes" title="What was said" help={HELP.said} rows={3} value={notes} maxLength={10_000} onChange={setNotes} />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Choices name="interest" title="Interest" help={HELP.interest} optional choices={[{ value: 'hot', label: 'Hot' }, { value: 'warm', label: 'Warm' }, { value: 'cold', label: 'Cold' }]} value={interest} onPick={(v) => setInterest(interest === v ? '' : v)} />
          <Choices name="decisionMaker" title="Decision maker" help={HELP.decisionMaker} optional choices={[{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }, { value: 'unknown', label: 'Unknown' }]} value={decisionMaker} onPick={(v) => setDecisionMaker(decisionMaker === v ? '' : v)} />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Choices name="products" many title="Products discussed" help={HELP.products} optional choices={ctx.products.map((p) => ({ value: p.key, label: p.label }))} value={products} onPick={(v) => toggle(v, setProducts)} />
          <Choices name="custodian" title="Custodian" help={HELP.custodian} optional choices={CUSTODIANS.map((c) => ({ value: c, label: CUSTODIAN_WORDS[c] }))} value={answers.custodian} onPick={(v) => setAnswers((a) => ({ ...a, custodian: a.custodian === v ? '' : v as CallAnswers['custodian'] }))} />
        </div>
        {incoming ? <Choices name="calledBecause" title="What made them call?" help={HELP.calledBecause} optional choices={CALLED_BECAUSE.map((c) => ({ value: c, label: CALLED_WORDS[c] }))} value={answers.calledBecause} onPick={(v) => setAnswers((a) => ({ ...a, calledBecause: a.calledBecause === v ? '' : v as CallAnswers['calledBecause'] }))} /> : null}
      </> : chosen ? <TextAnswer name="notes" title="Notes" optional rows={2} value={notes} maxLength={10_000} onChange={setNotes} /> : null}
    </div>

    {chosen ? <fieldset className="space-y-3 border-t border-line pt-4">
      <legend className="sr-only">What happens next</legend>
      <Title text="What happens next" help={HELP.nextStep} />
      {chosen.group === 'stop' ? <Notice tone="error"><span className="block font-semibold">Saving this ends:</span><ul className="mt-1 list-disc pl-5">{stopEffects(chosen, view).map((e) => <li key={e}>{e}</li>)}</ul></Notice> : null}
      {reached && chosen.group === 'reached' && ctx.campaign ? <p className="text-[13px] text-ink-800">{first} answered, so {ctx.campaign.name} ends. Set a dated next step, or pick No further action and say why.</p> : null}
      <div className="flex flex-wrap items-end gap-2">
        <label className="block text-[12.5px] font-semibold text-ink-800">Next step<select name="nextStep" value={steps.includes(step) ? step : ''} onChange={(e) => { setChosenStep(e.target.value); setStepTouched(true); setDayKey(e.target.value === 'meeting' ? 'pick' : 'rule'); }} className="mt-1 block max-w-full">{!steps.includes(step) ? <option value="" disabled>Pick one</option> : null}{steps.map((s) => <option key={s} value={s}>{stepWords(s)}</option>)}</select></label>
        {step === 'meeting' ? <>
          <label className="block text-[12.5px] font-semibold text-ink-800">Day<input type="date" name="nextStepDate" value={picked} min={ctx.today} onChange={(e) => setPicked(e.target.value)} className="mt-1 block" /></label>
          <label className="block text-[12.5px] font-semibold text-ink-800">Time<input type="time" name="meetingTime" value={time} onChange={(e) => setTime(e.target.value)} className="mt-1 block" /></label>
        </> : null}
      </div>
      {DATED.has(step) && step !== 'meeting' ? <div className="space-y-2">
        <div className={clsx('grid gap-1 rounded-xl bg-[#eef0ec] p-1', days.length + 1 <= 4 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3 sm:grid-cols-6')} role="radiogroup" aria-label="Day of the next step">
          {[...days, { key: 'pick' as DayKey, date: '' as LocalDate, label: 'Pick a day' }].map((d) => {
            const on = dayKey === d.key || (d.key === 'rule' && !days.some((x) => x.key === dayKey) && dayKey !== 'pick');
            return <button key={d.key} type="button" role="radio" aria-checked={on} onClick={() => { setDayKey(d.key); if (d.key === 'pick' && !picked) setPicked(date); }} className={clsx('rounded-lg px-2 py-2 text-center text-[13px] font-medium leading-tight transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500', on ? 'bg-brand-900 text-white shadow-surface' : 'text-ink-800 hover:bg-white')}>{d.label}</button>;
          })}
        </div>
        {dayKey === 'pick' ? <input type="date" aria-label="Day of the next step" value={picked} min={ctx.today} onChange={(e) => setPicked(e.target.value)} /> : null}
        <p className="text-[13px] text-ink-800">{rule ? `${CALL_BACK_RULE_INFO[rule].after}: ${STEP_LABELS[CALL_BACK_RULE_INFO[rule].step].toLowerCase()} in ${waitWords(rules[rule])}.` : 'Two working days on, unless you pick another day.'} {date ? <span className="font-semibold text-ink-900">{STEP_LABELS[step]} on {shortDay(date as LocalDate)}.</span> : null}</p>
      </div> : null}
      {DATED.has(step) ? <WorkingDayHint date={date} workingDays={ctx.workingDays ?? []} onMove={(d) => { setDayKey('pick'); setPicked(d); }} /> : null}
      {DATED.has(step) ? <label className="block text-[12.5px] font-semibold text-ink-800">What, in a few words<input value={whatShown} maxLength={200} placeholder={STEP_LABELS[step]} onChange={(e) => { setWhat(e.target.value); setWhatTouched(true); }} className="mt-1 w-full font-normal" /></label> : null}
      {whyNeeded ? <label className="block text-[12.5px] font-semibold text-ink-800">Why no next step<textarea name="noNextStepReason" rows={2} maxLength={500} value={why} placeholder="A one-off call: they only needed the event tickets" onChange={(e) => setWhy(e.target.value)} className="mt-1 w-full font-normal" /></label> : null}
      {step === 'none' && view.open ? <p className="text-[13px] text-ink-800">No further action cancels the open next step ({view.open.words}).</p> : null}
      {step === 'keep' && view.open?.repeats ? <p className="text-[13px] text-ink-800">This call counts as done for the repeating step; it rolls on to its next date.</p> : null}
      {DATED.has(step) && view.open?.repeats ? <p className="text-[13px] text-ink-900">{view.open.words} repeats. This one-off step replaces it, and it stops repeating. Pick Keep to keep it.</p> : null}
      {ctx.owner ? <label className="block text-[12.5px] font-semibold text-ink-800">Owner after this call<select name="newOwnerChoice" value={newOwner || ctx.owner.currentId} onChange={(e) => setNewOwner(e.target.value === ctx.owner!.currentId ? '' : e.target.value)} className="mt-1 block max-w-full">{ctx.owner.choices.map((c) => <option key={c.id} value={c.id}>{c.id === ctx.owner!.currentId ? `${c.name} (keeps it)` : c.name}</option>)}</select></label> : null}
      {ctx.owner && newOwner && newOwner !== ctx.owner.currentId ? <p className="text-[13px] text-ink-800">{first} goes to {ctx.owner.choices.find((c) => c.id === newOwner)?.name ?? 'them'} with their open work, and the next step is theirs.</p> : null}
      {ctx.claim && DATED.has(step) ? <label className="flex items-center gap-2 text-[13px] text-ink-800"><input type="checkbox" checked={claim} onChange={(e) => setClaim(e.target.checked)} />{ctx.claim}</label> : null}
    </fieldset> : null}

    {error ? <p role="alert" className="text-sm font-medium text-red-700">{error}</p> : null}
    <div className="sticky bottom-0 -mx-5 -mb-5 flex flex-wrap items-center justify-between gap-2 border-t border-line bg-white px-5 py-3">
      <span className="flex flex-wrap items-center gap-1">
        <DiscardLink ctx={ctx} onDiscarded={() => { dropDraft(callId); onClose(); router.refresh(); }} />
        {ctx.who ? <NotSalesButton ctx={ctx} className="btn-ghost btn-sm" onMarked={() => { dropDraft(callId); onClose(); router.refresh(); }} /> : null}
      </span>
      <span className="flex items-center gap-3">
        {missing ? <span className="text-[13px] font-medium text-ink-800" aria-live="polite">{missing}</span> : null}
        <button type="submit" className="btn-primary" disabled={pending || Boolean(missing)}>{pending ? 'Saving' : 'Save'}</button>
      </span>
    </div>
  </form>;
}

/** "Closes Call 2 of Q4 Harbor" with "Not for this step", a choice when the rule could not decide, or "Extra call: closes nothing" (N013). */
function ClosesLine({ ctx, closes, setCloses }: { ctx: CallFormContext; closes: string | null; setCloses: (v: string) => void }) {
  const label = <span className="flex items-center text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-600">This call closes<InfoTip title="This call closes" hover>{HELP.closes}</InfoTip></span>;
  const wrap = (body: ReactNode) => <div className="border-b border-line py-3">{label}<div className="mt-0.5 text-[14px] font-semibold leading-snug text-ink-900">{body}</div></div>;
  if (ctx.incoming) return wrap('Nothing: an incoming call closes no step.');
  const { linked, choices } = ctx.closes;
  if (linked && closes === linked.key) return wrap(<>{linked.words} <button type="button" className="ml-2 text-[13px] font-medium text-ink-700 underline decoration-ink-300 underline-offset-4 hover:text-ink-900" onClick={() => setCloses('none')}>Not for this step</button></>);
  if (!choices.length) return wrap('Nothing: an extra call.');
  return wrap(<select aria-label="Which step does this call close?" value={closes ?? ''} onChange={(e) => setCloses(e.target.value)} className="mt-1 max-w-full font-normal"><option value="" disabled>Pick which step it closes</option>{choices.map((c) => <option key={c.key} value={c.key}>{c.words}</option>)}<option value="none">None: an extra call</option></select>);
}

/** B026: "Who did you speak to?": the people the line rings, a search of CRM people and cold contacts, or someone new. */
function WhoWasIt({ ctx, onChosen, notSales }: { ctx: CallFormContext; onChosen: () => void; notSales: React.ReactNode }) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<CallContactOption[]>([]);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  useEffect(() => {
    if (query.trim().length < 2) { setFound([]); return; }
    let live = true;
    const t = setTimeout(async () => { const r = await searchCallContactsAction(query).catch(() => []); if (live) setFound(r); }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [query]);
  const choose = (key: string) => start(async () => {
    const fd = new FormData(); fd.set('callId', ctx.callId); fd.set('contact', key);
    const r = await chooseCallContactAction(fd);
    if (r.ok) onChosen(); else setError(r.error);
  });
  return <div className="space-y-2 rounded-xl border border-line p-3">
    <p className="text-[13px] font-medium text-ink-900">Who did you speak to?</p>
    <p className="text-[12.5px] text-ink-600">{ctx.candidates.length ? 'This number rings more than one person, or a firm\'s main line.' : 'Nobody in Cadence has this number.'} Until you say, the form can save no next step.</p>
    {ctx.candidates.length ? <div className="flex flex-wrap gap-1.5">{ctx.candidates.map((c) => <button key={c.key} type="button" disabled={pending} className="btn-secondary btn-sm" onClick={() => choose(c.key)}>{c.name}{c.cold ? ' (cold contact)' : ''}</button>)}</div> : null}
    <input type="search" aria-label="Find the person" placeholder="Find by name, email, phone or firm" value={query} onChange={(e) => setQuery(e.target.value)} className="w-full" />
    {found.length ? <ul className="divide-y divide-line rounded-lg border border-line">{found.map((f) => <li key={f.key}><button type="button" disabled={pending} className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[13px] hover:bg-canvas" onClick={() => choose(f.key)}><span><span className="text-ink-900">{f.name}</span>{f.sub ? <span className="text-ink-500"> · {f.sub}</span> : null}</span><span className="text-[12px] text-ink-500">{f.cold ? 'Cold contact' : 'CRM'}</span></button></li>)}</ul> : null}
    {adding ? <AddContact callId={ctx.callId} onAdded={onChosen} onCancel={() => setAdding(false)} /> : <button type="button" className="btn-ghost btn-sm" onClick={() => setAdding(true)}>Add someone new</button>}
    {error ? <p role="alert" className="text-[12.5px] text-red-700">{error}</p> : null}
    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
      <span className="text-[12.5px] text-ink-600">Not someone we sell to, like a restaurant or a supplier?</span>
      {notSales}
    </div>
  </div>;
}

/**
 * "Not a sales call" (owner, 8 Dec 2026): a call that was never outreach, at any age. It asks what the
 * call was, and offers to take the rep's other waiting calls to the same number with it.
 */
function NotSalesButton({ ctx, className, onMarked }: { ctx: CallFormContext; className: string; onMarked: () => void }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const more = ctx.notSales?.sameNumber ?? 0;
  const [sameNumber, setSameNumber] = useState(true);
  return <>
    <button type="button" className={className} onClick={() => { setError(null); setOpen(true); }}>Not a sales call</button>
    {open ? <ConfirmDialog
      title="Not a sales call?"
      effects={['It counts nowhere: not in Reports, not as a touch.', 'Any step it was for stays open.', 'Leaders see that it was marked, and what it was.']}
      confirmLabel="Not a sales call"
      reason={{ label: 'What was the call', required: true, placeholder: 'Booking lunch at a restaurant', maxLength: 300, missingHint: 'Say what the call was to go on.' }}
      pending={pending}
      error={error}
      onCancel={() => setOpen(false)}
      onConfirm={({ reason }) => start(async () => {
        const fd = new FormData(); fd.set('callId', ctx.callId); fd.set('what', reason); if (more && sameNumber) fd.set('sameNumber', '1');
        const r = await markNotSalesCallAction(fd);
        if (r.ok) { setOpen(false); onMarked(); } else setError(r.error);
      })}
    >
      {more ? <label className="flex items-start gap-2 text-[13px] text-ink-800"><input type="checkbox" className="mt-0.5" checked={sameNumber} onChange={(e) => setSameNumber(e.target.checked)} />Also your {more === 1 ? 'other waiting call' : `${more} other waiting calls`} to {ctx.number ?? 'this number'}</label> : null}
    </ConfirmDialog> : null}
  </>;
}

function AddContact({ callId, onAdded, onCancel }: { callId: string; onAdded: () => void; onCancel: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return <div className="space-y-2" role="group" aria-label="Add someone new">
    <p className="text-[12.5px] text-ink-600">They go into Cold outreach with this call&apos;s number, as yours.</p>
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" id={`add-${callId}`}>
      <input aria-label="First name" placeholder="First name" name="firstName" />
      <input aria-label="Last name" placeholder="Last name" name="lastName" />
      <input aria-label="Firm" placeholder="Firm" name="companyName" />
    </div>
    {error ? <p role="alert" className="text-[12.5px] text-red-700">{error}</p> : null}
    <div className="flex gap-2">
      <button type="button" className="btn-secondary btn-sm" disabled={pending} onClick={() => {
        const box = document.getElementById(`add-${callId}`);
        const fd = new FormData();
        fd.set('callId', callId);
        for (const el of Array.from(box?.querySelectorAll('input') ?? [])) fd.set(el.name, el.value);
        start(async () => { const r = await addCallContactAction(fd); if (r.ok) onAdded(); else setError(r.error); });
      }}>Add and continue</button>
      <button type="button" className="btn-ghost btn-sm" onClick={onCancel}>Cancel</button>
    </div>
  </div>;
}

/** B024: "Logged by mistake?" before the form is in and within a day, with a reason leaders see. */
function DiscardLink({ ctx, onDiscarded }: { ctx: CallFormContext; onDiscarded: () => void }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  if (ctx.discard) return <span />;
  return <>
    <button type="button" className="btn-ghost btn-sm" onClick={() => setOpen(true)}>Not a real call? Discard</button>
    {open ? <ConfirmDialog
      title="Discard this call?"
      effects={['It counts nowhere: not in Reports, not as a touch.', 'Any step it was for stays open.', 'Leaders see that it was discarded, and why.']}
      confirmLabel="Discard"
      tone="danger"
      reason={{ label: 'Why', required: true, placeholder: 'Dialled the wrong number' }}
      pending={pending}
      error={error}
      onCancel={() => setOpen(false)}
      onConfirm={({ reason }) => start(async () => {
        const fd = new FormData(); fd.set('callId', ctx.callId); fd.set('reason', reason);
        const r = await discardCallAction(fd);
        if (r.ok) { setOpen(false); onDiscarded(); } else setError(r.error);
      })}
    /> : null}
  </>;
}

/** The form in its dialog: outside clicks do nothing, and Esc asks first (B087). */
export function CallFormDialog({ callId, title, onClose }: { callId: string; title: string; onClose: () => void }) {
  const [leaving, setLeaving] = useState(false);
  return <Modal label={title} onClose={() => setLeaving(true)} closeOnBackdrop={false} className="max-w-xl">
    <div className="p-5">
      <div className="mb-3 flex items-start justify-between gap-3"><h2 className="text-base font-semibold text-ink-900">{title}</h2><button type="button" className="btn-ghost btn-sm" onClick={() => setLeaving(true)}>Finish later</button></div>
      <PostCallForm callId={callId} onClose={onClose} />
    </div>
    {leaving ? <ConfirmDialog title="Finish later?" body="You can't call anyone until it's in. What you typed is kept on this computer." confirmLabel="Finish later" cancelLabel="Keep filling it in" onCancel={() => setLeaving(false)} onConfirm={() => { setLeaving(false); onClose(); }} /> : null}
  </Modal>;
}

/**
 * The calls waiting for their form, as a Notice inside the page (B088): the real total and every
 * call, incoming ones marked, each opening its form. Before the import has read a call back, the
 * notice says the form will open here (PLAN 4.6). The dialog stays open when its call leaves the
 * list, so a save in another tab never loses what was typed here (B184).
 */
/** B088: the notice names the oldest few and counts the rest, so a backlog never fills the screen. */
export const PENDING_SHOWN = 5;

export function PendingCalls({ calls, total, calling }: { calls: PendingCall[]; total: number; calling: string | null }) {
  const [open, setOpen] = useState<PendingCall | null>(null);
  // Owner, 8 Dec 2026: a rep with 31 forms waiting must see all 31, not five and a count.
  const [all, setAll] = useState(false);
  useEffect(() => {
    const fill = () => { if (calls[0]) setOpen(calls[0]); };
    window.addEventListener(OPEN_FORM_EVENT, fill);
    return () => window.removeEventListener(OPEN_FORM_EVENT, fill);
  }, [calls]);
  const label = (c: PendingCall) => `${c.incoming ? 'Call from' : 'Call with'} ${c.name}${c.incoming ? ' (incoming)' : ''}`;
  return <>
    {total ? <div className="px-4 pt-3 sm:px-9"><Notice tone="warn">
      <div className="flex flex-wrap items-center justify-between gap-2" role="region" aria-label="Calls waiting for their form">
        <span className="text-[14px] font-semibold text-ink-900">{total === 1 ? '1 call needs its form' : `${total} calls need their form`} before you can call again.</span>
        <span className="flex flex-wrap gap-2">
          {total > PENDING_SHOWN ? <button type="button" className="btn-secondary btn-sm" onClick={() => setAll(true)}>See all {total}</button> : null}
          <button type="button" className="btn-secondary btn-sm" onClick={() => calls[0] && setOpen(calls[0])}>Fill the first</button>
        </span>
      </div>
      <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">{calls.slice(0, PENDING_SHOWN).map((c) => <li key={c.id}><button type="button" className="underline-offset-2 hover:underline" onClick={() => setOpen(c)}>{label(c)} · {c.at}</button></li>)}{total > Math.min(calls.length, PENDING_SHOWN) ? <li>and {total - Math.min(calls.length, PENDING_SHOWN)} more</li> : null}</ul>
    </Notice></div> : calling ? <div className="px-6 pt-3"><Notice tone="info">Calling {calling}… when you hang up, the form opens here (within 2 minutes).</Notice></div> : null}
    {all ? <Modal label={`${total} calls waiting for their form`} onClose={() => setAll(false)} className="max-w-xl">
      <div className="space-y-3 p-5">
        <h2 className="text-base font-semibold text-ink-900">{total} calls need their form</h2>
        <p className="text-[13px] text-ink-600">Oldest first. Calls from the dialpad wait here too, and Cadence&apos;s Call button waits until every one is in.</p>
        <ol className="max-h-[60vh] divide-y divide-line overflow-y-auto rounded-xl border border-line">{calls.map((c, i) => <li key={c.id} className="flex items-center justify-between gap-3 px-3 py-2 text-[13px]">
          <span><span className="mr-2 tabular-nums text-ink-500">{i + 1}</span><span className="font-medium text-ink-900">{label(c)}</span><span className="text-ink-600"> · {c.at}</span></span>
          <button type="button" className="btn-secondary btn-sm" onClick={() => { setAll(false); setOpen(c); }}>Fill in</button>
        </li>)}</ol>
        {total > calls.length ? <p className="text-[12.5px] text-ink-600">And {total - calls.length} newer than these; they show here as these are filled in.</p> : null}
        <div className="flex justify-end"><button type="button" className="btn-secondary" onClick={() => setAll(false)}>Close</button></div>
      </div>
    </Modal> : null}
    {open ? <CallFormDialog callId={open.id} title={label(open)} onClose={() => setOpen(null)} /> : null}
  </>;
}
