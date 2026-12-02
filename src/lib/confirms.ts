import type { ConfirmOptions } from '@/components/confirm-dialog';
import type { LeaverWork } from '@/lib/outreach/ownership';
import { enrollmentStatusLabel } from '@/lib/enrollment-labels';

/**
 * What the remaining confirms say (cold outreach PLAN 4.0, "Confirms name every effect"): a short
 * question naming what it is about, then each thing that happens. These were browser-style sentences
 * on ActionButton; the cold contact's own confirms live in lib/outreach/confirm-words.ts. Pure: pages
 * and components build them where they render.
 */

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const CRM_TASKS = 'Steps mirrored as tasks in the CRM are closed there too.';

export function stopCampaignConfirm(c: { name?: string | null; restartable?: boolean } = {}): ConfirmOptions {
  return {
    title: `Stop ${c.name ?? 'this campaign'}?`,
    effects: ['Everyone still in it leaves it, marked "Campaign stopped".', `Every open step is cancelled. ${CRM_TASKS}`, c.restartable ? 'It cannot be resumed; you can restart it from the beginning later.' : 'It cannot be resumed.'],
    confirmLabel: 'Stop campaign',
    tone: 'danger',
  };
}

export function exitEnrollmentConfirm(c: { name?: string | null; campaign?: string | null } = {}): ConfirmOptions {
  const who = c.name ?? 'this person';
  return {
    title: `Take ${who} out of ${c.campaign ?? 'this campaign'}?`,
    effects: [`${c.name ?? 'Their'}${c.name ? '\'s' : ''} open steps in it are cancelled. ${CRM_TASKS}`, 'They show as "Removed" in this campaign and get nothing more from it.', 'Their other campaigns and next steps stay as they are.'],
    confirmLabel: 'Exit',
    tone: 'danger',
  };
}

/** How an ended sequence reads afterwards, in the words the pages show it with (enrollment-labels.ts). */
const endsAs = (reason: string) => enrollmentStatusLabel(reason === 'replied' ? { status: 'REPLIED' } : reason === 'no_reply' ? { status: 'COMPLETED' } : { status: 'EXITED', exitReason: reason });
const NOT_RESUMED = 'cannot be started again from where it stopped';
/** A cold contact's steps are not mirrored in the CRM, so its confirms do not say they are. */
const crmTasks = (cold?: boolean) => (cold ? '' : ` ${CRM_TASKS}`);

/** Who a Tasks confirm is about: the person, and the campaign (or, outside one, the sequence) the step belongs to. */
export type TaskSubject = { name?: string | null; campaign?: string | null; cold?: boolean };

/**
 * Tasks > More > End sequence (owner, 2 Dec 2026: ending a sequence asks first). Every reason but
 * "Asked not to be contacted", which keeps its own words (task-cues.ts optOutConfirm).
 */
export function endSequenceConfirm(c: TaskSubject & { reason: string; /** Settings > Rules: a reply pauses the firm's other people. */ pausesColleagues?: boolean }): ConfirmOptions {
  const who = c.name ?? 'this person';
  const replied = c.reason === 'replied';
  return {
    title: `End ${c.campaign ?? 'this sequence'} for ${who}?`,
    effects: [
      `${c.name ? `${c.name}'s` : 'Their'} open steps in it are cancelled.${crmTasks(c.cold)}`,
      `It shows as "${endsAs(c.reason)}" and ${NOT_RESUMED}.`,
      ...(replied ? [`It counts as a reply from ${who} in Reports.`] : []),
      ...(replied && c.pausesColleagues && !c.cold ? ['Their colleagues at the same firm are paused in their own sequences.'] : []),
      c.cold ? `They stay in Cold outreach: ${replied ? 'set a next step, or move them to the CRM' : 'set a next step after'}.` : 'Their next steps outside it stay as they are.',
    ],
    confirmLabel: 'End sequence',
    tone: 'danger',
  };
}

