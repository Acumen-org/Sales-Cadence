'use client';

import { useState } from 'react';
import type { Settings } from '@/lib/settings';
import { saveMatchingSettingsAction, saveRulesSettingsAction, saveSyncSettingsAction, saveTwentySettingsAction } from '@/lib/actions/settings';
import { ActionForm } from '@/components/action-form';
import { Card, Field } from '@/components/ui';
import { TIMEZONE_CHOICES } from '@/lib/workspace';
import { InfoTip } from '@/components/info-tip';
import { CALL_BACK_RULE_INFO, CALL_BACK_RULES, type WaitUnit } from '@/lib/calls/answers';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** A labelled checkbox, as every Settings form uses one. `value` for one box of a group sharing a name. */
export function Check({ name, label, checked, value }: { name: string; label: string; checked: boolean; value?: string }) {
  return (
    <div className="flex items-start gap-2">
      <label className="flex items-start gap-2 text-sm font-normal text-ink-700">
        <input type="checkbox" name={name} value={value} defaultChecked={checked} className="mt-0.5 h-4 w-4 rounded" />
        <span>{label}</span>
      </label>
    </div>
  );
}

export function TwentyConnectionForm({ twenty, envBaseUrl, defaultSchemaJson }: { twenty: Settings['twenty']; envBaseUrl?: string; defaultSchemaJson: string }) {
  return (
    <Card title="Connection and schema mapping">
      <ActionForm action={saveTwentySettingsAction} className="space-y-4 p-4">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="CRM base URL">
            <input name="baseUrl" defaultValue={twenty.baseUrl ?? ''} className="w-full" placeholder={envBaseUrl ? `${envBaseUrl} (from the environment)` : 'https://twenty.example.com'} />
          </Field>
          <Field label="API key">
            <input name="apiKey" type="password" autoComplete="off" className="w-full" placeholder={twenty.apiKey ? '(unchanged)' : ''} />
            {twenty.apiKey ? <Check name="clearApiKey" label="Remove the stored key (fall back to the environment)" checked={false} /> : null}
          </Field>
        </div>
        <Field label="Field mapping overrides (JSON)">
          <textarea name="schema" rows={6} defaultValue={twenty.schema ? JSON.stringify(twenty.schema, null, 2) : ''} className="w-full font-mono text-xs" />
        </Field>
        <details>
          <summary className="cursor-pointer text-xs text-ink-500">Default mapping</summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded bg-canvas p-3 text-[11px] text-ink-700">{defaultSchemaJson}</pre>
        </details>
        <button type="submit" className="btn-primary">
          Save CRM settings
        </button>
      </ActionForm>
    </Card>
  );
}

export function MatchingForm({ matching }: { matching: Settings['matching'] }) {
  return (
    <Card title="Note title patterns (regular expressions, case-insensitive)">
      <ActionForm action={saveMatchingSettingsAction} className="space-y-4 p-4">
        <Field label="Outbound email note">
          <input name="outboundEmailTitle" defaultValue={matching.outboundEmailTitle} className="w-full font-mono text-xs" />
        </Field>
        <Field label="Outbound call note">
          <input name="outboundCallTitle" defaultValue={matching.outboundCallTitle} className="w-full font-mono text-xs" />
        </Field>
        <Field label="Call notes">
          <input name="callNotesTitle" defaultValue={matching.callNotesTitle} className="w-full font-mono text-xs" />
        </Field>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Prefix of notes Cadence writes">
            <input name="cadencePrefix" defaultValue={matching.cadencePrefix} className="w-full" />
          </Field>
          <Field label="Evidence grace (days)">
            <input name="evidenceGraceDays" type="number" min={0} max={30} defaultValue={matching.evidenceGraceDays} className="w-32" />
          </Field>
        </div>
        <Check name="callNotesCompleteCall" label="A Call Notes [...] note completes a pending call action" checked={matching.callNotesCompleteCall} />
        <button type="submit" className="btn-primary">
          Save matching rules
        </button>
      </ActionForm>
    </Card>
  );
}

