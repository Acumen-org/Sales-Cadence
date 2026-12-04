'use client';

import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { callHref, opensDialpad } from '@/lib/calls';
import { recordCallIntentAction } from '@/lib/actions/call-forms';
import { IconPhone } from '@/components/icons';
import { InfoTip } from '@/components/info-tip';
import { useConfirm } from '@/components/confirm-dialog';
import { FORM_FIRST, OPEN_FORM_EVENT } from '@/lib/calls/words';
import type { ActionResult } from '@/lib/actions/users';
import { useRouter } from 'next/navigation';

type Props = {
  phone: string;
  /** The dialpad address with {phone}; blank means tel:. */
  template: string | null;
  taskId?: string | null;
  nextActionId?: string | null;
  personId?: string | null;
  sandboxContactId?: string | null;
  /** Why Cadence will not open the dialpad now (a form waiting, an opt-out). */
  blocked?: string | null;
  /** A warning asked once before the dialpad opens. */
  warning?: string | null;
  className?: string;
  label?: string;
  /** The accessible name, when the visible label does not say who is called (N105): "Call Jane Doe". */
  ariaLabel?: string;
  /**
   * An unclaimed cold contact: the click claims it first ("Claim and call", PLAN 4.0, B149). A claim
   * someone else won stops the call and says who.
   */
  claim?: { action: (fd: FormData) => Promise<ActionResult>; payload: Record<string, string> } | null;
  /**
   * In a row of buttons (the Tasks panel): why Call is off goes on its own line under the whole row, so
   * the buttons stay in one line. The row must wrap, and hold this button directly.
   */
  noteOwnLine?: boolean;
};

/**
 * Why a call cannot be made, kept short (owner, 4 Dec 2026: the calling-hours note was too long): its first
 * sentence shows, and the rest (the hours, how the time zone was found) is behind an i beside it.
 */
export function BlockedNote({ text, ownLine = false, fix = null }: { text: string; ownLine?: boolean; fix?: ReactNode }) {
  const split = /^(.+?[.!?])\s+(\S[\s\S]*)$/.exec(text);
  const lead = split ? split[1] : text;
  const more = split ? split[2] : null;
  return <span className={clsx('text-[12.5px] leading-5 text-ink-600', ownLine ? 'order-last basis-full' : 'max-w-xs')}>
    {lead}{more ? <InfoTip title={/^Too (late|early) to call/.test(lead) ? 'Calling hours' : lead.replace(/[.!?]$/, '')}>{more}</InfoTip> : null}{fix}
  </span>;
}

/**
 * The one Call button: it opens the hosted dialpad with the number, as Call always has, and tells
 * Cadence which task or contact the call is for, so the call read back from Twilio lands there.
 * What was true when the page was drawn may not be at the click (a form came due, the contact was
 * opted out), so the server checks again first (N008). The dialpad's tab opens
 * at the click, to keep the browser's permission, and closes again when the server says no.
 */
export function CallButton({ phone, template, taskId, nextActionId, personId, sandboxContactId, blocked, warning, className = 'btn-primary', label: given, ariaLabel, claim = null, noteOwnLine = false }: Props) {
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, dialog] = useConfirm();
  const router = useRouter();
  const label = given ?? (claim ? 'Claim and call' : 'Call');
  // B089: why Call is off shows as text under it, with the fix when there is one; a waiting form reads "Form first".
  if (blocked) {
    const formFirst = blocked.startsWith(FORM_FIRST);
    const button = <button type="button" className={clsx(className, 'cursor-not-allowed opacity-60')} disabled aria-label={`${label}: ${blocked}`}><IconPhone size={15} />{formFirst ? 'Form first' : label}</button>;
    const note = <BlockedNote text={blocked} ownLine={noteOwnLine} fix={formFirst ? <> <button type="button" className="text-brand-700 underline" onClick={() => window.dispatchEvent(new Event(OPEN_FORM_EVENT))}>Fill it in</button></> : null} />;
    return noteOwnLine ? <>{button}{note}</> : <span className="inline-flex flex-col items-start gap-1">{button}{note}</span>;
  }
  const dialpad = opensDialpad(template);
  const href = callHref(phone, template);
  const open = (tab: Window | null) => { if (tab) tab.location.href = href; else window.location.href = href; };
  // M05: a button, not a link holding the number, so a middle click or "open in new tab" cannot reach
  // the dialpad without the server's check.
  return <span className="inline-flex flex-col items-start gap-1">
    <button
      type="button"
      className={clsx(className, busy && 'pointer-events-none opacity-70')}
      aria-busy={busy}
      aria-label={ariaLabel}
      onClick={async () => {
        if (warning && !(await ask({ title: 'Call anyway?', body: warning, confirmLabel: 'Call' }))) return;
        const tab = dialpad ? window.open('about:blank', '_blank') : null;
        // M50: the dialpad page cannot reach back into Cadence's tab.
        if (tab) tab.opener = null;
        setBusy(true);
        setRefused(null);
        const input = { phone, taskId, nextActionId, personId, sandboxContactId };
        void (async () => {
          try {
            if (claim) {
              const fd = new FormData();
              for (const [k, v] of Object.entries(claim.payload)) fd.set(k, v);
              const claimed = await claim.action(fd);
              if (!claimed.ok) { tab?.close(); setRefused(claimed.error); router.refresh(); return; }
            }
            // A warning the page already asked about is not asked twice.
            let r = await recordCallIntentAction({ ...input, confirmed: Boolean(warning) });
            // A question asked once (a number marked wrong).
            if (r.ok && (r.data as { confirm?: boolean } | undefined)?.confirm) {
              if (!(await ask({ title: 'Call anyway?', body: r.message ?? '', confirmLabel: 'Call' }))) { tab?.close(); return; }
              r = await recordCallIntentAction({ ...input, confirmed: true });
            }
            if (!r.ok) { tab?.close(); setRefused(r.error); return; }
            open(tab);
            if (claim) router.refresh();
          } catch {
            tab?.close();
            setRefused('Cadence could not check this call. Try again.');
          } finally {
            setBusy(false);
          }
        })();
      }}
    ><IconPhone size={15} />{label}</button>
    {refused ? <span role="alert" className="max-w-xs text-[12px] text-red-700">{refused}</span> : null}
    {dialog}
  </span>;
}
