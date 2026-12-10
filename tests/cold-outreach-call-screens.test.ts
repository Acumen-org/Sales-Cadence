import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallFormContext } from '@/lib/calls/form-context';
import { NO_ANSWERS, type CallAnswers } from '@/lib/calls/answers';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));

const { CallButton } = await import('@/components/calls/call-button');
const { defaultStep, dropDraft, PendingCalls, PostCallForm, readDraft, startingValues, stopEffects, writeDraft } = await import('@/components/calls/post-call-form');
const { LogCallButton } = await import('@/components/calls/log-call');
const { CallerNumberRow } = await import('@/components/settings/sandbox-settings');

/**
 * W4's screens (PLAN 4.6): the post-call form, the waiting-forms notice, the Call button's reason and
 * Log a call, drawn on the server the way the page first paints them. Each test is named after its bug.
 * The form asks questions since 9 Dec 2026 (owner); a test that needs answers gives them as a kept draft.
 */

const outcomes: CallFormContext['outcomes'] = [
  { key: 'connected', label: 'Connected', answered: true, group: 'reached', disabled: null },
  { key: 'gatekeeper', label: 'Spoke to gatekeeper', answered: false, group: 'not_reached', disabled: null },
  { key: 'meeting_booked', label: 'Meeting booked', answered: true, group: 'reached', disabled: null },
  { key: 'no_answer', label: 'No answer', answered: false, group: 'not_reached', disabled: null },
  { key: 'voicemail', label: 'Left voicemail', answered: false, group: 'not_reached', disabled: null },
  { key: 'voicemail_none', label: 'Voicemail, none left', answered: false, group: 'not_reached', disabled: null },
  { key: 'busy', label: 'Busy / call back', answered: false, group: 'not_reached', disabled: null },
  { key: 'not_interested', label: 'Not interested', answered: true, group: 'stop', disabled: null },
  { key: 'wrong_number', label: 'Wrong number', answered: false, group: 'stop', disabled: null },
  { key: 'do_not_contact', label: 'Asked not to be contacted', answered: true, group: 'stop', disabled: null },
];

function context(over: Partial<CallFormContext> = {}): CallFormContext {
  return {
    callId: 'call-1', incoming: false, name: 'Jane Doe', number: '+13125550100', at: 'yesterday 20:20 CT', talk: '3m 12s',
    who: { kind: 'cold', id: 'c1', href: '/cold-outreach/c1', active: true, standing: null, firstName: 'Jane' },
    candidates: [], closes: { linked: { key: 'task:t1', words: 'Call 2 of Q4 Harbor' }, choices: [{ key: 'task:t1', words: 'Call 2 of Q4 Harbor', repeats: false }] },
    open: null, campaign: { name: 'Q4 Harbor', next: 'Email 2 on 5 Nov' }, colleague: null, claim: null, outcomes,
    products: [{ key: 'PHH', label: 'PHH' }, { key: 'ACUBOOTH', label: 'AcuBooth' }, { key: 'GLYNAC', label: 'Glynac' }],
    prefill: null, defaultDate: '2026-11-06', today: '2026-11-04', discard: null, workingDays: [1, 2, 3, 4, 5], about: { firm: 'Harbor Light Advisors', title: 'Principal' }, ...over,
  };
}

/** Drafts live in localStorage; the tests give the form one by keeping it there first. */
const store = new Map<string, string>();
beforeEach(() => { (globalThis as { window?: unknown }).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } }; });
afterEach(() => { delete (globalThis as { window?: unknown }).window; store.clear(); });

const answered = (p: Partial<CallAnswers>) => ({ ...NO_ANSWERS, reasons: [], ...p });
/** The form as it opens on a call, with these answers already given. */
const draw = (ctx: CallFormContext, answers?: Partial<CallAnswers>, more: Record<string, unknown> = {}) => {
  store.delete(`cadence.callForm.${ctx.callId}`);
  if (answers) store.set(`cadence.callForm.${ctx.callId}`, JSON.stringify({ answers: answered(answers), notes: '', rating: null, step: '', date: '', time: '', what: '', interest: '', decisionMaker: '', products: [], ...more }));
  return renderToStaticMarkup(createElement(PostCallForm, { callId: ctx.callId, onClose: () => {}, initial: ctx }));
};
/** The answer button for a question and a value, as drawn. */
const choice = (html: string, q: string, v: string) => html.match(new RegExp(`<button[^>]*data-answer="${q}:${v}"[^>]*>`))?.[0] ?? '';
const INFO = /aria-label="What is /g;

