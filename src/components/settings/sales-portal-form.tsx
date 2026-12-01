'use client';

import { ActionForm } from '@/components/action-form';
import { Field } from '@/components/ui';
import { saveSalesPortalAction } from '@/lib/actions/sales-portal';

/**
 * Settings > Sales Portal, the connection (owner, 1 Dec 2026). The key field starts empty and the key is never sent
 * back to the browser; leaving it empty keeps the saved one. Save tries both against the portal first.
 */
export function SalesPortalForm({ url, keySaved }: { url: string; keySaved: boolean }) {
  return <div className="space-y-3">
    <ActionForm action={saveSalesPortalAction} resetOnSuccess className="space-y-4">
      <Field label="Sales Portal address" hint="The address people open the Sales Portal at, starting with https://.">
        <input type="url" name="url" defaultValue={url} autoComplete="off" placeholder="https://" className="!w-96" />
      </Field>
      <Field label={keySaved ? 'Replace the events key' : 'Events key'} hint={`An administrator makes it in the Sales Portal: Settings > API keys, with "Read registered events". It starts with sp_.${keySaved ? ' Leave this empty to keep the saved key.' : ''} Cadence checks it with the portal before keeping it.`}>
        <input type="password" name="eventsKey" autoComplete="off" placeholder="sp_..." className="!w-96" />
      </Field>
      <button type="submit" className="btn-primary">Save and check</button>
    </ActionForm>
    {url || keySaved ? <ActionForm action={saveSalesPortalAction} confirm={{ title: 'Disconnect the Sales Portal?', effects: ['The campaign studio stops asking whether a campaign is for an event.', 'Campaigns keep the events already chosen.'], confirmLabel: 'Disconnect' }}><input type="hidden" name="remove" value="1" /><button type="submit" className="btn-ghost btn-sm">Disconnect</button></ActionForm> : null}
  </div>;
}
