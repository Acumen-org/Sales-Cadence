'use client';

import { ActionForm } from '@/components/action-form';
import { closeTicketAction } from '@/lib/actions/tickets';

/**
 * Closing a Baserow row's ticket by hand (owner, 8 Dec 2026): the row is left out and never added. A row
 * put right closes its own ticket, so this is only for a row that should not become a meeting.
 */
export function LeaveRowOutForm({ ticketId, rowId }: { ticketId: string; rowId: number | null }) {
  const row = rowId ? `Baserow row ${rowId}` : 'this row';
  return (
    <ActionForm
      action={closeTicketAction}
      className="space-y-3 p-4"
      confirm={{ title: `Leave ${row} out?`, effects: [`Cadence will never add ${row} as a meeting.`, 'If the meeting should be in Cadence, add it by hand in Meetings instead: Cadence then links the row to it and closes this ticket itself.'], confirmLabel: 'Leave it out' }}
      onSuccess={(r) => { if (r.redirectTo) window.location.assign(r.redirectTo); }}
    >
      <input type="hidden" name="ticketId" value={ticketId} />
      <p className="text-[12.5px] text-ink-600">Put right what the ticket lists and it closes itself. Close it here only if {row} should never be a meeting.</p>
      <div className="space-y-1.5">
        <label htmlFor={`resolution-${ticketId}`}>Why it should not be a meeting <span className="text-red-700">*</span></label>
        <textarea id={`resolution-${ticketId}`} name="resolution" rows={3} maxLength={1000} required placeholder="A test row; the meeting was moved to next week and has a new row" />
      </div>
      <button type="submit" className="btn-secondary">Leave the row out and close</button>
    </ActionForm>
  );
}
