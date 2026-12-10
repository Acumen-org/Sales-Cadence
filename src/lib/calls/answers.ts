import { addDays, type LocalDate } from '../dates';
import { nextWorkingDay } from '../engine/clock';

/**
 * The post-call form's questions (owner, 9 Dec 2026, from Bryan's requests and the prototype he tried):
 * who answered, what the gatekeeper did, whether you got through, how it ended and why they said no.
 * Taps only for what is required; typing only for what was said. Every path through the questions ends
 * on one of the call outcomes Reports already count (src/lib/call-outcomes.ts), so nothing downstream
 * changes. This file has no server imports: the form and the server read the same tree.
 */

export const WHO = ['advisor', 'gatekeeper', 'menu', 'voicemail', 'nobody', 'busy', 'wrong_number', 'not_in_service'] as const;
export type Who = (typeof WHO)[number];
export const GATEKEEPER = ['through', 'message', 'to_voicemail', 'call_back', 'refused'] as const;
export type GatekeeperDid = (typeof GATEKEEPER)[number];
export const REACH = ['picked_up', 'voicemail', 'no_voicemail', 'mailbox_full', 'not_listed'] as const;
export type Reach = (typeof REACH)[number];
export const ENDING = ['meeting', 'info', 'call_back', 'not_interested', 'do_not_contact'] as const;
export type Ending = (typeof ENDING)[number];
export const REASONS = ['no_options', 'has_someone', 'not_on_schwab', 'not_now', 'other'] as const;
export type Reason = (typeof REASONS)[number];
export const CALLED_BECAUSE = ['voicemail', 'gatekeeper_message', 'email', 'missed_call', 'not_said'] as const;
export type CalledBecause = (typeof CALLED_BECAUSE)[number];
export const CUSTODIANS = ['schwab', 'fidelity', 'other'] as const;
export type Custodian = (typeof CUSTODIANS)[number];

export type CallAnswers = {
  who: Who | '';
  gatekeeper: GatekeeperDid | '';
  reach: Reach | '';
  ending: Ending | '';
  reasons: Reason[];
  theirWords: string;
  calledBecause: CalledBecause | '';
  custodian: Custodian | '';
  gatekeeperName: string;
};
export const NO_ANSWERS: CallAnswers = { who: '', gatekeeper: '', reach: '', ending: '', reasons: [], theirWords: '', calledBecause: '', custodian: '', gatekeeperName: '' };

/** The words on the buttons. */
export const WHO_WORDS: Record<Who, string> = { advisor: 'The advisor', gatekeeper: 'Gatekeeper', menu: 'Phone menu', voicemail: 'Voicemail', nobody: 'Nobody', busy: 'Busy', wrong_number: 'Wrong number', not_in_service: 'Not in service' };
/** An incoming call: they rang you, so the choices are who you spoke to. */
export const INCOMING_WHO_WORDS: Partial<Record<Who, string>> = { advisor: 'The advisor', gatekeeper: 'Someone else at the firm', nobody: 'I missed it' };
export const GATEKEEPER_WORDS: Record<GatekeeperDid, string> = { through: 'Put me through', message: 'Took a message', to_voicemail: 'Sent me to voicemail', call_back: 'Said call back', refused: "Wouldn't help" };
export const REACH_WORDS: Record<Reach, string> = { picked_up: 'They picked up', voicemail: 'Left a voicemail', no_voicemail: 'No voicemail', mailbox_full: 'Mailbox full', not_listed: 'Not in the menu' };
export const ENDING_WORDS: Record<Ending, string> = { meeting: 'Meeting booked', info: 'Wants information', call_back: 'Call back', not_interested: 'Not interested', do_not_contact: 'Do not contact' };
export const REASON_WORDS: Record<Reason, string> = { no_options: 'No options', has_someone: 'Already have someone', not_on_schwab: 'Not on Schwab', not_now: 'Not now', other: 'Other' };
export const CALLED_WORDS: Record<CalledBecause, string> = { voicemail: 'My voicemail', gatekeeper_message: "The gatekeeper's message", email: 'My email', missed_call: 'A missed call', not_said: "Didn't say" };
export const CUSTODIAN_WORDS: Record<Custodian, string> = { schwab: 'Schwab', fidelity: 'Fidelity', other: 'Other' };