/** Tasks > Skip, with a reason Settings > Rules says ends the sequence: more than the one step goes. */
export function skipEndsSequenceConfirm(c: TaskSubject & { reasonLabel: string; exit: string; badEmail?: boolean; badPhone?: boolean }): ConfirmOptions {
  return {
    title: `Skip this step and end ${c.campaign ?? 'this sequence'} for ${c.name ?? 'this person'}?`,
    effects: [
      `"${c.reasonLabel}" ends the sequence: ${c.name ? `${c.name}'s` : 'their'} other open steps in it are cancelled too.${crmTasks(c.cold)}`,
      `It shows as "${endsAs(c.exit)}" and ${NOT_RESUMED}.`,
      ...(c.badEmail ? ['Their email address is marked as bad.'] : []),
      ...(c.badPhone ? ['Their phone number is marked as bad.'] : []),
      'To skip only this step, cancel and pick a reason that does not end the sequence.',
    ],
    confirmLabel: 'Skip and end',
    tone: 'danger',
  };
}

/** Tasks > More > Jump. Steps are numbered as the page shows them, from 1. */
export function jumpToStepConfirm(c: TaskSubject & { fromStep: number; toStep: number; toLabel?: string | null }): ConfirmOptions {
  const between = c.toStep - c.fromStep - 1;
  return {
    title: `Jump ${c.name ?? 'this person'} to step ${c.toStep}?`,
    effects: [
      `Step ${c.fromStep}'s open tasks in ${c.campaign ?? 'this sequence'} are cancelled, not done.${crmTasks(c.cold)}`,
      ...(between > 0 ? [between === 1 ? `Step ${c.fromStep + 1} is never worked.` : `Steps ${c.fromStep + 1} to ${c.toStep - 1} are never worked.`] : []),
      `Step ${c.toStep}${c.toLabel ? ` (${c.toLabel})` : ''} opens in its place.`,
      'A sequence only moves forward: there is no jumping back.',
    ],
    confirmLabel: 'Jump',
    tone: 'danger',
  };
}

/**
 * The Tasks list's bulk bar: Mark done and Skip ask first, since neither can be taken back and a
 * ticked list can hold 200 steps. Snooze and Reassign do not: each is put right the same way.
 */
export function bulkTasksConfirm(c: { op: 'complete' | 'skip'; steps: number; /** Skip: the reason, and whether it ends the sequence. */ reasonLabel?: string; ends?: boolean; exit?: string; /** Mark done: the outcome the calls among them are logged with. */ callOutcome?: { label: string; optsOut?: boolean; /** An answered call finishes the sequence as replied (Settings > Rules). */ replied?: boolean } | null }): ConfirmOptions {
  const one = c.steps === 1;
  const optOut = ['Everyone it ends for is opted out for good: do not email, call or message them again. Cadence blocks calls and campaigns.', 'The CRM marks them Do not contact and clears their Next Action.'];
  if (c.op === 'complete') {
    const optsOut = Boolean(c.callOutcome?.optsOut);
    const replied = !optsOut && Boolean(c.callOutcome?.replied);
    return {
      title: `Mark ${n(c.steps, 'step')} done?`,
      effects: [
        `${one ? 'It is' : 'Each is'} recorded as done by you, as if you had worked ${one ? 'it' : 'them one by one'}.`,
        ...(c.callOutcome ? [`${one ? 'A call is' : 'The calls among them are'} logged as "${c.callOutcome.label}"${optsOut ? ', which ends the sequence as "Opted out"' : replied ? ', which finishes the sequence as replied' : ''}.`] : []),
        ...(optsOut ? optOut : []),
        'A step marked done cannot be opened again.',
      ],
      confirmLabel: 'Mark done',
      tone: optsOut || replied ? 'danger' : 'primary',
    };
  }
  const reason = c.reasonLabel ? ` as "${c.reasonLabel}"` : '';
  if (!c.ends) {
    return {
      title: `Skip ${n(c.steps, 'step')}?`,
      effects: [`${one ? 'It is' : 'Each is'} skipped${reason} and is not worked.`, `${one ? 'Its sequence carries' : 'Their sequences carry'} on with the next step.`, 'A skipped step cannot be opened again.'],
      confirmLabel: 'Skip',
      tone: 'danger',
    };
  }
  return {
    title: `Skip ${n(c.steps, 'step')} and end ${one ? 'its sequence' : 'their sequences'}?`,
    effects: [
      `${c.reasonLabel ? `"${c.reasonLabel}"` : 'This reason'} ends the sequence for ${one ? 'the person' : 'each person'} selected: their other open steps are cancelled too. ${CRM_TASKS}`,
      ...(c.exit === 'opted_out' ? optOut : []),
      `${one ? 'It shows' : 'They show'} as "${endsAs(c.exit ?? 'removed')}", and an ended sequence ${NOT_RESUMED}.`,
    ],
    confirmLabel: 'Skip and end',
    tone: 'danger',
  };
}

