'use client';

import { useState } from 'react';
import { ActionForm, ActionButton } from '@/components/action-form';
import { closeTicketAction, raiseOptOutTicketAction, undoDoNotContactAction } from '@/lib/actions/tickets';

/**
 * Biz Ops close an opt-out ticket with what they found (D4). Ticking "Lift the opt-out" makes the person
 * contactable again: only that opt-out's own suppression goes, their next step comes back, and it is logged.
 */
export function CloseTicketForm({ ticketId, name, mayLift }: { ticketId: string; name: string; mayLift: boolean }) {
  const [lift, setLift] = useState(false);
  return (
    <ActionForm
      action={closeTicketAction}
      className="space-y-3 p-4"
      confirm={lift ? { title: `Lift ${name}'s opt-out?`, effects: [`Cadence may contact ${name} again.`, 'Only this opt-out\'s own suppression goes; any other Do not contact stays.', 'Their next step comes back if they had one. Campaigns do not restart.', 'Bellwether is told the opt-out was lifted.'], confirmLabel: 'Lift and close' } : undefined}
      onSuccess={(r) => { if (r.redirectTo) window.location.assign(r.redirectTo); }}
    >
      <input type="hidden" name="ticketId" value={ticketId} />
      <div className="space-y-1.5">
        <label htmlFor={`resolution-${ticketId}`}>What you found <span className="text-red-700">*</span></label>
        <textarea id={`resolution-${ticketId}`} name="resolution" rows={3} maxLength={1000} required />
      </div>
      {mayLift ? <label className="flex items-start gap-2 text-[13px] text-ink-800"><input type="checkbox" name="lift" value="1" checked={lift} onChange={(e) => setLift(e.target.checked)} className="mt-0.5" /><span>Lift the opt-out: it was a mistake</span></label> : <p className="text-[12.5px] text-ink-600">This opt-out was lifted already, or is no longer one from the form.</p>}
      <button type="submit" className="btn-primary">{lift ? 'Lift and close' : 'Close ticket'}</button>
    </ActionForm>
  );
}

/**
 * On a person opted out by the post-call form: anyone may ask "Think this is wrong?" (a ticket for Biz
 * Ops, with what they know); an admin may undo it at once, with no reason (D4). `undo` is what the
 * undo's confirm says, given to admins only.
 */
type OptOutSubject = { personId?: string; sandboxContactId?: string };
const payloadOf = (s: OptOutSubject): Record<string, string> => (s.personId ? { personId: s.personId } : { sandboxContactId: s.sandboxContactId ?? '' });

export function FormOptOutControls({ subject, name, undo, ticket }: { subject: OptOutSubject; name: string; undo: string[] | null; ticket: string | null }) {
  const payload = payloadOf(subject);
  return <span className="flex flex-wrap items-center gap-2">
    {ticket ? <span className="text-[12.5px]">{ticket}</span> : <ActionButton action={raiseOptOutTicketAction} payload={payload} className="btn-secondary btn-sm" refresh confirm={{ title: 'Think this opt-out is wrong?', body: `Biz Ops look into it and answer on the ticket. Until then ${name} stays Do not contact.`, confirmLabel: 'Raise it', reason: { label: 'What you know', required: true, placeholder: 'I picked the wrong outcome: she booked a meeting' } }}>Think this is wrong?</ActionButton>}
    {undo ? <UndoDoNotContact subject={subject} name={name} effects={undo} /> : null}
  </span>;
}

/** An admin's button on anyone Cadence holds as Do not contact, whatever set it; the confirm says what comes back and who else asked. */
export function UndoDoNotContact({ subject, name, effects }: { subject: OptOutSubject; name: string; effects: string[] }) {
  return <ActionButton action={undoDoNotContactAction} payload={payloadOf(subject)} className="btn-secondary btn-sm" refresh flash confirm={{ title: `Allow contact with ${name} again?`, effects, confirmLabel: 'Allow contact again' }}>Allow contact again</ActionButton>;
}