/** What each question means, for its (i). One or two plain sentences. */
export const HELP = {
  who: 'Who picked up the phone. Gatekeeper: anyone else, like an assistant or a receptionist. Phone menu: a recording that asks you to press a number or an extension. Voicemail: it went straight to their voicemail. Nobody: it rang out.',
  incomingWho: 'They called you. Pick who you spoke to, or I missed it if nobody answered their call.',
  line: 'Busy: an engaged tone. Wrong number: someone answered but it is not the advisor\'s number. Not in service: a recording says the number does not work.',
  gatekeeper: 'What the person who answered did with your call. Put me through: they connected you to the advisor\'s line.',
  reach: 'Whether you spoke to the advisor in the end, or left a voicemail.',
  ending: 'Meeting booked: you agreed a day and time. Wants information: they asked you to send something. Call back: they asked you to call again later. Not interested: they said no. Do not contact: they asked never to be contacted again, which stops all outreach to them.',
  reasons: 'Tap every reason they gave. If the only reason is Not now, Cadence books a call back in 3 months. Any other reason closes the contact.',
  theirWords: 'Their objection as they said it, word for word if you can. It shows which objections come up most.',
  rating: 'How well the call itself went, whatever the outcome. 1: it went badly. 3: an ordinary call. 5: a great conversation.',
  interest: 'How keen they are on what we offer. Hot: wants to move forward now. Warm: open to it, not ready yet. Cold: not interested for now.',
  said: 'The main points in a sentence or two: what they asked, what they said no to, what you agreed.',
  decisionMaker: 'Can this person say yes on their own? Pick Unknown if you could not tell.',
  products: 'Tick every product you talked about on this call.',
  custodian: 'Where the advisor keeps their clients\' accounts.',
  gatekeeperName: 'So you can ask for them by name next time.',
  calledBecause: 'What made them call you back, if they said. It shows which of your touches earn call backs.',
  closes: 'The task this call completes. Change it if the call was for something else.',
  nextStep: 'What happens next with this person, and on which day. The day starts on the call-back rule for this kind of call; change it if you agreed another.',
} as const;

/** The outcome key a set of answers ends on, or null while a required answer is missing. Keys are those of call-outcomes.ts. */
export function outcomeOf(a: CallAnswers, incoming: boolean): string | null {
  if (incoming) {
    if (a.who === 'advisor') return endingOutcome(a);
    if (a.who === 'gatekeeper') return 'gatekeeper';
    if (a.who === 'nobody') return 'no_answer';
    return null;
  }
  switch (a.who) {
    case 'advisor': return endingOutcome(a);
    case 'busy': return 'busy';
    case 'wrong_number': case 'not_in_service': return 'wrong_number';
    case 'nobody': return 'no_answer';
    case 'voicemail':
      return a.reach === 'voicemail' ? 'voicemail' : a.reach === 'no_voicemail' || a.reach === 'mailbox_full' ? 'voicemail_none' : null;
    case 'menu':
      if (a.reach === 'picked_up') return endingOutcome(a);
      return a.reach === 'voicemail' ? 'voicemail' : a.reach === 'no_voicemail' || a.reach === 'mailbox_full' ? 'voicemail_none' : a.reach === 'not_listed' ? 'not_listed' : null;
    case 'gatekeeper':
      if (!a.gatekeeper) return null;
      if (a.gatekeeper === 'through' || a.gatekeeper === 'to_voicemail') {
        if (!a.reach) return null;
        if (a.reach === 'picked_up') return endingOutcome(a);
        return a.reach === 'voicemail' ? 'voicemail' : 'gatekeeper';
      }
      return 'gatekeeper';
    default: return null;
  }
}