export function RulesForm({ rules }: { rules: Settings['rules'] }) {
  return (
    <Card title="Caps, clock and working days">
      <ActionForm action={saveRulesSettingsAction} className="space-y-4 p-4">
        <div className="grid gap-4 md:grid-cols-3">
          <Field label="Daily cap (actions per FO per day)">
            <input name="dailyCap" type="number" min={1} max={500} defaultValue={rules.dailyCap} className="w-32" />
          </Field>
          <Field label="Clock mode">
            <select name="clockMode" defaultValue={rules.clockMode} className="w-full">
              <option value="shift">Shift: a late step pushes later steps by the same delay</option>
              <option value="hold">Hold to plan: later steps keep their planned dates</option>
            </select>
          </Field>
          <Field label="Default daily ramp per FO (new campaigns)">
            <input name="defaultDailyRampPerFo" type="number" min={1} defaultValue={rules.defaultDailyRampPerFo} className="w-32" />
          </Field>
        </div>
        <div>
          <label className="mb-1 block">Working days</label>
          <div className="flex flex-wrap gap-3">
            {DAYS.map((d, i) => (
              <label key={d} className="inline-flex items-center gap-1.5 text-sm font-normal text-ink-700">
                <input type="checkbox" name="workingDays" value={i} defaultChecked={rules.workingDays.includes(i)} className="h-4 w-4 rounded" /> {d}
              </label>
            ))}
          </div>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Reconcile lookback (days)">
            <input name="reconcileLookbackDays" type="number" min={1} max={90} defaultValue={rules.reconcileLookbackDays} className="!w-32" />
          </Field>
          <Field label="Timezone">
            <select name="workspaceTimezone" defaultValue={rules.workspaceTimezone} className="w-full">
              {TIMEZONE_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              {TIMEZONE_CHOICES.some((c) => c.value === rules.workspaceTimezone) ? null : <option value={rules.workspaceTimezone}>{rules.workspaceTimezone}</option>}
            </select>
          </Field>
        </div>
        <Field label="Dialpad link ({phone} is the number)">
          <input name="clickToCallUrl" inputMode="url" defaultValue={rules.clickToCallUrl} placeholder="https://h00ks.acm.acumen-strategy.com/admin/dialpad?number={phone}" className="w-full" />
        </Field>
        <Field
          label="Our own email domains"
        >
          <input name="internalDomains" defaultValue={rules.internalDomains.join(', ')} className="w-full" />
        </Field>
        <Field label="Our own organisations">
          <input name="internalCompanyNames" defaultValue={rules.internalCompanyNames.join(', ')} className="w-full" />
        </Field>
        <div className="space-y-2">
          <Check name="companyReplyPausesColleagues" label="A reply from anyone at a company pauses colleagues at that company" checked={rules.companyReplyPausesColleagues} />
          <Check name="meetingOnOpportunityCreated" label="An Opportunity created for a person marks a meeting" checked={rules.meetingOnOpportunityCreated} />
          <Check name="exitOnBounce" label="A skip reason flagged as bounce ends the sequence (Bounced)" checked={rules.exitOnBounce} />
          <Check name="answeredCallIsReply" label="A call logged with an answered outcome counts as a reply and finishes the sequence" checked={rules.answeredCallIsReply} />
        </div>
        <CallBackRulesEditor initial={rules.callBackRules} />
        <DispositionsEditor initial={rules.callDispositions} />
        <SkipReasonsEditor initial={rules.skipReasons} />
        <button type="submit" className="btn-primary">
          Save rules
        </button>
      </ActionForm>
    </Card>
  );
}

type Disposition = Settings['rules']['callDispositions'][number];
type SkipReason = Settings['rules']['skipReasons'][number];
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '') || 'item';