/** A campaign waiting for approval, declined: it is stopped before it starts (rejectCampaignAction). */
export function declineCampaignConfirm(name?: string | null): ConfirmOptions {
  return {
    title: `Decline ${name ?? 'this campaign'}?`,
    effects: ['It does not start: nobody in it is enrolled, and it shows as "Stopped".', 'Cadence does not tell whoever asked for it: let them know.', 'To run it after all, use Restart campaign on its page.'],
    confirmLabel: 'Decline',
  };
}

/** Settings > Failed CRM writes > Discard: the write is closed by hand and never sent. */
export function discardWriteConfirm(): ConfirmOptions {
  return {
    title: 'Discard this CRM write?',
    effects: ['The CRM never receives it, so the CRM and Cadence no longer match on this record.', 'A discarded write cannot be retried.'],
    confirmLabel: 'Discard',
    tone: 'danger',
  };
}

export function deleteMeetingConfirm(m: { title?: string | null; inCrm: boolean }): ConfirmOptions {
  return {
    title: `Delete ${m.title ? `"${m.title}"` : 'this meeting'}?`,
    effects: ['The meeting and its transcript are deleted from Cadence. It cannot be undone.', ...(m.inCrm ? ['Its record in the CRM is deleted too.'] : []), 'Later meetings with the same prospects are numbered again.'],
    confirmLabel: 'Delete meeting',
    tone: 'danger',
  };
}

/** Owner, 20 Nov 2026: a meeting with no recording, declined by its Sales Leader or an admin. */
export function declineMeetingConfirm(m: { title: string; bookedBy: string | null }): ConfirmOptions {
  return {
    title: `Decline "${m.title}"?`,
    effects: [
      'It leaves Cadence: the meetings list and Reports.',
      'It never goes to the CRM, and never gets a meeting number.',
      `Biz Ops and ${m.bookedBy ?? 'the FO who booked it'} are told, with your reason.`,
      'Nobody can add it again as a new meeting. Its Sales Leader, Biz Ops or an admin can add it back.',
    ],
    confirmLabel: 'Decline meeting',
    tone: 'danger',
    reason: { label: 'Why are you declining it?', required: true, placeholder: 'No proof the meeting took place' },
  };
}

/** Owner, 21 Nov 2026: the FO who booked a meeting waiting for approval adds its recording link. */
export function addRecordingLinkConfirm(m: { title: string }): ConfirmOptions {
  return {
    title: `Add the recording link to "${m.title}"?`,
    effects: ['With a recording, it needs no approval: it leaves Waiting for approval.', 'The link is saved on the meeting and written to the CRM.'],
    confirmLabel: 'Add link',
    reason: { label: 'Recording link', required: true, placeholder: 'Paste the recording link from OneDrive, SharePoint or Zoom', maxLength: 8192, missingHint: 'Paste the recording link to go on.' },
  };
}

