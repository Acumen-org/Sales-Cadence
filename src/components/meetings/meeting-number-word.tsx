import { Badge } from '@/components/ui';
import { ordinal } from '@/lib/meetings/numbering';

/**
 * A meeting's number with a prospect, in the same words and ink everywhere it is shown (4 Dec 2026).
 * The owner could not see it as grey text, and a coloured pill is not wanted either: a first meeting
 * is green medium type, as "a first meeting" is on the scoreboard, and a later one is dark type.
 */
export function MeetingNumberWord({ n, short, followUp, className }: { n: number; /** "1st meeting" rather than "First meeting", in a row of names. */ short?: boolean; /** "Follow-up · 2nd meeting", where the page is about the one meeting. */ followUp?: boolean; className?: string }) {
  if (n === 1) return <Badge tone="green" className={className}>{short ? '1st meeting' : 'First meeting'}</Badge>;
  return <Badge tone="gray" className={['!text-ink-800', className].filter(Boolean).join(' ')}>{followUp ? `Follow-up · ${ordinal(n)} meeting` : `${ordinal(n)} meeting`}</Badge>;
}
