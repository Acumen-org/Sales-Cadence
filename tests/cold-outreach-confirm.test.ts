import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { addSuppressionConfirm, eraseConfirm, optOutConfirm, removeConfirm } from '@/lib/outreach/confirm-words';
import { bulkTasksConfirm, declineCampaignConfirm, discardWriteConfirm, endSequenceConfirm, jumpToStepConfirm, skipEndsSequenceConfirm } from '@/lib/confirms';

/** Every file under src, for the checks that read the code itself. */
function sources(dir = path.join(process.cwd(), 'src')): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [path.join(dir, e.name)] : []));
}

describe('ConfirmDialog (cold outreach PLAN 4.0)', () => {
  it('ConfirmDialog: no browser confirm is left anywhere in Cadence', () => {
    const left = sources().filter((f) => /window\.confirm\(|(?<![\w.])confirm\(/.test(fs.readFileSync(f, 'utf8')));
    expect(left.map((f) => path.relative(process.cwd(), f))).toEqual([]);
  });

  it('ConfirmDialog, N104: Opt out names the person and every effect (the rep must not email, call or message them), and asks why', () => {
    const c = optOutConfirm({ name: 'Jane Doe', campaigns: ['Q4 Harbor'], nextStep: 'Call on Thu 5 Nov', fromBellwether: true });
    expect(c.title).toBe('Opt Jane Doe out?');
    expect(c.effects).toEqual(['Do not email, call or message Jane Doe again. Cadence blocks calls and campaigns.', 'Q4 Harbor ends.', 'The next step (Call on Thu 5 Nov) is cancelled.', 'Bellwether shows them as Do not contact.']);
    expect(c.reason).toEqual(expect.objectContaining({ required: true }));
    expect(c.tone).toBe('danger');
  });

  it('ConfirmDialog: Remove asks a reason, for one contact or many; Erase says how it differs from Remove', () => {
    expect(removeConfirm({ name: 'Jane Doe', campaigns: ['A', 'B'] }).effects).toContain('2 campaigns (A, B) end.');
    expect(removeConfirm(3)).toEqual(expect.objectContaining({ title: 'Remove 3 contacts from Cold outreach?', reason: expect.objectContaining({ required: true }) }));
    expect(eraseConfirm({ name: 'Jane Doe' }).effects?.join(' ')).toMatch(/Unlike Remove/);
  });

  it('ConfirmDialog: no copy says sandbox or Twenty', () => {
    const all = [optOutConfirm({ name: 'J', inCrm: true, fromBellwether: true }), removeConfirm({ name: 'J', fromBellwether: true }), removeConfirm(2), eraseConfirm({ name: 'J' })];
    expect(JSON.stringify(all)).not.toMatch(/sandbox|twenty/i);
  });
});

/** Owner, 2 Dec 2026: ending a sequence for someone, and acts like it, warn first. */
describe('Confirms before ending outreach (2 Dec 2026)', () => {
  const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  const CRM = 'Steps mirrored as tasks in the CRM are closed there too.';

  it('End sequence names the person and the campaign, and says how it ends for each reason', () => {
    expect(endSequenceConfirm({ name: 'Jane Doe', campaign: 'Q4 Harbor', reason: 'not_interested' })).toEqual({
      title: 'End Q4 Harbor for Jane Doe?',
      effects: [`Jane Doe's open steps in it are cancelled. ${CRM}`, 'It shows as "Not interested" and cannot be started again from where it stopped.', 'Their next steps outside it stay as they are.'],
      confirmLabel: 'End sequence',
      tone: 'danger',
    });
    // They replied: a reply in Reports, and the firm's other people pause only where Settings > Rules say so.
    const replied = endSequenceConfirm({ name: 'Jane Doe', campaign: 'Q4 Harbor', reason: 'replied', pausesColleagues: true });
    expect(replied.effects).toEqual([`Jane Doe's open steps in it are cancelled. ${CRM}`, 'It shows as "Finished (Replied)" and cannot be started again from where it stopped.', 'It counts as a reply from Jane Doe in Reports.', 'Their colleagues at the same firm are paused in their own sequences.', 'Their next steps outside it stay as they are.']);
    expect(endSequenceConfirm({ name: 'Jane Doe', campaign: 'Q4 Harbor', reason: 'replied' }).effects?.join(' ')).not.toMatch(/colleagues/);
    expect(endSequenceConfirm({ reason: 'no_reply' })).toEqual(expect.objectContaining({ title: 'End this sequence for this person?', effects: expect.arrayContaining(['It shows as "Finished (No reply)" and cannot be started again from where it stopped.']) }));
    for (const [reason, label] of [['not_a_prospect', 'Not a prospect'], ['bad_data', 'Bad data'], ['removed', 'Contact removed']]) expect(endSequenceConfirm({ reason }).effects?.[1]).toContain(`"${label}"`);
  });

  it('End sequence for a cold contact says nothing of the CRM, and where they go next', () => {
    const cold = endSequenceConfirm({ name: 'Sam Cold', campaign: 'Cold wave 1', reason: 'replied', cold: true, pausesColleagues: true });
    expect(cold.effects).toEqual(['Sam Cold\'s open steps in it are cancelled.', 'It shows as "Finished (Replied)" and cannot be started again from where it stopped.', 'It counts as a reply from Sam Cold in Reports.', 'They stay in Cold outreach: set a next step, or move them to the CRM.']);
    expect(endSequenceConfirm({ name: 'Sam Cold', reason: 'not_interested', cold: true }).effects?.at(-1)).toBe('They stay in Cold outreach: set a next step after.');
  });

  it('Skip with a reason that ends the sequence says so, and how to skip only the step', () => {
    const c = skipEndsSequenceConfirm({ name: 'Jane Doe', campaign: 'Q4 Harbor', reasonLabel: 'Email bounced', exit: 'bounced', badEmail: true });
    expect(c).toEqual({
      title: 'Skip this step and end Q4 Harbor for Jane Doe?',
      effects: [`"Email bounced" ends the sequence: Jane Doe's other open steps in it are cancelled too. ${CRM}`, 'It shows as "Bounced" and cannot be started again from where it stopped.', 'Their email address is marked as bad.', 'To skip only this step, cancel and pick a reason that does not end the sequence.'],
      confirmLabel: 'Skip and end',
      tone: 'danger',
    });
    expect(skipEndsSequenceConfirm({ reasonLabel: 'Wrong details', exit: 'bad_data', cold: true }).effects?.[0]).toBe('"Wrong details" ends the sequence: their other open steps in it are cancelled too.');
  });

  it('Jump says which steps are never worked, and that there is no going back', () => {
    expect(jumpToStepConfirm({ name: 'Jane Doe', campaign: 'Q4 Harbor', fromStep: 2, toStep: 5, toLabel: 'Call' })).toEqual({
      title: 'Jump Jane Doe to step 5?',
      effects: [`Step 2's open tasks in Q4 Harbor are cancelled, not done. ${CRM}`, 'Steps 3 to 4 are never worked.', 'Step 5 (Call) opens in its place.', 'A sequence only moves forward: there is no jumping back.'],
      confirmLabel: 'Jump',
      tone: 'danger',
    });
    expect(jumpToStepConfirm({ fromStep: 1, toStep: 3 }).effects).toContain('Step 2 is never worked.');
    expect(jumpToStepConfirm({ fromStep: 1, toStep: 2 }).effects?.join(' ')).not.toMatch(/never worked/);
  });

  it('The bulk bar asks for Mark done and Skip, with the count, and says when sequences end', () => {
    expect(bulkTasksConfirm({ op: 'skip', steps: 3, reasonLabel: 'No time', ends: false, exit: 'none' })).toEqual({ title: 'Skip 3 steps?', effects: ['Each is skipped as "No time" and is not worked.', 'Their sequences carry on with the next step.', 'A skipped step cannot be opened again.'], confirmLabel: 'Skip', tone: 'danger' });
    expect(bulkTasksConfirm({ op: 'skip', steps: 1, reasonLabel: 'No time' }).effects?.[0]).toBe('It is skipped as "No time" and is not worked.');
    const ending = bulkTasksConfirm({ op: 'skip', steps: 3, reasonLabel: 'Not interested', ends: true, exit: 'not_interested' });
    expect(ending).toEqual(expect.objectContaining({ title: 'Skip 3 steps and end their sequences?', confirmLabel: 'Skip and end', tone: 'danger' }));
    expect(ending.effects).toEqual([`"Not interested" ends the sequence for each person selected: their other open steps are cancelled too. ${CRM}`, 'They show as "Not interested", and an ended sequence cannot be started again from where it stopped.']);
    // Asked not to be contacted, for many at once: the opt-out is named.
    expect(bulkTasksConfirm({ op: 'skip', steps: 2, reasonLabel: 'Asked not to be contacted', ends: true, exit: 'opted_out' }).effects?.join(' ')).toMatch(/opted out for good: do not email, call or message them again.*The CRM marks them Do not contact/);
    expect(bulkTasksConfirm({ op: 'complete', steps: 4 })).toEqual({ title: 'Mark 4 steps done?', effects: ['Each is recorded as done by you, as if you had worked them one by one.', 'A step marked done cannot be opened again.'], confirmLabel: 'Mark done', tone: 'primary' });
    expect(bulkTasksConfirm({ op: 'complete', steps: 4, callOutcome: { label: 'Left voicemail' } }).effects).toContain('The calls among them are logged as "Left voicemail".');
    expect(bulkTasksConfirm({ op: 'complete', steps: 4, callOutcome: { label: 'Spoke', replied: true } })).toEqual(expect.objectContaining({ tone: 'danger', effects: expect.arrayContaining(['The calls among them are logged as "Spoke", which finishes the sequence as replied.']) }));
    const optOut = bulkTasksConfirm({ op: 'complete', steps: 1, callOutcome: { label: 'Asked not to be contacted', optsOut: true, replied: true } });
    expect(optOut.tone).toBe('danger');
    expect(optOut.effects?.join(' ')).toMatch(/A call is logged as "Asked not to be contacted", which ends the sequence as "Opted out"\..*opted out for good/);
  });

  it('Decline, Discard and the suppression list name what they do', () => {
    expect(declineCampaignConfirm('Q4 follow-up')).toEqual({ title: 'Decline Q4 follow-up?', effects: ['It does not start: nobody in it is enrolled, and it shows as "Stopped".', 'Cadence does not tell whoever asked for it: let them know.', 'To run it after all, use Restart campaign on its page.'], confirmLabel: 'Decline' });
    expect(declineCampaignConfirm().title).toBe('Decline this campaign?');
    expect(discardWriteConfirm()).toEqual(expect.objectContaining({ title: 'Discard this CRM write?', tone: 'danger', confirmLabel: 'Discard' }));
    expect(discardWriteConfirm().effects).toContain('A discarded write cannot be retried.');
    const s = addSuppressionConfirm('email', ' jane@harbor.example ');
    expect(s).toEqual(expect.objectContaining({ title: 'Add jane@harbor.example to the suppression list?', tone: 'danger', confirmLabel: 'Add to the list' }));
    expect(s.effects?.[0]).toBe('Every cold contact and CRM person with this email address is opted out: do not email, call or message them again.');
    expect(addSuppressionConfirm('phone', '').title).toBe('Add this phone number to the suppression list?');
    expect(addSuppressionConfirm('linkedin', 'x').effects?.[0]).toContain('this LinkedIn profile');
  });

  it('every new confirm is a question with effects, a verb on its button, and no word of sandbox or Twenty', () => {
    const all = [
      endSequenceConfirm({ name: 'J', campaign: 'C', reason: 'replied', pausesColleagues: true }), endSequenceConfirm({ name: 'J', reason: 'removed', cold: true }),
      skipEndsSequenceConfirm({ name: 'J', campaign: 'C', reasonLabel: 'Email bounced', exit: 'bounced', badEmail: true, badPhone: true }), jumpToStepConfirm({ name: 'J', campaign: 'C', fromStep: 1, toStep: 4, toLabel: 'Call' }),
      bulkTasksConfirm({ op: 'skip', steps: 2, reasonLabel: 'R', ends: true, exit: 'opted_out' }), bulkTasksConfirm({ op: 'skip', steps: 2, reasonLabel: 'R' }), bulkTasksConfirm({ op: 'complete', steps: 2, callOutcome: { label: 'L', optsOut: true } }),
      declineCampaignConfirm('C'), discardWriteConfirm(), addSuppressionConfirm('email', 'j@x.example'),
    ];
    for (const c of all) {
      expect(c.title.endsWith('?')).toBe(true);
      expect(c.effects?.length).toBeGreaterThan(1);
      expect(c.confirmLabel).toBeTruthy();
    }
    expect(JSON.stringify(all)).not.toMatch(/sandbox|twenty/i);
  });

  it('the controls ask: End sequence, Skip, Jump, the bulk bar, Decline, Discard and the suppression list', () => {
    const actions = read('src/components/tasks/task-actions.tsx');
    // Each asks inside the function the button, the form and the Enter key all call, so no path skips it.
    expect(actions).toMatch(/const submitEnd = useCallback\(async \(\) => \{[^]*?optOutConfirm\(endReason, who\) \?\? endSequenceConfirm\([^]*?if \(!\(await ask\(confirm\)\)\) return;[^]*?finishFromTaskAction/);
    expect(actions).toMatch(/const submitSkip = useCallback\(async \(\) => \{[^]*?reason\?\.ends \? skipEndsSequenceConfirm\([^]*?if \(confirm && !\(await ask\(confirm\)\)\) return;[^]*?skipTaskAction/);
    expect(actions).toMatch(/const submitMove = useCallback\(async \(\) => \{[^]*?if \(!\(await ask\(jumpToStepConfirm\([^]*?moveToStepAction/);
    // The shortcuts stand down while a dialog is open, so a key meant for the page never reaches the question.
    expect(actions).toMatch(/document\.querySelector\('dialog\[open\]'\)\) return;/);
    const list = read('src/components/tasks/task-list.tsx');
    expect(list).toMatch(/if \(op === 'complete' \|\| op === 'skip'\) \{[^]*?if \(!\(await ask\(words\)\)\) return;\s*\}\s*start\(/);
    // "Ends the sequence" is what the engine does: a bounce ends it only while "exit on bounce" is on.
    expect(read('src/components/tasks/tasks-screen.tsx')).toMatch(/ends: r\.exit !== 'none' && \(r\.exit !== 'bounced' \|\| settings\.rules\.exitOnBounce\)/);
    expect(read('src/components/campaigns/campaign-controls.tsx')).toMatch(/action=\{rejectCampaignAction\}[^>]*confirm=\{declineCampaignConfirm\(name\)\}/);
    expect(read('src/components/campaigns/campaigns-screen.tsx')).toMatch(/action=\{rejectCampaignAction\}[^>]*confirm=\{declineCampaignConfirm\(c\.name\)\}/);
    expect(read('src/components/settings/retry-write-button.tsx')).toMatch(/action=\{discardTwentyWriteAction\}[^>]*confirm=\{discardWriteConfirm\(\)\}/);
    expect(read('src/components/settings/sandbox-settings.tsx')).toMatch(/action=\{addSuppressionAction\}[^>]*confirm=\{\(fd\) => addSuppressionConfirm\(/);
  });

  it('ConfirmDialog: only its confirm button confirms, so a stray Enter never does', () => {
    const dialog = read('src/components/confirm-dialog.tsx');
    // No submit button: Enter on a tick box, a choice or Cancel cannot fire the act.
    expect(dialog).not.toMatch(/type="submit"/);
    expect(dialog).toMatch(/<button type="button" className=\{tone === 'danger' \? 'btn-danger' : 'btn-primary'\}[^>]*onClick=\{\(\) => \{ if \(!missing && !confirmDisabled && !pending\) onConfirm\(/);
    // A submit raised inside it (Enter in a field) goes nowhere, and never reaches the form that asked.
    expect(dialog).toMatch(/onSubmit=\{\(e\) => \{ e\.preventDefault\(\); e\.stopPropagation\(\); \}\}/);
    // Cancel stays the first control, before the act.
    expect(dialog.indexOf('{cancelLabel}</button>')).toBeLessThan(dialog.indexOf('confirmLabel}</button>'));
  });
});
