import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@/lib/settings';
import { callOutcomes } from '@/lib/call-outcomes';
import { outcomeGroup, validateCallForm } from '@/lib/calls/form';
import type { CallFormContext } from '@/lib/calls/form-context';
import {
  addMonths, CALLED_BECAUSE, cleanAnswers, ENDING, GATEKEEPER, missingAnswer, NO_ANSWERS, outcomeOf, REACH, reachedAdvisor, REASONS, ruleDate, ruleKeyFor, SILENT_WHO, WHO,
  type CallAnswers, type Reason,
} from '@/lib/calls/answers';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
const { dayChoices, proposedStep, stepChoices } = await import('@/components/calls/post-call-form');

/**
 * The post-call form's questions (owner, 9 Dec 2026). Every path through them, in every kind of call,
 * must end on an outcome the server accepts with the next step the form proposes: whenever the form
 * would let Save be pressed, the save goes through.
 */

const rules = DEFAULT_SETTINGS.rules;
const today = '2026-12-09'; // a Wednesday
const outcomes: CallFormContext['outcomes'] = callOutcomes(rules).map((o) => ({ key: o.key, label: o.label, answered: o.answered, group: outcomeGroup(o), disabled: null }));
const a = (p: Partial<CallAnswers>): CallAnswers => ({ ...NO_ANSWERS, reasons: [], ...p });

function context(over: Partial<CallFormContext> = {}): CallFormContext {
  return {
    callId: 'call-1', incoming: false, name: 'Jane Doe', number: '+13125550100', at: 'today 10:00 CT', talk: '1m 10s',
    who: { kind: 'cold', id: 'c1', href: '/cold-outreach/c1', active: true, standing: null, firstName: 'Jane' },
    candidates: [], closes: { linked: null, choices: [] }, open: null, campaign: null, colleague: null, claim: null, outcomes,
    products: [], prefill: null, defaultDate: '2026-12-11', today, discard: null, workingDays: [1, 2, 3, 4, 5], callBackRules: rules.callBackRules, canEmail: true, talked: false, ...over,
  };
}

/** Every combination of answers the questions can produce, valid or not. */
function everyAnswer(incoming: boolean): CallAnswers[] {
  const out: CallAnswers[] = [];
  const whos = incoming ? (['advisor', 'gatekeeper', 'nobody'] as const) : WHO;
  const reasonSets: Reason[][] = [[], ['not_now'], ['has_someone'], ['not_now', 'other'], [...REASONS]];
  for (const who of whos) for (const gatekeeper of ['', ...GATEKEEPER] as const) for (const reach of ['', ...REACH] as const) for (const ending of ['', ...ENDING] as const) for (const reasons of reasonSets) {
    if (who !== 'gatekeeper' && gatekeeper) continue;
    if (ending !== 'not_interested' && reasons.length) continue;
    out.push(a({ who, gatekeeper, reach, ending, reasons, calledBecause: incoming ? CALLED_BECAUSE[0] : '' }));
  }
  return out;
}

const CONTEXTS: [string, Partial<CallFormContext>][] = [
  ['plain', {}],
  ['in a campaign', { campaign: { name: 'Q4 Harbor', next: 'Email 2 on 14 Dec' } }],
  ['with an open step', { open: { words: 'Email on 15 Dec', repeats: false, mine: true, foName: 'Alisa' } }],
  ['on a repeating step', { open: { words: 'Call every week', repeats: true, mine: true, foName: 'Alisa' } }],
  ['with talk time', { talked: true }],
  ['with no email address', { canEmail: false }],
  ['matched to nobody', { who: null, name: null }],
];