/** Reached: the advisor's ending decides. A lone "Not now" is a call back in 3 months, not a closed contact (owner, 9 Dec 2026). */
function endingOutcome(a: CallAnswers): string | null {
  switch (a.ending) {
    case 'meeting': return 'meeting_booked';
    case 'info': case 'call_back': return 'connected';
    case 'not_interested': return !a.reasons.length ? null : onlyNotNow(a) ? 'connected' : 'not_interested';
    case 'do_not_contact': return 'do_not_contact';
    default: return null;
  }
}

export const onlyNotNow = (a: Pick<CallAnswers, 'ending' | 'reasons'>) => a.ending === 'not_interested' && a.reasons.length === 1 && a.reasons[0] === 'not_now';

/** Did they speak to the advisor? */
export function reachedAdvisor(a: CallAnswers, incoming: boolean): boolean {
  if (a.who === 'advisor') return true;
  if (incoming) return false;
  return (a.who === 'menu' || (a.who === 'gatekeeper' && (a.gatekeeper === 'through' || a.gatekeeper === 'to_voicemail'))) && a.reach === 'picked_up';
}

/** Which "did you get through" choices a path asks, or null when it asks none. */
export function reachChoices(a: CallAnswers, incoming: boolean): Reach[] | null {
  if (incoming) return null;
  if (a.who === 'voicemail') return ['voicemail', 'no_voicemail', 'mailbox_full'];
  if (a.who === 'menu') return ['picked_up', 'voicemail', 'no_voicemail', 'not_listed'];
  if (a.who === 'gatekeeper' && a.gatekeeper === 'through') return ['picked_up', 'voicemail', 'no_voicemail'];
  if (a.who === 'gatekeeper' && a.gatekeeper === 'to_voicemail') return ['voicemail', 'no_voicemail', 'mailbox_full'];
  return null;
}

/** Answers a silent line cannot have (B025): with talk time, somebody or something picked up. */
export const SILENT_WHO = new Set<Who>(['nobody', 'busy']);

/** The first required answer still missing, as the Save button names it, or null. */
export function missingAnswer(a: CallAnswers, incoming: boolean): string | null {
  if (!a.who) return incoming ? 'Say who you spoke to.' : 'Say who answered.';
  if (!incoming && a.who === 'gatekeeper' && !a.gatekeeper) return 'Say what the gatekeeper did.';
  const reach = reachChoices(a, incoming);
  if (reach && (!a.reach || !reach.includes(a.reach))) return a.who === 'menu' ? 'Say where the phone menu got you.' : a.who === 'voicemail' || a.gatekeeper === 'to_voicemail' ? 'Say if you left a voicemail.' : 'Say if you got through.';
  if (reachedAdvisor(a, incoming)) {
    if (!a.ending) return 'Say how it ended.';
    if (a.ending === 'not_interested' && !a.reasons.length) return 'Tap why they said no.';
  }
  return null;
}

/**
 * The answers as they are kept: only the ones the path asked. An answer to a question the rep then
 * made irrelevant (a gatekeeper's action, then "The advisor") is dropped, never saved.
 */
export function cleanAnswers(a: CallAnswers, incoming: boolean): CallAnswers {
  const reached = reachedAdvisor(a, incoming);
  const reach = reachChoices(a, incoming);
  return {
    who: a.who,
    gatekeeper: !incoming && a.who === 'gatekeeper' ? a.gatekeeper : '',
    reach: reach && a.reach && reach.includes(a.reach) ? a.reach : '',
    ending: reached ? a.ending : '',
    reasons: reached && a.ending === 'not_interested' ? REASONS.filter((r) => a.reasons.includes(r)) : [],
    theirWords: reached && a.ending && a.ending !== 'do_not_contact' ? a.theirWords.trim().slice(0, 2000) : '',
    calledBecause: incoming && a.who === 'advisor' ? a.calledBecause : '',
    custodian: reached ? a.custodian : '',
    gatekeeperName: (a.who === 'gatekeeper') ? a.gatekeeperName.trim().slice(0, 120) : '',
  };
}

