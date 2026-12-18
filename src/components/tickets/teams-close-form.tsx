'use client';

import { ActionForm } from '@/components/action-form';
import { closeTicketAction } from '@/lib/actions/tickets';

/**
 * Closing a meeting's Teams attendance ticket by hand (17 Dec 2026): once Who was there is put right on
 * the meeting by hand, or the meeting should not have it. A list that arrives later closes it by itself.
 */
export function TeamsCloseForm({ ticketId }: { ticketId: string }) {
  return (
    <ActionForm action={closeTicketAction} className="space-y-3 p-4" onSuccess={(r) => { if (r.redirectTo) window.location.assign(r.redirectTo); }}>
      <input type="hidden" name="ticketId" value={ticketId} />
      <p className="text-[12.5px] text-ink-600">Close it once Who was there is right on the meeting. Cadence will not raise it again for this recording.</p>
      <div className="space-y-1.5">
        <label htmlFor={`resolution-${ticketId}`}>What you did <span className="text-red-700">*</span></label>
        <textarea id={`resolution-${ticketId}`} name="resolution" rows={3} maxLength={1000} required placeholder="Added the two prospects by hand from the booking email" />
      </div>
      <button type="submit" className="btn-secondary">Close ticket</button>
    </ActionForm>
  );
}
