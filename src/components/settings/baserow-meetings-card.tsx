import Link from 'next/link';
import { formatInstant } from '@/lib/dates';
import { getSettings } from '@/lib/settings';
import { baserowOverview, type RowLine } from '@/lib/baserow/import';
import { CONNECTION_GRACE_MS } from '@/lib/baserow/tickets';
import { FIELDS, type FieldKey } from '@/lib/baserow/parse';
import { Card, Empty, KeyValue } from '@/components/ui';
import { BaserowMeetingsForm } from '@/components/settings/baserow-meetings-form';

/** The meeting form's fields, in the owner's mapping to the Baserow table's. */
const FORM_FIELDS: [FieldKey, string][] = [
  ['recording', 'Recording'],
  ['title', 'Title'],
  ['date', 'Date'],
  ['bookedBy', 'Booked by (when it names someone from Biz Ops: the prospect\'s owner in the CRM)'],
  ['team', 'Our team on the call'],
  ['prospects', 'Prospects'],
  ['products', 'Products'],
  ['outcome', '"Not recorded or in person" (when it is no_recording)'],
];

const STANDS: Record<string, string> = { IMPORTED: 'Added', DUPLICATE: 'Already in Cadence', SKIPPED: 'Skipped' };
const stands = (r: RowLine) => (r.status === 'WAITING' ? (r.problem ? 'Held' : 'Waiting') : STANDS[r.status] ?? r.status);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Rows({ rows, timezone }: { rows: RowLine[]; timezone: string }) {
  return <div className="max-h-[28rem] overflow-auto scroll-thin">
    <table className="table table-tight w-full">
      <thead><tr><th style={{ width: '9%' }}>Baserow row</th><th style={{ width: '24%' }}>Meeting</th><th style={{ width: '13%' }}>Where it stands</th><th>Why</th><th style={{ width: '15%' }}>Last read</th></tr></thead>
      <tbody>{rows.map((r) => <tr key={r.rowId}>
        <td className="text-[12.5px] tabular-nums">{r.rowId}</td>
        <td className="break-words text-[12.5px] text-ink-900">{r.meetingId ? <Link href={`/meetings/${r.meetingId}`} className="font-medium text-ink-900 underline hover:text-brand-700">{r.meetingTitle ?? r.title ?? 'Open the meeting'}</Link> : r.title ?? <Empty />}</td>
        <td className="text-[12.5px]">{stands(r)}</td>
        <td className="break-words text-[12.5px] text-ink-700">{r.reason ?? <Empty />}</td>
        <td className="whitespace-nowrap text-[12px] text-ink-600">{formatInstant(r.lastCheckedAt, timezone)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

/**
 * Settings > Meetings and email > "Meetings from Baserow" (owner, 2 Dec 2026): the switch, the connection, the
 * check of the eight mapped fields, the starting point, and counts. What goes wrong is not shown here: a row Cadence
 * cannot add and a connection that stops become tickets for Biz Ops and admins (owner, 8 Dec 2026). Everything is
 * drawn from Cadence's own tables; Baserow is asked only by "Save and check", "Start from now" and the worker.
 * Status is plain text, with no coloured labels (owner's rule). The token never reaches the browser.
 */
export async function BaserowMeetingsCard({ timezone }: { timezone: string }) {
  const s = (await getSettings()).baserow;
  const o = await baserowOverview(s.tableId);
  const { status, counts } = o;
  const checked = status.fields;
  return <Card title="Meetings from Baserow">
    <div id="baserow" className="space-y-4 p-4 text-[13px]">
      <p className="text-[12.5px] text-ink-600">Cadence reads the Baserow table that the booking workflow fills, every 5 minutes, and adds a meeting once its row has everything the meeting form asks for. A row is made when the meeting is booked and filled in after the post-meeting form, so a row waits until then. A meeting added this way is the same as one added by hand: one with no recording waits for approval, and one Cadence already has is not added twice. Rows that were in the table when this was first turned on are never added. Turned off and on again later, it carries on from the same starting point, so rows that arrived meanwhile are added; press Start from now to leave those out too.</p>
      <BaserowMeetingsForm enabled={s.enabled} baseUrl={s.baseUrl} tableId={s.tableId} tokenSaved={Boolean(s.token)} />
      <div className="border-t border-line pt-4"><KeyValue items={[
        { k: 'Status', v: s.enabled ? 'On' : 'Off' },
        { k: 'Token', v: s.token ? 'Saved' : 'Not saved' },
        { k: 'Starting point', v: s.watermark === null ? 'Not set yet. It is set when this is first turned on.' : `${s.watermark === 0 ? 'The table was empty: every row is read.' : `Rows up to ${s.watermark} are never added. Only rows after it are read.`}${s.turnedOnAt ? '' : ' It is read again when this is first turned on.'}` },
        { k: 'First turned on', v: s.turnedOnAt ? formatInstant(new Date(s.turnedOnAt), timezone) : 'Never' },
        { k: 'Last read', v: status.at ? formatInstant(new Date(status.at), timezone) : 'Not read yet' },
        { k: 'Connection', v: !status.error ? (status.at ? 'Working' : 'Not read yet') : o.tickets.connectionId
          ? <span className="text-ink-900">Not working since {formatInstant(new Date(status.errorSince ?? status.at ?? Date.now()), timezone)}. <Link href={`/tickets/${o.tickets.connectionId}`} className="underline hover:text-brand-700">A ticket is open</Link> for Biz Ops and admins.</span>
          : `The last read did not work. If it lasts ${CONNECTION_GRACE_MS / 60_000} minutes, a ticket opens for Biz Ops and admins.` },
        { k: 'Rows', v: `${plural(counts.imported, 'meeting')} added, ${counts.duplicates} already in Cadence, ${counts.waitingForForm} waiting for the post-meeting form, ${counts.skipped} skipped` },
        { k: 'Held', v: counts.held ? <span className="text-ink-900">{counts.held === 1 ? '1 row needs' : `${counts.held} rows need`} putting right. <Link href="/tickets" className="underline hover:text-brand-700">{plural(o.tickets.rows, 'ticket')} open</Link> for Biz Ops and admins.</span> : 'None. A row Cadence cannot add becomes a ticket for Biz Ops and admins.' },
      ]} /></div>
      <div className="border-t border-line pt-4">
        <h3 className="mb-2 text-[12px] font-medium text-ink-500">Fields in the Baserow table{checked ? `, checked ${formatInstant(new Date(checked.at), timezone)}` : ''}</h3>
        <table className="table table-tight w-full">
          <thead><tr><th>Meeting form</th><th>Baserow field</th><th>In the table</th></tr></thead>
          <tbody>
            {FORM_FIELDS.map(([key, label]) => <tr key={key}>
              <td className="text-[12.5px]">{label}</td>
              <td className="text-[12.5px] text-ink-900">{FIELDS[key]}</td>
              <td className="text-[12.5px]">{!checked ? 'Not checked yet' : checked.missing.includes(FIELDS[key]) ? 'Missing' : 'Found'}</td>
            </tr>)}
          </tbody>
        </table>
        {checked && !checked.rowIdField ? <p className="mt-2 text-[12px] text-ink-600">The table has no &quot;Baserow Id&quot; field (a formula, row_id()), so Cadence reads every row at each pass. With it, only newer rows are read.</p> : null}
      </div>
      {o.done.length ? <div className="border-t border-line pt-4">
        <h3 className="mb-2 text-[12px] font-medium text-ink-500">Latest rows dealt with</h3>
        <Rows rows={o.done} timezone={timezone} />
      </div> : null}
    </div>
  </Card>;
}