/** Reads answers sent by the form; anything not on the lists is dropped. */
export function parseAnswers(raw: Record<string, unknown>): CallAnswers {
  const one = <T extends string>(list: readonly T[], v: unknown): T | '' => (typeof v === 'string' && (list as readonly string[]).includes(v) ? v as T : '');
  const many = (v: unknown): Reason[] => (Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(',') : []).filter((x): x is Reason => (REASONS as readonly string[]).includes(String(x)));
  return {
    who: one(WHO, raw.who), gatekeeper: one(GATEKEEPER, raw.gatekeeper), reach: one(REACH, raw.reach), ending: one(ENDING, raw.ending),
    reasons: [...new Set(many(raw.reasons))], theirWords: typeof raw.theirWords === 'string' ? raw.theirWords : '', calledBecause: one(CALLED_BECAUSE, raw.calledBecause),
    custodian: one(CUSTODIANS, raw.custodian), gatekeeperName: typeof raw.gatekeeperName === 'string' ? raw.gatekeeperName : '',
  };
}

/* ---------- call-back rules ---------- */

export const CALL_BACK_RULES = ['voicemail', 'nothing_left', 'busy', 'gatekeeper_message', 'gatekeeper_call_back', 'gatekeeper_refused', 'not_listed', 'wrong_number', 'wants_info', 'call_back', 'not_now'] as const;
export type CallBackRuleKey = (typeof CALL_BACK_RULES)[number];
export type WaitUnit = 'workdays' | 'weeks' | 'months';
export type CallBackRule = { wait: number; unit: WaitUnit };
export type CallBackRules = Record<CallBackRuleKey, CallBackRule>;

/** Owner, 9 Dec 2026: 2 working days after a voicemail; 3 months after "Not now". The others are the prototype's, changeable in Settings > Rules. */
export const DEFAULT_CALL_BACK_RULES: CallBackRules = {
  voicemail: { wait: 2, unit: 'workdays' },
  nothing_left: { wait: 1, unit: 'workdays' },
  busy: { wait: 1, unit: 'workdays' },
  gatekeeper_message: { wait: 3, unit: 'workdays' },
  gatekeeper_call_back: { wait: 1, unit: 'workdays' },
  gatekeeper_refused: { wait: 1, unit: 'weeks' },
  not_listed: { wait: 1, unit: 'workdays' },
  wrong_number: { wait: 1, unit: 'workdays' },
  wants_info: { wait: 1, unit: 'workdays' },
  call_back: { wait: 2, unit: 'workdays' },
  not_now: { wait: 3, unit: 'months' },
};

/** Each rule: the kind of call it is for, as Settings > Rules lists it, and the step it proposes. */
export const CALL_BACK_RULE_INFO: Record<CallBackRuleKey, { after: string; step: 'call_again' | 'email' }> = {
  voicemail: { after: 'You left a voicemail', step: 'call_again' },
  nothing_left: { after: 'Nobody answered, or no voicemail was left', step: 'call_again' },
  busy: { after: 'The line was busy', step: 'call_again' },
  gatekeeper_message: { after: 'The gatekeeper took a message', step: 'call_again' },
  gatekeeper_call_back: { after: 'The gatekeeper said call back', step: 'call_again' },
  gatekeeper_refused: { after: "The gatekeeper wouldn't help", step: 'call_again' },
  not_listed: { after: 'They are not in the phone menu', step: 'email' },
  wrong_number: { after: 'Wrong number, or not in service', step: 'email' },
  wants_info: { after: 'They want information', step: 'email' },
  call_back: { after: 'They asked you to call back', step: 'call_again' },
  not_now: { after: 'Their only reason for no was Not now', step: 'call_again' },
};

