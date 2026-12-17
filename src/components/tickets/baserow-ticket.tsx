import Link from 'next/link';
import type { Ticket } from '@prisma/client';
import { prisma } from '@/lib/db';
import { formatInstant } from '@/lib/dates';
import { FIELDS, type FieldKey } from '@/lib/baserow/parse';
import { CONNECTION_GRACE_MS, type BaserowTicketDetails } from '@/lib/baserow/tickets';
import { baserowTicketSubject, ticketOutcomeWords } from '@/lib/tickets';
import { PageFrame } from '@/components/page-frame';
import { Badge, Card, Empty, KeyValue, PersonName, RecordHeader } from '@/components/ui';
import { LeaveRowOutForm } from '@/components/tickets/leave-row-out-form';
import type { AiTicketDetails } from '@/lib/ai/tickets';
import type { BellwetherTicketDetails } from '@/lib/sandbox/bellwether-tickets';
import { ASSISTANT_SETTINGS_TAB } from '@/lib/workspace';
import type { MeetingTicketDetails, TeamsDownDetails } from '@/lib/meetings/teams-attendance-tickets';
import { TeamsCloseForm } from '@/components/tickets/teams-close-form';

/**
 * A ticket Cadence raised itself (owner, 8 Dec 2026): a Baserow row it could not add as a meeting, or
 * the Baserow connection that stopped. Laid out like every ticket: what it is about, the facts, who
 * raised it, and closing it. Each thing wrong is listed with where to put it right.
 */

/** The row's cells in the order of the meeting form. */
const ROW_FIELDS: FieldKey[] = ['title', 'date', 'bookedBy', 'team', 'prospects', 'products', 'outcome', 'recording'];
const isLink = (v: string) => /^https?:\/\/\S+$/i.test(v);