describe('W4 screens', () => {
  it('owner, 9 Dec 2026: the form opens on one question, who answered, with the call\'s facts labelled above it', () => {
    const html = draw(context());
    expect(html).toContain('Who answered?');
    for (const w of ['The advisor', 'Gatekeeper', 'Phone menu', 'Voicemail', 'Nobody']) expect(html).toContain(`>${w}</button>`);
    expect(html).toContain('Busy, wrong number or not in service');
    expect(html).toContain('Say who answered.');
    // No question that depends on an answer is asked yet.
    expect(html).not.toContain('What did the gatekeeper do?');
    expect(html).not.toContain('How did it end?');
    expect(html).not.toContain('What happens next');
    // Facts are labelled values, never one grey row joined by dots (owner, 8 Dec 2026).
    for (const label of ['With', 'When', 'Talk time', 'This call closes']) expect(html).toContain(`>${label}`);
    expect(html).toContain('Principal, Harbor Light Advisors');
    expect(html).not.toMatch(/Required before your next call ·/);
  });

  it('owner, 9 Dec 2026: every question has its i, and the i opens on a resting mouse', () => {
    const html = draw(context(), { who: 'advisor', ending: 'info' });
    expect(html.match(INFO)?.length ?? 0).toBeGreaterThanOrEqual(10);
    for (const q of ['Who answered', 'How did it end', 'How did the call go', 'Interest', 'What was said', 'Decision maker', 'Products discussed', 'Custodian', 'This call closes', 'What happens next']) expect(html).toContain(`aria-label="What is ${q}`);
    const src = fs.readFileSync('src/components/info-tip.tsx', 'utf8');
    expect(src).toContain("onPointerEnter={(e) => { if (!hover || e.pointerType !== 'mouse') return;");
  });

  it('Bryan, 9 Dec 2026: a gatekeeper or voicemail call is two or three taps, then the next step from the call-back rule', () => {
    const gk = draw(context({ campaign: null }), { who: 'gatekeeper', gatekeeper: 'message' });
    expect(choice(gk, 'gatekeeper', 'message')).toContain('aria-checked="true"');
    expect(gk).toContain("Gatekeeper&#x27;s name");
    expect(gk).not.toContain('How did the call go?');
    expect(gk).toContain('The gatekeeper took a message: call again in 3 working days.');
    expect(gk).toContain('Call again on Mon 9 Nov.');
    expect(gk).not.toMatch(/<button[^>]*disabled=""[^>]*>Save/);
    const vm = draw(context({ campaign: null }), { who: 'voicemail', reach: 'voicemail' });
    expect(vm).toContain('Did you leave a voicemail?');
    expect(vm).toContain('You left a voicemail: call again in 2 working days.');
    expect(vm).toContain('Call again on Fri 6 Nov.');
  });

  it('B182: the conversation\'s questions show only when they reached the advisor, products read in words, and Save names what is missing', () => {
    const html = draw(context(), { who: 'advisor', ending: 'info' });
    for (const q of ['How did it end?', 'How did the call go?', 'What was said', 'Interest', 'Decision maker', 'Products discussed', 'Custodian']) expect(html).toContain(q);
    expect(html).toContain('AcuBooth');
    expect(html).not.toContain('TOLLBOOTH');
    expect(html).toContain('Rate the call.');
    expect(draw(context({ prefill: 'no_answer' }))).not.toContain('Decision maker');
  });

  it('Bryan, 9 Dec 2026: Not interested asks why, with the reasons he named, and keeps their words', () => {
    const html = draw(context(), { who: 'advisor', ending: 'not_interested' });
    expect(html).toContain('Why did they say no?');
    for (const r of ['No options', 'Already have someone', 'Not on Schwab', 'Not now', 'Other']) expect(html).toContain(`>${r}</button>`);
    expect(html).toContain('Their objection, in their words');
    expect(html).toContain('Tap why they said no.');
    // Not now alone is a call back in 3 months, not a closed contact.
    const later = draw(context({ campaign: null }), { who: 'advisor', ending: 'not_interested', reasons: ['not_now'] }, { rating: 3, notes: 'Busy until spring' });
    expect(later).toContain('Their only reason for no was Not now: call again in 3 months.');
    expect(later).toContain('Call again on Thu 4 Feb.');
    expect(later).not.toContain('Saving this ends');
    const closed = draw(context(), { who: 'advisor', ending: 'not_interested', reasons: ['has_someone'] }, { rating: 2, notes: 'Has an advisor already' });
    expect(closed).toContain('Saving this ends:');
    expect(closed).toContain('Jane is closed: no next step.');
  });

  it('N045: each answer shows a focus ring, and a call Twilio says rang out opens on Nobody', () => {
    const html = draw(context({ prefill: 'no_answer' }));
    expect(html).toContain('focus-visible:ring-2');
    expect(choice(html, 'who', 'nobody')).toContain('aria-checked="true"');
    expect(choice(html, 'who', 'advisor')).toContain('aria-checked="false"');
    // Nobody is a first-row answer: the line's own question stays closed (the form read from the server uses the same rule).
    expect(html).not.toContain('What was wrong with the line?');
    expect(fs.readFileSync('src/components/calls/post-call-form.tsx', 'utf8')).toContain('setLineOpen(isLineProblem(v.answers.who));');
  });

  it('owner, 20 Nov 2026: a reached call offers No further action (with why); a booked meeting does not', () => {
    const reached = draw(context(), { who: 'advisor', ending: 'info' });
    expect(reached).toContain('<option value="none">No further action</option>');
    expect(reached).toContain('Set a dated next step, or pick No further action and say why.');
    const meeting = draw(context(), { who: 'advisor', ending: 'meeting' }, { rating: 4, notes: 'Booked a demo' });
    expect(meeting).not.toContain('<option value="none">');
    expect(meeting).toContain('Pick the day of the meeting.');
    expect(draw(context({ prefill: 'no_answer' }))).toContain('<option value="none">No further action</option>');
  });

  it('N013: the form says what the call closes, with "Not for this step"; with nothing due it is an extra call', () => {
    expect(draw(context())).toContain('Call 2 of Q4 Harbor');
    expect(draw(context())).toContain('Not for this step');
    expect(draw(context({ closes: { linked: null, choices: [] } }))).toContain('Nothing: an extra call.');
    expect(draw(context({ closes: { linked: null, choices: [{ key: 'task:a', words: 'Call 1 of A', repeats: false }, { key: 'next:b', words: 'Call on 3 Nov', repeats: false }] } }))).toContain('Which step does this call close?');
  });

  it('B028: the next step follows the outcome: the campaign continues, a meeting for Meeting booked, nothing after Stop', () => {
    const ctx = context();
    const o = (key: string) => outcomes.find((x) => x.key === key);
    expect(defaultStep(o('no_answer'), ctx)).toBe('campaign');
    expect(defaultStep(o('meeting_booked'), ctx)).toBe('meeting');
    expect(defaultStep(o('connected'), ctx)).toBe('call_again');
    expect(defaultStep(o('do_not_contact'), ctx)).toBe('none');
    expect(draw(context({ prefill: 'no_answer' }))).toContain('The campaign continues: next is Email 2 on 5 Nov');
    // A voicemail in a campaign leaves the campaign to its own next step: no call-back rule takes it out.
    expect(draw(context(), { who: 'voicemail', reach: 'voicemail' })).toContain('<option value="campaign" selected="">The campaign continues: next is Email 2 on 5 Nov</option>');
  });

  it('B093: an incoming call asks who you spoke to, keeps the current next step by default and closes nothing', () => {
    const ctx = context({ incoming: true, campaign: null, open: { words: 'Email on 9 Nov', repeats: false, mine: true, foName: 'Alisa' }, closes: { linked: null, choices: [] } });
    expect(defaultStep(undefined, ctx)).toBe('keep');
    const html = draw(ctx, { who: 'advisor', ending: 'call_back' });
    expect(html).toContain('Who did you speak to?');
    expect(html).toContain('Someone else at the firm');
    expect(html).toContain('They called you');
    expect(html).toContain('Nothing: an incoming call closes no step.');
    expect(html).toContain('What made them call?');
    expect(html).toContain('<option value="keep" selected="">Keep: Email on 9 Nov</option>');
  });

  it('N013: once the open next step is the one this call closes, the form no longer offers to keep it', () => {
    const open = { words: 'Call again on 10 Dec', repeats: false, mine: true, foName: 'Alisa', key: 'next:n1' };
    const choices = [{ key: 'next:n1', words: 'Call on 10 Dec', repeats: false }];
    const kept = draw(context({ campaign: null, open, closes: { linked: null, choices } }), { who: 'gatekeeper', gatekeeper: 'message' });
    expect(kept).toContain('Which step does this call close?');
    const closing = draw(context({ campaign: null, open, closes: { linked: { key: 'next:n1', words: 'Call on 10 Dec' }, choices } }), { who: 'gatekeeper', gatekeeper: 'message' });
    expect(closing).not.toContain('<option value="keep"');
    expect(closing).toContain('<option value="call_again" selected="">Call again</option>');
  });

  it('N042: the Stop outcomes name every effect before they are saved', () => {
    const ctx = context({ open: { words: 'Call on 9 Nov', repeats: false, mine: true, foName: 'Alisa' } });
    expect(stopEffects(outcomes.find((o) => o.key === 'do_not_contact')!, ctx)).toEqual([
      'Jane is opted out for good: do not email, call or message them again. Cadence blocks calls and campaigns.',
      'Q4 Harbor ends as Opted out.',
      'The next step (Call on 9 Nov) is cancelled.',
      'Bellwether shows them as Do not contact.',
      'An admin can lift it if it was a mistake.',
    ]);
    expect(draw(ctx, { who: 'advisor', ending: 'do_not_contact' })).toContain('Saving this ends:');
  });

  it('B025: from 30 seconds of talk Nobody and Busy are off, with the reason', () => {
    const html = draw(context({ talked: true }), { who: 'busy' });
    expect(choice(html, 'who', 'nobody')).toContain('disabled=""');
    expect(choice(html, 'who', 'voicemail')).not.toContain('disabled=""');
    expect(choice(html, 'line', 'busy')).toContain('disabled=""');
    expect(html).toContain('Nobody and Busy are off: this call lasted 3m 12s, so someone or something picked up.');
    // A Twilio status of busy is not taken as the answer once someone picked up.
    expect(startingValues(context({ talked: true, prefill: 'busy' }), null).answers.who).toBe('');
  });

  it('B004, B027, B092, B026: the form says when the contact is gone, whose step stays, the claim, and asks who an unmatched call was with', () => {
    expect(draw(context({ who: { kind: 'cold', id: 'c1', href: '/cold-outreach/c1', active: false, standing: 'You called a contact who asked not to be contacted. The call and form are kept; no next step will be set.', firstName: 'Jane' } }))).toContain('no next step will be set');
    expect(draw(context({ colleague: 'Jane is Alisa&apos;s contact.' }))).toContain('Jane is Alisa');
    expect(draw(context({ claim: 'Saving claims Jane for you.', campaign: null }), { who: 'advisor', ending: 'info' })).toContain('Saving claims Jane for you.');
    const who = draw(context({ who: null, name: null, candidates: [{ key: 'sandbox:x', name: 'Sam Rivera', cold: true }] }));
    expect(who).toContain('Who did you speak to?');
    expect(who).toContain('Sam Rivera (cold contact)');
    expect(who).toContain('Add someone new');
  });

  it('B024: a mistaken call can be discarded from its form', () => {
    expect(draw(context())).toContain('Not a real call? Discard');
    expect(draw(context({ discard: 'Its form is in, so it stays.' }))).not.toContain('Discard');
  });

  describe('B087: the draft', () => {
    it('B087: what was typed survives closing the form, and the form opens on it again', () => {
      writeDraft('call-9', { answers: answered({ who: 'advisor', ending: 'info' }), notes: 'Wants a deck', rating: 4, step: '', date: '', dayKey: 'rule', time: '', what: '', interest: 'warm', decisionMaker: '', products: ['PHH'] });
      const v = startingValues(context({ callId: 'call-9' }), readDraft('call-9'));
      expect(v).toEqual(expect.objectContaining({ notes: 'Wants a deck', rating: 4, interest: 'warm', products: ['PHH'] }));
      expect(v.answers).toEqual(expect.objectContaining({ who: 'advisor', ending: 'info' }));
      dropDraft('call-9');
      expect(readDraft('call-9')).toBeNull();
    });
    it('B087: a draft kept by the form before the questions keeps its words and asks the questions afresh', () => {
      store.set('cadence.callForm.call-8', JSON.stringify({ outcome: 'connected', notes: 'Wants a deck', rating: 4, step: '', date: '2026-11-06', time: '', what: '', interest: 'warm', decisionMaker: '', products: ['PHH'] }));
      const v = startingValues(context({ callId: 'call-8' }), readDraft('call-8'));
      expect(v.answers.who).toBe('');
      expect(v).toEqual(expect.objectContaining({ notes: 'Wants a deck', rating: 4, interest: 'warm' }));
    });
  });

  it('B088: the waiting notice gives the real total, lists every call with incoming ones marked, and opens the first', () => {
    const calls = [{ id: 'a', name: 'Jane Doe', at: 'today 14:05 CT', incoming: false }, { id: 'b', name: 'Sam Rivera', at: 'yesterday 20:20 CT', incoming: true }];
    const html = renderToStaticMarkup(createElement(PendingCalls, { calls, total: 24, calling: null }));
    expect(html).toContain('24 calls need their form before you can call again.');
    expect(html).toContain('Fill the first');
    expect(html).toContain('Call from Sam Rivera (incoming) · yesterday 20:20 CT');
    expect(html).toContain('and 22 more');
    expect(renderToStaticMarkup(createElement(PendingCalls, { calls: [], total: 0, calling: 'Jane Doe' }))).toContain('Calling Jane Doe… when you hang up, the form opens here (within 2 minutes).');
  });

  it('B088: a long backlog names the oldest five and counts the rest, so the notice stays one short block', () => {
    const calls = Array.from({ length: 22 }, (_, i) => ({ id: `c${i}`, name: `Rep Call ${i}`, at: 'today 10:00 CT', incoming: false }));
    const html = renderToStaticMarkup(createElement(PendingCalls, { calls, total: 22, calling: null }));
    expect(html).toContain('22 calls need their form before you can call again.');
    expect(html.match(/Call with Rep Call/g)).toHaveLength(5);
    expect(html).toContain('Call with Rep Call 4 ·');
    expect(html).not.toContain('Call with Rep Call 5 ·');
    expect(html).toContain('and 17 more');
  });

  it('B093: an incoming call they answered keeps the planned next step by default, whatever was said', () => {
    const ctx = context({ incoming: true, campaign: null, open: { words: 'Email on 9 Nov', repeats: false, mine: true, foName: 'Alisa' }, closes: { linked: null, choices: [] } });
    const o = (key: string) => outcomes.find((x) => x.key === key);
    expect(defaultStep(o('connected'), ctx)).toBe('keep');
    expect(defaultStep(o('meeting_booked'), ctx)).toBe('meeting');
    expect(defaultStep(o('do_not_contact'), ctx)).toBe('none');
    // An outbound call that reached them still proposes calling again.
    expect(defaultStep(o('connected'), { ...ctx, incoming: false })).toBe('call_again');
  });

  it('N054: a call on a repeating next step keeps the series by default, and replacing it says so first', () => {
    const ctx = context({ campaign: null, open: { words: 'Call every week, next Mon 9 Nov', repeats: true, mine: true, foName: 'Alisa' } });
    const o = (key: string) => outcomes.find((x) => x.key === key);
    expect(defaultStep(o('connected'), ctx)).toBe('keep');
    expect(defaultStep(o('no_answer'), ctx)).toBe('keep');
    expect(defaultStep(o('meeting_booked'), ctx)).toBe('meeting');
    expect(draw(context({ campaign: null, open: { words: 'Call every week, next Mon 9 Nov', repeats: true, mine: true, foName: 'Alisa' } }), { who: 'advisor', ending: 'info' })).toContain('Keep: Call every week, next Mon 9 Nov (repeats)');
  });

  it('B089: a blocked Call says why in visible text; a waiting form reads "Form first" with a way to fill it in', () => {
    const html = renderToStaticMarkup(createElement(CallButton, { phone: '+13125550100', template: null, blocked: 'Fill in the form for your call with Jane Doe (yesterday 20:20 CT) first.' }));
    expect(html).toContain('Form first');
    expect(html).toMatch(/<span class="[^"]*text-ink-600[^"]*">Fill in the form for your call with Jane Doe/);
    expect(html).toContain('Fill it in');
    const hours = renderToStaticMarkup(createElement(CallButton, { phone: '+13125550100', template: null, blocked: 'It is 21:30 CT for this contact, outside 8:00 to 21:00.' }));
    expect(hours).toContain('outside 8:00 to 21:00');
    expect(hours).not.toContain('Fill it in');
    // Owner, 4 Dec 2026: the note was too long. Its first sentence shows; the rest is behind an i.
    const long = renderToStaticMarkup(createElement(CallButton, { phone: '+13125550100', template: null, blocked: 'Too late to call: it is 9:54 PM EST there. Calls are allowed only from 8am to 9pm in their time zone. Cadence does not know where this person or their firm is, so it used US Eastern time.' }));
    expect(long).toMatch(/>Too late to call: it is 9:54 PM EST there\.<button[^>]*aria-label="What is Calling hours\?"/);
    expect(long).not.toMatch(/>[^<]*Calls are allowed only/);
    // On the Tasks panel the note leaves the button's column for its own line under the row.
    const row = renderToStaticMarkup(createElement(CallButton, { phone: '+13125550100', template: null, blocked: 'Too late to call: it is 9:54 PM EST there. Calls are allowed only from 8am to 9pm.', noteOwnLine: true }));
    expect(row).not.toContain('inline-flex flex-col');
    expect(row).toContain('order-last basis-full');
  });

  it('N043: "What" starts as "Follow up: <first line of the notes>" on a dated step, for the rep to edit', () => {
    const src = fs.readFileSync('src/components/calls/post-call-form.tsx', 'utf8');
    expect(src).toContain("const whatShown = whatTouched ? what : DATED.has(step) && firstLine ? `Follow up: ${firstLine}`.slice(0, 200) : '';");
  });

  it('B024: the form of a call just logged stays open when the page re-reads and Log a call turns off', () => {
    // Saving the call makes it the form waiting, so the page re-reads with Log a call blocked; the blocked
    // branch must still hold the form the rep was told would open.
    const src = fs.readFileSync('src/components/calls/log-call.tsx', 'utf8');
    // Both blocked shapes (under the button, or on the row's own line) still hold the form.
    expect(src).toMatch(/if \(note === 'below'\) return <>.*\{formDialog\}<\/>;\s*return <>.*\{formDialog\}<\/>;/);
  });

  it('B024: Log a call opens a dialog that asks first; while a form waits it says why it is off', () => {
    const html = renderToStaticMarkup(createElement(LogCallButton, { sandboxContactId: 'c1', name: 'Jane Doe', steps: [], now: '2026-11-05T10:00' }));
    expect(html).toContain('Log a call');
    const blocked = renderToStaticMarkup(createElement(LogCallButton, { sandboxContactId: 'c1', name: 'Jane Doe', steps: [], now: '2026-11-05T10:00', blocked: 'Fill in the form for your call with Sam first.' }));
    expect(blocked).toContain('disabled=""');
    expect(blocked).toContain('Fill in the form for your call with Sam first.');
  });

  it('B167: a number shows who it is assigned to, apart from a suggestion that is not an assignment', () => {
    const users = [{ id: 'a', name: 'Andrew Kim', number: '+13125552281' }, { id: 'k', name: 'Karson Lee', number: null }];
    const assigned = renderToStaticMarkup(createElement(CallerNumberRow, { number: '+13125550100', friendlyName: 'tw_andrew line', holder: { id: 'a', name: 'Andrew Kim' }, suggestion: null, users }));
    expect(assigned).toContain('Assigned to Andrew Kim');
    const suggested = renderToStaticMarkup(createElement(CallerNumberRow, { number: '+13125550101', friendlyName: 'Karson', holder: null, suggestion: { id: 'k', name: 'Karson Lee' }, users }));
    expect(suggested).toContain('Suggested: Karson Lee, not assigned');
    // The select starts on nobody: a suggestion is never preselected as if it were assigned.
    expect(suggested).toMatch(/<option value="" selected="">Nobody<\/option>/);
  });

  it('no screen of the form says sandbox or Twenty', () => {
    const html = [draw(context()), draw(context({ who: null, name: null })), renderToStaticMarkup(createElement(PendingCalls, { calls: [{ id: 'a', name: 'J', at: 'today', incoming: false }], total: 1, calling: null }))].join('');
    expect(html).not.toMatch(/sandbox(?!\/)|twenty/i);
  });
});