export function addMeetingBackConfirm(m: { title: string; bookedBy: string | null }): ConfirmOptions {
  return {
    title: `Add "${m.title}" back?`,
    effects: ['It counts again: in the meetings list, Reports and its prospects\' meeting numbers.', 'It is written to the CRM again.', `${m.bookedBy ?? 'The FO who booked it'} is told.`],
    confirmLabel: 'Add it back',
  };
}

export function fullRefreshConfirm(): ConfirmOptions {
  return {
    title: 'Pull every person and company from the CRM?',
    effects: ['Cadence reads every person and company again and updates its copy. Nothing in the CRM changes.', 'It can take a while on a large workspace.'],
    confirmLabel: 'Full refresh',
  };
}

export function removePodConfirm(name: string): ConfirmOptions {
  return {
    title: `Remove ${name}?`,
    effects: ['It leaves the pod lists, and no campaign can start in it.', 'Its history and reports stay, and you can restore it here.'],
    confirmLabel: 'Remove pod',
    tone: 'danger',
  };
}

export function blockAccountConfirm(name: string): ConfirmOptions {
  return {
    title: `Block ${name}?`,
    effects: ['It leaves Accounts, People, search and enrichment for everyone.', 'Any sequence its people are in ends.'],
    confirmLabel: 'Block',
    tone: 'danger',
  };
}

export function revokeApiKeyConfirm(name: string): ConfirmOptions {
  return {
    title: `Revoke ${name}?`,
    effects: ['Every script or tool using this key gets 401 from its next request.', 'A revoked key cannot be turned back on: make a new one instead.'],
    confirmLabel: 'Revoke',
    tone: 'danger',
  };
}

export function unblockAccountConfirm(name: string): ConfirmOptions {
  return {
    title: `Put ${name} back in Cadence?`,
    effects: ['It shows again in Accounts, People, search and enrichment.', 'Sequences that ended when it was blocked stay ended.'],
    confirmLabel: 'Unblock',
  };
}

/** What a leaver holds, as Settings > Team counts it (outreach/ownership.ts leaverWork). */
export type LeaverHoldings = Pick<LeaverWork, 'contacts' | 'coldNextSteps' | 'crmNextActions' | 'meetings' | 'enrollments' | 'forms' | 'callerNumber'>;

/**
 * Settings > Team > Remove access (PLAN 8.8, N089): everything the leaver holds, each with where it
 * goes. `needsTaker` is true when any of it needs someone to take it over; their calling number only
 * does when it is moved rather than let go, which the dialog asks.
 */
export function removeAccessConfirm(name: string, w: LeaverHoldings | null): ConfirmOptions & { needsTaker: boolean } {
  const next = (w?.coldNextSteps ?? 0) + (w?.crmNextActions ?? 0);
  const effects = [
    `${name} is signed out and can no longer sign in. Their history stays.`,
    ...(w?.contacts ? [`${n(w.contacts, 'cold contact')} go to whoever takes over, with their campaigns and next steps. A contact in a pod that person is not in waits for the pod's leaders under "Needs a new owner".`] : []),
    ...(next ? [`${n(next, 'open next step')}${w!.meetings ? ` (${n(w!.meetings, 'meeting')})` : ''} go to them.${w!.crmNextActions ? ' The CRM ones are updated in the CRM too.' : ''}`] : []),
    ...(w?.enrollments ? [`${n(w.enrollments, 'live campaign enrollment')} and their pending steps go to them.`] : []),
    ...(w?.forms ? [`${n(w.forms, 'call form')} waiting go to them to fill in; the calls stay ${name}'s.`] : []),
    ...(w?.callerNumber ? [`Their calling number, ${w.callerNumber}, is let go or moved to them, as you choose below.`] : []),
    ...(!w || (!w.contacts && !next && !w.enrollments && !w.forms && !w.callerNumber) ? [`${name} holds no open work.`] : []),
  ];
  return {
    title: `Remove access for ${name}?`,
    effects,
    confirmLabel: 'Remove access',
    tone: 'danger',
    needsTaker: Boolean(w && (w.contacts || next || w.enrollments || w.forms)),
  };
}