/** A key no other row has: the base, then base_2, base_3... */
const uniqueKey = (base: string, taken: string[]) => {
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}_${n}`)) n++;
  return `${base}_${n}`;
};
/** A key Cadence made up for a new row follows its label until someone types a key of their own. */
const AUTO_KEY = /^(outcome|reason)_\d+(_\d+)?$/;
const keyFor = (rows: { key: string }[], i: number, label: string) => (!rows[i].key || AUTO_KEY.test(rows[i].key) ? uniqueKey(slug(label), rows.filter((_, k) => k !== i).map((r) => r.key)) : rows[i].key);

/**
 * The post-call form's call-back rules (owner, 9 Dec 2026): after each kind of call, how long until
 * the next step. The form starts the next step on that day; the rep can pick another.
 */
function CallBackRulesEditor({ initial }: { initial: Settings['rules']['callBackRules'] }) {
  const [rules, setRules] = useState(initial);
  return (
    <div>
      <input type="hidden" name="callBackRulesJson" value={JSON.stringify(rules)} />
      <label className="mb-1 flex items-center">Call-back rules<InfoTip title="Call-back rules" hover>After each kind of call, the post-call form starts the next step this long after the day it is filled in. Working days skip the days nobody works. The rep can always pick another day.</InfoTip></label>
      <table className="table">
        <thead>
          <tr>
            <th>After this call</th>
            <th>Next step</th>
            <th>Wait</th>
          </tr>
        </thead>
        <tbody>
          {CALL_BACK_RULES.map((k) => (
            <tr key={k}>
              <td className="text-[13px] text-ink-900">{CALL_BACK_RULE_INFO[k].after}</td>
              <td className="text-[13px] text-ink-900">{CALL_BACK_RULE_INFO[k].step === 'email' ? 'Email' : 'Call again'}</td>
              <td>
                <span className="flex items-center gap-2">
                  <input type="number" min={1} max={36} aria-label={`Wait after: ${CALL_BACK_RULE_INFO[k].after}`} value={rules[k].wait} onChange={(e) => setRules((r) => ({ ...r, [k]: { ...r[k], wait: Math.max(1, Math.min(36, Math.round(Number(e.target.value) || 1))) } }))} className="w-16 py-1 text-xs" />
                  <select aria-label={`Unit after: ${CALL_BACK_RULE_INFO[k].after}`} value={rules[k].unit} onChange={(e) => setRules((r) => ({ ...r, [k]: { ...r[k], unit: e.target.value as WaitUnit } }))} className="py-1 text-xs">
                    <option value="workdays">working days</option>
                    <option value="weeks">weeks</option>
                    <option value="months">months</option>
                  </select>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Editable list of call outcomes; serialised as JSON for the server action. */
function DispositionsEditor({ initial }: { initial: Disposition[] }) {
  const [rows, setRows] = useState<Disposition[]>(initial);
  const update = (i: number, patch: Partial<Disposition>) => setRows((r) => r.map((x, idx) => (idx === i ? { ...x, ...patch } : x)));
  return (
    <div>
      <input type="hidden" name="callDispositionsJson" value={JSON.stringify(rows)} />
      <label className="mb-1 block">Call outcomes (dispositions)</label>
      <table className="table">
        <thead>
          <tr>
            <th>Label</th>
            <th>Key</th>
            <th>Answered</th>
            <th>Marks phone as bad</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((d, i) => (
            <tr key={i}>
              <td>
                <input value={d.label} onChange={(e) => update(i, { label: e.target.value, key: keyFor(rows, i, e.target.value) })} className="w-full py-1 text-xs" />
              </td>
              <td>
                <input value={d.key} onChange={(e) => update(i, { key: slug(e.target.value) })} className="w-32 py-1 font-mono text-xs" />
              </td>
              <td>
                <input type="checkbox" checked={d.answered} onChange={(e) => update(i, { answered: e.target.checked })} className="h-4 w-4 rounded" />
              </td>
              <td>
                <input type="checkbox" checked={d.badPhone} onChange={(e) => update(i, { badPhone: e.target.checked })} className="h-4 w-4 rounded" />
              </td>
              <td className="text-right">
                <button type="button" className="btn-ghost btn-sm text-red-600" onClick={() => setRows((r) => r.filter((_, idx) => idx !== i))} disabled={rows.length <= 1}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="btn-secondary btn-sm mt-2" onClick={() => setRows((r) => [...r, { key: uniqueKey(`outcome_${r.length + 1}`, r.map((x) => x.key)), label: 'New outcome', answered: false, badPhone: false }])}>
        Add outcome
      </button>
    </div>
  );
}

const EXIT_LABELS: Record<SkipReason['exit'], string> = {
  none: 'Keep in sequence',
  bounced: 'End: Bounced',
  not_interested: 'End: Not interested',
  opted_out: 'End: Opted out (never enrol again)',
  bad_data: 'End: Bad data',
};

/** Editable list of skip reasons with their consequence. */
function SkipReasonsEditor({ initial }: { initial: SkipReason[] }) {
  const [rows, setRows] = useState<SkipReason[]>(initial);
  const update = (i: number, patch: Partial<SkipReason>) => setRows((r) => r.map((x, idx) => (idx === i ? { ...x, ...patch } : x)));
  return (
    <div>
      <input type="hidden" name="skipReasonsJson" value={JSON.stringify(rows)} />
      <label className="mb-1 block">Skip reasons</label>
      <table className="table">
        <thead>
          <tr>
            <th>Label</th>
            <th>Key</th>
            <th>Consequence</th>
            <th>Bad email</th>
            <th>Bad phone</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>
                <input value={r.label} onChange={(e) => update(i, { label: e.target.value, key: keyFor(rows, i, e.target.value) })} className="w-full py-1 text-xs" />
              </td>
              <td>
                <input value={r.key} onChange={(e) => update(i, { key: slug(e.target.value) })} className="w-32 py-1 font-mono text-xs" />
              </td>
              <td>
                <select value={r.exit} onChange={(e) => update(i, { exit: e.target.value as SkipReason['exit'] })} className="py-1 text-xs">
                  {(Object.keys(EXIT_LABELS) as SkipReason['exit'][]).map((k) => (
                    <option key={k} value={k}>
                      {EXIT_LABELS[k]}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input type="checkbox" checked={r.badEmail} onChange={(e) => update(i, { badEmail: e.target.checked })} className="h-4 w-4 rounded" />
              </td>
              <td>
                <input type="checkbox" checked={r.badPhone} onChange={(e) => update(i, { badPhone: e.target.checked })} className="h-4 w-4 rounded" />
              </td>
              <td className="text-right">
                <button type="button" className="btn-ghost btn-sm text-red-600" onClick={() => setRows((x) => x.filter((_, idx) => idx !== i))} disabled={rows.length <= 1}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" className="btn-secondary btn-sm mt-2" onClick={() => setRows((x) => [...x, { key: uniqueKey(`reason_${x.length + 1}`, x.map((y) => y.key)), label: 'New reason', exit: 'none', badEmail: false, badPhone: false }])}>
        Add reason
      </button>
    </div>
  );
}

export function SyncForm({ sync }: { sync: Settings['sync'] }) {
  return (
    <Card title="Sync out to the CRM">
      <ActionForm action={saveSyncSettingsAction} className="space-y-3 p-4">
        <Check name="writeCompletionNotes" label="Write a [Cadence] note on the person for every completed action" checked={sync.writeCompletionNotes} />
        <Check name="mirrorOpenTasks" label="Mirror open Cadence tasks as CRM tasks (assigned to the FO, due on the task day)" checked={sync.mirrorOpenTasks} />
        <Check name="deleteMirroredTaskOnSkip" label="Delete the mirrored CRM task when a Cadence task is skipped or cancelled (otherwise mark it done)" checked={sync.deleteMirroredTaskOnSkip} />
        <Check name="writeCadenceTaskIdField" label="Write the Cadence task id into the optional Task.cadenceTaskId field" checked={sync.writeCadenceTaskIdField} />
        <button type="submit" className="btn-primary">
          Save sync settings
        </button>
      </ActionForm>
    </Card>
  );
}
