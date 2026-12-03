/**
 * Mail a machine sent to many people: newsletters, product notifications, receipts, no-reply
 * senders (owner, 13 Nov 2026: these made "Reply to their email" tasks). Never an answer to us,
 * whoever it came from. An out-of-office is `isAutomaticReply`'s; this is the rest.
 */
const SENDER = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|notifications?|notify|alerts?|news(letters?)?|marketing|mailer|mailer-daemon|postmaster|bounces?|updates?|digest|announce(ments)?|promo(tions)?|offers?|deals|events?|webinars?|community|automated|system|account(s)?|billing|receipts?|invoices?|security|verify|confirmation|confirm)([-_.+].*)?@/i;
/** Bulk senders' own domains, and the subdomains firms use for them ("mail.", "news.", "email."...). */
const BULK_DOMAIN = /(^|\.)(mailchimp|mcsv|mcdlv|list-manage|sendgrid|sendinblue|brevo|hubspot(email)?|hs-?send|mailgun|mandrill|mandrillapp|amazonses|sparkpost(mail)?|postmarkapp|constantcontact|campaign-?monitor|createsend|klaviyo|mailjet|memberclicks(-mail)?|exacttarget|marketo|mktomail|pardot|intercom(-mail)?|customeriomail|substack|beehiiv|convertkit|ccsend)\./i;
const BULK_SUBDOMAIN = /@(e|em|email|mail|mailer|mailing|news|newsletter|info|updates?|marketing|notify|notifications?|go|engage|reply)\.[a-z0-9-]+\.[a-z.]+$/i;
const BULK_TEXT = /\bunsubscribe\b|manage (your )?(email )?(preferences|subscription)|view (this email )?in (your )?browser|you('re| are) receiving this (email|message)|opt[- ]out of (these|future) emails|update your (email )?preferences/i;

/**
 * A help desk's own acknowledgement (owner's list, 2 Dec 2026: "Case # CAS-3032133 Has Been Created"):
 * a case, ticket or request that "has been created/received/opened", or a subject carrying a bracketed
 * ticket reference. A person answering us does not write these. The phrase is only read in a subject
 * that is not itself a reply ("RE: ..."), so an answer that quotes our own subject is never caught.
 */
const DESK_PHRASE = /\b(case|ticket|request|incident|inquiry|enquiry)\b[^\n]{0,60}\b(has been|was)\s+(created|received|opened|logged|submitted|registered)\b|\bwe(?:'ve| have)? received your (request|message|email|inquiry|enquiry|case|ticket)\b/i;
const DESK_REFERENCE = /\[(ticket|case|request)\s*#?\s*[\w-]+\]/i;

export function isAutomatedMail(m: { from?: string | null; subject?: string | null; text?: string | null }): boolean {
  // Cadence files a reply's subject as "Reply: <subject>"; that prefix is ours, not theirs.
  const subject = (m.subject ?? '').replace(/^(reply|auto-reply):\s*/i, '');
  if (DESK_REFERENCE.test(subject) || (!/^\s*(re|fw|fwd)\s*:/i.test(subject) && DESK_PHRASE.test(subject))) return true;
  const from = (m.from ?? '').trim().toLowerCase();
  if (from && (SENDER.test(from) || BULK_SUBDOMAIN.test(from) || BULK_DOMAIN.test(from.split('@')[1] ?? ''))) return true;
  return BULK_TEXT.test(m.text ?? '');
}
