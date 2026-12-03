'use client';

import { ActionButton, ActionForm } from '@/components/action-form';
import { Field } from '@/components/ui';
import { Check } from '@/components/settings/settings-forms';
import { saveBaserowAction, startBaserowFromNowAction } from '@/lib/actions/baserow';

/**
 * Settings > Meetings and email > Meetings from Baserow: the switch and the connection (owner, 2 Dec 2026).
 * The token box starts empty and the token is never sent back to the browser; leaving it empty keeps the saved one.
 */
export function BaserowMeetingsForm({ enabled, baseUrl, tableId, tokenSaved }: { enabled: boolean; baseUrl: string; tableId: number | null; tokenSaved: boolean }) {
  return <div className="space-y-3">
    <ActionForm action={saveBaserowAction} resetOnSuccess className="space-y-4">
      <Check name="enabled" label="Add meetings from the Baserow table" checked={enabled} />
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Baserow address" hint="The address people open Baserow at, starting with https://.">
          <input type="url" name="baseUrl" defaultValue={baseUrl} autoComplete="off" spellCheck={false} placeholder="https://" className="w-full" />
        </Field>
        <Field label="Table id" hint="The number after /table/ in the table's address.">
          <input type="number" name="tableId" min={1} step={1} defaultValue={tableId ?? ''} className="!w-32" />
        </Field>
        <Field label={tokenSaved ? 'Replace the database token (one is saved)' : 'Database token'} hint={`Made in Baserow under the account's Database tokens, with read access to this table.${tokenSaved ? ' Leave this empty to keep the saved token.' : ''}`}>
          <input type="password" name="token" autoComplete="off" placeholder={tokenSaved ? 'saved' : ''} className="w-full" />
        </Field>
      </div>
      <button type="submit" className="btn-primary">Save and check</button>
    </ActionForm>
    {tokenSaved ? <ActionButton action={startBaserowFromNowAction} payload={{}} className="btn-secondary" refresh confirm={{ title: 'Start from now?', effects: ['Every row in the Baserow table at this moment is left out for good, also the rows still waiting.', 'Only rows added after this are read.'], confirmLabel: 'Start from now' }}>Start from now</ActionButton> : null}
  </div>;
}
