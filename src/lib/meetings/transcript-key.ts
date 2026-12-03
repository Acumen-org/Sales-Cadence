import { createHash } from 'node:crypto';

/**
 * S18: which transcript an edit form was opened on, as a short fingerprint the form sends back, so a
 * save can tell "left as it was" from "changed" without sending the transcript twice. Line endings
 * do not count: a browser posts a form's text with CRLF whatever it was given.
 */
export function transcriptKey(text: string | null | undefined): string {
  return createHash('sha256').update((text ?? '').replace(/\r\n?/g, '\n').trim()).digest('hex').slice(0, 32);
}