describe('the post-call form\'s questions (owner, 9 Dec 2026)', () => {
  for (const incoming of [false, true]) for (const [label, over] of CONTEXTS) {
    it(`${incoming ? 'incoming' : 'outgoing'}, ${label}: whenever every question is answered, the server saves what the form proposes`, () => {
      const ctx = context({ ...over, incoming });
      let ready = 0;
      for (const answers of everyAnswer(incoming)) {
        const clean = cleanAnswers(answers, incoming);
        if (missingAnswer(clean, incoming)) continue;
        const key = outcomeOf(clean, incoming);
        expect(key, JSON.stringify(clean)).not.toBeNull();
        const view = outcomes.find((o) => o.key === key);
        expect(view, `outcome ${key}`).toBeDefined();
        // B025: with talk time Nobody and Busy are off in the form, and the server refuses them too.
        const silent = SILENT_WHO.has(clean.who as never);
        const reached = reachedAdvisor(clean, incoming);
        const plan = proposedStep(view, clean, ctx);
        expect(stepChoices(view, reached, ctx), `${key} proposes ${plan.step}`).toContain(plan.step);
        const date = plan.step === 'meeting' ? '2026-12-15' : dayChoices(ctx, plan.rule)[0].date;
        const input = {
          outcome: 'connected', answers: clean, rating: reached ? 3 : null, notes: reached ? 'Talked it through' : '', nextStep: plan.step,
          nextStepDate: ['call_again', 'email', 'linkedin', 'meeting'].includes(plan.step) ? date : null, meetingTime: plan.step === 'meeting' ? '10:00' : null,
          noNextStepReason: plan.step === 'none' ? 'One-off' : null,
        };
        const r = validateCallForm(input, { rules, today, talkSec: ctx.talked ? 70 : 0, connectSeconds: 30, inCampaign: Boolean(ctx.campaign), hasOpenStep: Boolean(ctx.open), noSubject: !ctx.who, incoming });
        if (ctx.talked && silent) { expect(r.ok, JSON.stringify(clean)).toBe(false); continue; }
        expect(r, `${JSON.stringify(clean)} -> ${key}, ${plan.step}`).toEqual(expect.objectContaining({ ok: true, value: expect.objectContaining({ outcome: key, nextStep: plan.step }) }));
        ready++;
      }
      expect(ready).toBeGreaterThan(incoming ? 5 : 20);
    });
  }

  it('maps each answer to the outcome Reports count', () => {
    expect(outcomeOf(a({ who: 'voicemail', reach: 'voicemail' }), false)).toBe('voicemail');
    expect(outcomeOf(a({ who: 'voicemail', reach: 'no_voicemail' }), false)).toBe('voicemail_none');
    expect(outcomeOf(a({ who: 'gatekeeper', gatekeeper: 'message' }), false)).toBe('gatekeeper');
    expect(outcomeOf(a({ who: 'gatekeeper', gatekeeper: 'through', reach: 'voicemail' }), false)).toBe('voicemail');
    expect(outcomeOf(a({ who: 'gatekeeper', gatekeeper: 'through', reach: 'no_voicemail' }), false)).toBe('gatekeeper');
    expect(outcomeOf(a({ who: 'gatekeeper', gatekeeper: 'through', reach: 'picked_up', ending: 'meeting' }), false)).toBe('meeting_booked');
    expect(outcomeOf(a({ who: 'menu', reach: 'not_listed' }), false)).toBe('not_listed');
    expect(outcomeOf(a({ who: 'nobody' }), false)).toBe('no_answer');
    expect(outcomeOf(a({ who: 'busy' }), false)).toBe('busy');
    expect(outcomeOf(a({ who: 'not_in_service' }), false)).toBe('wrong_number');
    expect(outcomeOf(a({ who: 'advisor', ending: 'info' }), false)).toBe('connected');
    expect(outcomeOf(a({ who: 'advisor', ending: 'do_not_contact' }), false)).toBe('do_not_contact');
    // A lone "Not now" is a call back in 3 months; any other reason closes the contact.
    expect(outcomeOf(a({ who: 'advisor', ending: 'not_interested', reasons: ['not_now'] }), false)).toBe('connected');
    expect(outcomeOf(a({ who: 'advisor', ending: 'not_interested', reasons: ['not_now', 'has_someone'] }), false)).toBe('not_interested');
    expect(outcomeOf(a({ who: 'advisor', ending: 'not_interested' }), false)).toBeNull();
    expect(outcomeOf(a({ who: 'gatekeeper' }), true)).toBe('gatekeeper');
  });

  it('asks only what the path needs, and drops answers a later choice made beside the point', () => {
    expect(missingAnswer(a({}), false)).toBe('Say who answered.');
    expect(missingAnswer(a({ who: 'gatekeeper' }), false)).toBe('Say what the gatekeeper did.');
    expect(missingAnswer(a({ who: 'gatekeeper', gatekeeper: 'through' }), false)).toBe('Say if you got through.');
    expect(missingAnswer(a({ who: 'voicemail' }), false)).toBe('Say if you left a voicemail.');
    expect(missingAnswer(a({ who: 'menu' }), false)).toBe('Say where the phone menu got you.');
    expect(missingAnswer(a({ who: 'advisor' }), false)).toBe('Say how it ended.');
    expect(missingAnswer(a({ who: 'advisor', ending: 'not_interested' }), false)).toBe('Tap why they said no.');
    expect(missingAnswer(a({ who: 'gatekeeper', gatekeeper: 'message' }), false)).toBeNull();
    expect(cleanAnswers(a({ who: 'advisor', gatekeeper: 'message', reach: 'voicemail', ending: 'info', reasons: ['other'], gatekeeperName: 'Dana' }), false)).toEqual(a({ who: 'advisor', ending: 'info' }));
  });

  it('call-back rules: 2 working days after a voicemail, 3 months after a lone Not now, counted from the day it is filled in', () => {
    const wd = [1, 2, 3, 4, 5];
    expect(ruleKeyFor(a({ who: 'voicemail', reach: 'voicemail' }), false)).toBe('voicemail');
    expect(ruleDate(rules.callBackRules.voicemail, '2026-12-09', wd)).toBe('2026-12-11'); // Wed -> Fri
    expect(ruleDate(rules.callBackRules.voicemail, '2026-12-11', wd)).toBe('2026-12-15'); // Fri -> Tue
    expect(ruleKeyFor(a({ who: 'advisor', ending: 'not_interested', reasons: ['not_now'] }), false)).toBe('not_now');
    expect(ruleDate(rules.callBackRules.not_now, '2026-12-09', wd)).toBe('2027-03-09');
    expect(ruleDate(rules.callBackRules.gatekeeper_refused, '2026-12-09', wd)).toBe('2026-12-16');
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(ruleKeyFor(a({ who: 'advisor', ending: 'meeting' }), false)).toBeNull();
  });

  it('the rules never take a contact out of its campaign, keep a planned step, and propose an email only to an address', () => {
    const vm = a({ who: 'voicemail', reach: 'voicemail' });
    const o = (key: string) => outcomes.find((x) => x.key === key);
    expect(proposedStep(o('voicemail'), vm, context({ campaign: { name: 'Q4', next: null } })).step).toBe('campaign');
    expect(proposedStep(o('voicemail'), vm, context()).step).toBe('call_again');
    expect(proposedStep(o('voicemail'), vm, context()).rule).toBe('voicemail');
    const info = a({ who: 'advisor', ending: 'info' });
    expect(proposedStep(o('connected'), info, context()).step).toBe('email');
    expect(proposedStep(o('connected'), info, context({ canEmail: false })).step).toBe('call_again');
    expect(proposedStep(o('connected'), a({ who: 'advisor', ending: 'call_back' }), context({ incoming: true, open: { words: 'Email on 15 Dec', repeats: false, mine: true, foName: 'Alisa' } })).step).toBe('keep');
    expect(proposedStep(o('not_interested'), a({ who: 'advisor', ending: 'not_interested', reasons: ['has_someone'] }), context()).step).toBe('none');
    expect(proposedStep(o('wrong_number'), a({ who: 'wrong_number' }), context()).step).toBe('email');
    expect(proposedStep(o('wrong_number'), a({ who: 'wrong_number' }), context({ canEmail: false })).step).toBe('none');
    // The quick days start on the rule's day; a day twice is offered once.
    expect(dayChoices(context(), 'voicemail').map((d) => [d.key, d.date])).toEqual([['rule', '2026-12-11'], ['tomorrow', '2026-12-10'], ['week', '2026-12-16'], ['two_weeks', '2026-12-23'], ['month', '2027-01-11']]);
  });
});
