import { prisma } from '@/lib/db';
import { salesPortalState } from '@/lib/sales-portal';
import { Badge, Card, KeyValue, Notice } from '@/components/ui';
import { SalesPortalForm } from '@/components/settings/sales-portal-form';

const setBadge = (set: boolean) => set ? <Badge tone="green">Set</Badge> : <Badge tone="amber">Not set</Badge>;
const where = (from: 'server' | 'settings') => <span className="text-[12px] text-ink-500">{from === 'server' ? 'on the server' : 'entered on this page'}</span>;

/**
 * Settings > Sales Portal (admins, owner 1 Dec 2026). Where the campaign studio's "Which event?" list comes from,
 * and the pod ids the portal matches campaigns on. Cadence only reads the portal; the portal reads Cadence's
 * campaigns through the read API with a key from API keys.
 */
export async function SalesPortalTab() {
  const [state, pods] = await Promise.all([salesPortalState(), prisma.pod.findMany({ where: { archived: false }, orderBy: { name: 'asc' }, select: { id: true, name: true } })]);
  const both = state.url?.from === 'server' && state.key?.from === 'server';
  return (
    <div className="space-y-3">
      <Notice>With the Sales Portal connected, the campaign studio asks whether a campaign is for an event and lists the pod’s registered events. Until then it does not ask.</Notice>

      <Card title="Connection">
        <div className="p-4">
          <KeyValue items={[
            { k: 'Address', v: state.url ? <span className="flex flex-wrap items-center gap-2"><code className="text-[12px]">{state.url.value}</code>{where(state.url.from)}</span> : setBadge(false) },
            { k: 'Events key', v: state.key ? <span className="flex flex-wrap items-center gap-2">{setBadge(true)}{where(state.key.from)}</span> : setBadge(false) },
          ]} />
        </div>
      </Card>

      <Card title="Connect">
        <div className="p-4">
          {both ? <p className="text-[12.5px] text-ink-600">The address and key are set on the server, which wins over this page.</p> : <SalesPortalForm url={state.url?.from === 'settings' ? state.url.value : ''} keySaved={state.key?.from === 'settings'} />}
        </div>
      </Card>

      <Card title="Pod ids for the Sales Portal" flush>
        <p className="border-b border-line px-4 py-3 text-[13px] text-ink-600">In the Sales Portal, Settings &gt; Pods, give each pod its Cadence pod id. The portal lists a pod’s events for its campaigns by this id.</p>
        {pods.length ? (
          <table className="table table-tight">
            <thead><tr><th>Pod</th><th>Cadence pod id</th></tr></thead>
            <tbody>{pods.map((p) => <tr key={p.id}><td className="text-[13px] text-ink-900">{p.name}</td><td><code className="select-all text-[12px]">{p.id}</code></td></tr>)}</tbody>
          </table>
        ) : <p className="px-4 py-3 text-[13px] text-ink-500">No pods yet.</p>}
      </Card>
    </div>
  );
}