export async function BaserowTicketView({ ticket, worker, admin, timezone }: { ticket: Ticket & { resolvedBy: { name: string } | null }; worker: boolean; admin: boolean; timezone: string }) {
  const d = (ticket.details ?? {}) as Partial<BaserowTicketDetails>;
  const ai = (ticket.details ?? {}) as Partial<AiTicketDetails>;
  const bw = (ticket.details ?? {}) as Partial<BellwetherTicketDetails>;
  const teams = (ticket.details ?? {}) as Partial<Omit<MeetingTicketDetails, 'scope'>> & Partial<Omit<TeamsDownDetails, 'scope'>> & { scope?: MeetingTicketDetails['scope'] | TeamsDownDetails['scope'] };
  const raiser = ticket.kind === 'BELLWETHER' ? 'Bellwether' : 'Cadence';
  const { name, firm } = baserowTicketSubject(ticket.kind, ticket.details);
  const row = ticket.kind === 'BASEROW_ROW' ? await prisma.baserowMeetingRow.findUnique({ where: { ticketId: ticket.id }, select: { lastCheckedAt: true, status: true } }) : null;
  const closedBy = ticket.resolvedBy?.name ?? raiser;
  const when = (iso: string | null | undefined) => (iso ? formatInstant(new Date(iso), timezone) : null);

  const facts = d.scope === 'row' ? (
    <Card title={ticket.open ? 'What needs putting right' : 'What was wrong'}>
      <ol className="divide-y divide-line">
        {(d.problems ?? []).map((p, i) => <li key={i} className="space-y-1 p-4 text-[13px]">
          <p className="font-semibold text-ink-900">{i + 1}. {p.text}</p>
          <p className="text-ink-700"><span className="text-ink-500">Where to put it right: </span>{p.fix}</p>
        </li>)}
      </ol>
      {ticket.open ? <p className="border-t border-line p-4 text-[12.5px] text-ink-600">Cadence reads the row again every 5 minutes. Once the meeting is added, or Cadence finds it has it already, this ticket closes itself. If this row should never be a meeting, close the ticket and the row is left out.</p> : null}
    </Card>
  ) : d.scope === 'connection' ? (
    <Card title={ticket.open ? 'What is wrong' : 'What was wrong'}>
      <div className="space-y-1 p-4 text-[13px]">
        <p className="font-semibold text-ink-900">{d.error}</p>
        <p className="text-ink-700"><span className="text-ink-500">Who puts it right: </span>{d.fix}</p>
      </div>
      {ticket.open ? <p className="border-t border-line p-4 text-[12.5px] text-ink-600">No meetings from Baserow come into Cadence until this is put right. Cadence tries every 5 minutes, and this ticket closes itself at the first read that works. Rows booked meanwhile are not lost: they are read then.</p> : null}
    </Card>
  ) : ai.scope === 'ai' ? (
    <Card title={ticket.open ? 'What is wrong' : 'What was wrong'}>
      <div className="space-y-1 p-4 text-[13px]">
        <p className="font-semibold text-ink-900">{ai.error}</p>
        <p className="text-ink-700"><span className="text-ink-500">Who puts it right: </span>{ai.fix}</p>
        {ai.lastFile ? <p className="text-ink-700"><span className="text-ink-500">Last file it failed on: </span>{ai.lastFile}{ai.failures && ai.failures > 1 ? ` (${ai.failures} failures since ${when(ai.since)})` : ''}</p> : null}
      </div>
      {ticket.open ? <p className="border-t border-line p-4 text-[12.5px] text-ink-600">People importing contacts are told Cadence AI could not read their file. This ticket closes itself the next time a file is read, or when an admin changes Cadence AI in Settings.</p> : null}
    </Card>
  ) : bw.scope === 'bellwether' ? (
    <Card title={ticket.open ? 'What is wrong' : 'What was wrong'}>
      <div className="space-y-1 p-4 text-[13px]">
        <p className="font-semibold text-ink-900">{bw.what}</p>
        <p className="text-ink-700"><span className="text-ink-500">Who puts it right: </span>{bw.who === 'nobody' ? 'Bellwether, by itself' : bw.who}</p>
        {bw.where?.startsWith('https://') ? <p className="text-ink-700"><span className="text-ink-500">Where: </span><a href={bw.where} target="_blank" rel="noreferrer" className="break-all text-brand-700 hover:underline">{bw.where}</a></p> : bw.where ? <p className="text-ink-700"><span className="text-ink-500">Where in Bellwether: </span>{bw.where}</p> : null}
      </div>
      {ticket.open ? <p className="border-t border-line p-4 text-[12.5px] text-ink-600">Bellwether keeps trying by itself and closes this ticket once the problem clears.</p> : null}
    </Card>
  ) : teams.scope === 'teams' ? (
    <>
      <Card title={ticket.open ? 'What is wrong' : 'What was wrong'}>
        <div className="space-y-1 p-4 text-[13px]">
          <p className="font-semibold text-ink-900">Who was there could not be filled in from the Teams attendance list.</p>
          <p className="text-ink-700">{teams.problem}</p>
        </div>
      </Card>
      <Card title="What Cadence tried first">
        <ul className="list-disc space-y-1 py-4 pl-9 pr-4 text-[13px] text-ink-700">{(teams.tried ?? []).map((line, i) => <li key={i}>{line}</li>)}</ul>
      </Card>
      <Card title="What to do">
        <p className="p-4 text-[13px] text-ink-700">{teams.fix}</p>
        {ticket.open ? <p className="border-t border-line p-4 text-[12.5px] text-ink-600">Cadence keeps asking Teams every day until thirty days after the meeting. This ticket closes itself when the list is added, also after you press Check Teams attendance on the meeting.</p> : null}
      </Card>
    </>
  ) : teams.scope === 'teams-connection' ? (
    <Card title={ticket.open ? 'What is wrong' : 'What was wrong'}>
      <div className="space-y-1 p-4 text-[13px]">
        <p className="font-semibold text-ink-900">{teams.problem}</p>
        <p className="text-ink-700"><span className="text-ink-500">Who puts it right: </span>{teams.fix}</p>
      </div>
      {ticket.open ? <p className="border-t border-line p-4 text-[12.5px] text-ink-600">No meeting gets Who was there from Teams until this is put right. Nothing is lost: the meetings that waited are filled in once Microsoft answers again, and this ticket closes itself.</p> : null}
    </Card>
  ) : <Card title="What it is about"><p className="p-4 text-[13px] text-ink-700">{ticket.note ?? <Empty />}</p></Card>;

  return (
    <PageFrame className="space-y-3 px-6 pb-8 pt-2">
      <RecordHeader
        name={name}
        sub={`${ticket.kind === 'BASEROW_ROW' ? 'Meeting from Baserow' : ticket.kind === 'AI_IMPORT' ? 'Importing contacts' : ticket.kind === 'BELLWETHER' ? 'Bellwether' : ticket.kind === 'TEAMS_ATTENDANCE' ? 'Teams attendance' : 'Baserow connection'} · ${firm}`}
        shape="circle"
        badges={<Badge tone={ticket.open ? 'amber' : 'green'}>{ticket.open ? 'Open' : 'Closed'}</Badge>}
        actions={<>
          {ticket.meetingId ? <Link href={`/meetings/${ticket.meetingId}`} className="btn-secondary btn-sm">Open the meeting</Link> : null}
          {ticket.kind === 'TEAMS_ATTENDANCE' ? (admin && teams.scope === 'teams-connection' ? <Link href="/settings?tab=signin" className="btn-ghost btn-sm">Sign-in settings</Link> : null) : ticket.kind === 'BELLWETHER' ? (bw.where?.startsWith('https://') ? <a href={bw.where} target="_blank" rel="noreferrer" className="btn-secondary btn-sm">Open in Bellwether</a> : null) : admin ? ticket.kind === 'AI_IMPORT' ? <Link href={`/settings?tab=${ASSISTANT_SETTINGS_TAB}`} className="btn-ghost btn-sm">Cadence AI settings</Link> : <Link href="/settings?tab=meetings#baserow" className="btn-ghost btn-sm">Baserow settings</Link> : null}
          {worker ? <Link href="/tickets" className="btn-ghost btn-sm">All tickets</Link> : null}
        </>}
      />
      <div className="grid items-start gap-3 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-3">
          {facts}
          {d.scope === 'row' ? (
            <Card title="The row in Baserow">
              <div className="p-4"><KeyValue items={[
                { k: 'Baserow row', v: String(d.rowId) },
                ...ROW_FIELDS.map((key) => {
                  const v = d.cells?.[key] ?? '';
                  return { k: FIELDS[key], v: !v ? <Empty /> : isLink(v) ? <a href={v} target="_blank" rel="noreferrer" className="break-all text-brand-700 hover:underline">{v}</a> : <span className="whitespace-pre-wrap break-words">{v}</span> };
                }),
              ]} /></div>
            </Card>
          ) : null}
        </div>
        <aside className="space-y-3">
          <Card title="Raised">
            <div className="p-4"><KeyValue items={[
              { k: 'By', v: `${raiser}, ${formatInstant(ticket.createdAt, timezone)}` },
              ...(bw.scope === 'bellwether' ? [{ k: 'Problem since', v: when(bw.since) ?? <Empty /> }, { k: 'Reported', v: bw.raises && bw.raises > 1 ? `${bw.raises} times` : 'Once' }] : []),
              ...(d.scope === 'row' ? [{ k: 'Held since', v: when(d.heldSince) ?? <Empty /> }, { k: 'Last read', v: row ? formatInstant(row.lastCheckedAt, timezone) : <Empty /> }] : []),
              ...(d.scope === 'connection' ? [{ k: 'Not working since', v: when(d.since) ?? <Empty /> }, { k: 'Raised after', v: `${CONNECTION_GRACE_MS / 60_000} minutes of failed reads` }] : []),
              ...(teams.scope === 'teams' ? [{ k: 'Meeting', v: teams.day ? `${teams.title ?? 'A meeting'}, ${teams.day}` : teams.title ?? <Empty /> }, { k: 'Booked by', v: teams.bookedBy ?? <Empty /> }, { k: 'First failed', v: when(teams.since) ?? <Empty /> }, { k: 'Tries', v: String(teams.tries ?? 1) }] : []),
              ...(teams.scope === 'teams-connection' ? [{ k: 'Not working since', v: when(teams.since) ?? <Empty /> }] : []),
            ]} /></div>
          </Card>
          {ticket.open ? (
            ticket.kind === 'BASEROW_ROW' && worker ? (
              <Card title="Close the ticket"><LeaveRowOutForm ticketId={ticket.id} rowId={d.scope === 'row' ? d.rowId ?? null : null} /></Card>
            ) : ticket.kind === 'TEAMS_ATTENDANCE' && teams.scope === 'teams' && worker ? (
              <Card title="Close the ticket"><TeamsCloseForm ticketId={ticket.id} /></Card>
            ) : (
              <Card title="Open"><p className="p-4 text-[13px] text-ink-600">{ticket.kind === 'TEAMS_ATTENDANCE' ? (teams.scope === 'teams' ? 'This ticket closes itself once the Teams attendance list is added to the meeting.' : 'This ticket closes itself once Microsoft gives Cadence Teams attendance lists again.') : ticket.kind === 'BELLWETHER' ? 'This ticket closes itself once Bellwether reports the problem has cleared.' : ticket.kind === 'BASEROW_CONNECTION' ? 'This ticket closes itself once Cadence reads the Baserow table again.' : ticket.kind === 'AI_IMPORT' ? 'This ticket closes itself once Cadence AI reads a file again, or when an admin changes Cadence AI in Settings.' : 'Biz Ops put it right; the ticket closes itself once the meeting is added.'}</p></Card>
            )
          ) : (
            <Card title="Closed">
              <div className="p-4"><KeyValue items={[
                { k: 'By', v: ticket.resolvedBy?.name ? <PersonName name={closedBy}>{`${closedBy}${ticket.resolvedAt ? `, ${formatInstant(ticket.resolvedAt, timezone)}` : ''}`}</PersonName> : `${raiser}${ticket.resolvedAt ? `, ${formatInstant(ticket.resolvedAt, timezone)}` : ''}` },
                { k: 'Result', v: ticketOutcomeWords(ticket.outcome) ?? <Empty /> },
                { k: ticket.resolvedBy ? 'What they found' : 'What happened', v: ticket.resolution ?? <Empty /> },
              ]} /></div>
            </Card>
          )}
        </aside>
      </div>
    </PageFrame>
  );
}