/** The rule that fits the answers, or null (a meeting, a closed contact, an answer still missing). */
export function ruleKeyFor(a: CallAnswers, incoming: boolean): CallBackRuleKey | null {
  if (reachedAdvisor(a, incoming)) {
    if (a.ending === 'info') return 'wants_info';
    if (a.ending === 'call_back') return 'call_back';
    if (onlyNotNow(a)) return 'not_now';
    return null;
  }
  if (incoming) return a.who === 'gatekeeper' || a.who === 'nobody' ? 'nothing_left' : null;
  if (a.who === 'busy') return 'busy';
  if (a.who === 'wrong_number' || a.who === 'not_in_service') return 'wrong_number';
  if (a.reach === 'voicemail') return 'voicemail';
  if (a.reach === 'not_listed') return 'not_listed';
  if (a.who === 'gatekeeper') {
    if (a.gatekeeper === 'message') return 'gatekeeper_message';
    if (a.gatekeeper === 'call_back') return 'gatekeeper_call_back';
    if (a.gatekeeper === 'refused') return 'gatekeeper_refused';
    return a.reach ? 'nothing_left' : null;
  }
  if (a.who === 'nobody' || a.reach === 'no_voicemail' || a.reach === 'mailbox_full') return 'nothing_left';
  return null;
}

/** The day a rule lands on, counted from today: working days, or weeks and months rolled to a working day. */
export function ruleDate(rule: CallBackRule, today: LocalDate, workingDays: number[]): LocalDate {
  if (rule.unit === 'workdays') {
    let d = today;
    for (let i = 0; i < Math.max(1, rule.wait); i++) d = nextWorkingDay(addDays(d, 1), workingDays);
    return d;
  }
  if (rule.unit === 'weeks') return nextWorkingDay(addDays(today, 7 * Math.max(1, rule.wait)), workingDays);
  return nextWorkingDay(addMonths(today, Math.max(1, rule.wait)), workingDays);
}

/** A calendar month on, kept inside the month (31 Jan plus a month is 28 or 29 Feb). */
export function addMonths(date: LocalDate, months: number): LocalDate {
  const [y, m, d] = date.split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = total % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}` as LocalDate;
}

/** "2 working days", "1 week", "3 months". */
export function waitWords(rule: CallBackRule): string {
  const n = rule.wait;
  if (rule.unit === 'workdays') return `${n} working day${n === 1 ? '' : 's'}`;
  if (rule.unit === 'weeks') return `${n} week${n === 1 ? '' : 's'}`;
  return `${n} month${n === 1 ? '' : 's'}`;
}

/** A saved form's answers as CallForm keeps them. */
export type SavedAnswers = { whoAnswered: string | null; gatekeeperDid: string | null; reach: string | null; ending: string | null; noReasons: string[]; theirWords: string | null; calledBecause: string | null; custodian: string | null; gatekeeperName: string | null };

/** The answers as labelled lines, for the call's page and the CRM note. Empty for a form filed before the questions. */
export function answerRows(f: SavedAnswers, incoming: boolean): { label: string; value: string }[] {
  if (!f.whoAnswered) return [];
  const word = <T extends string>(words: Partial<Record<T, string>>, v: string | null) => (v ? words[v as T] ?? v : null);
  const rows: [string, string | null][] = [
    [incoming ? 'Spoke to' : 'Who answered', incoming ? word(INCOMING_WHO_WORDS, f.whoAnswered) : word(WHO_WORDS, f.whoAnswered)],
    ['What the gatekeeper did', word(GATEKEEPER_WORDS, f.gatekeeperDid)],
    ["Gatekeeper's name", f.gatekeeperName],
    ['Got through', word(REACH_WORDS, f.reach)],
    ['How it ended', word(ENDING_WORDS, f.ending)],
    ['Why they said no', f.noReasons.length ? f.noReasons.map((r) => REASON_WORDS[r as Reason] ?? r).join(', ') : null],
    ['Their objection', f.theirWords],
    ['What made them call', word(CALLED_WORDS, f.calledBecause)],
    ['Custodian', word(CUSTODIAN_WORDS, f.custodian)],
  ];
  return rows.filter((r): r is [string, string] => Boolean(r[1])).map(([label, value]) => ({ label, value }));
}
