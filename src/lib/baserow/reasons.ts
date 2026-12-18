/*
 * Every reason a Baserow row can be given, in one place, so the ticket, the bell, Settings, the tests and
 * the notes say the same words. A row held for several things lists them all, joined with "; ". Since
 * 8 Dec 2026 (owner: "they should be converted into tickets automatically for biz ops/admin") a held
 * reason is a Problem: what is wrong, and where to put it right, for the ticket Biz Ops work.
 */

const list = (names: string[]) => names.join(', ');
/** The link as Cadence read it, with its length, so a link cut short shows (9 Dec 2026: links arrived cut at 150 characters). */
const linkWords = (link: string) => `Recording Link as Cadence read it (${link.length} characters): ${link}`;
/** A person as the reason names them: "Kurtis Freeman (kurtis.freeman@schwab.com)". */
export const personWords = (p: { name: string; email: string | null }) => (p.email ? (p.name ? `${p.name} (${p.email})` : p.email) : `"${p.name}"`);

export const REASONS = {
  // Not a problem: the row is simply not ready, or never will be.
  formNotIn: 'Post-meeting form not in yet',
  didNotHappen: 'Did not happen',
  beforeStart: 'Set aside when "Start from now" was pressed',
  merged: (added: string[]) => `Cadence already had this meeting; added to it from this row: ${added.join('; ')}`,
  deletedWithMeeting: 'Deleted in Baserow, so the meeting made from it was deleted in Cadence and the CRM',
  deleted: 'Deleted in Baserow',
  deletedMeetingKept: (heir: number) => `Deleted in Baserow. Its meeting stays: Baserow row ${heir}, sent for the same meeting, is still there`,
  expired: (last: string | null) => `Waited 30 days without becoming ready${last ? `. Last reason: ${last}` : ''}`,
  leftOut: (who: string, note: string) => `Left out by ${who} when closing its ticket: ${note}`,

  // Held: something on the row needs putting right in Baserow, the CRM or Cadence.
  unknownOutcome: (value: string) => `Meeting Outcome "${value}" is not one Cadence knows (recording_available, no_recording, did_not_happen)`,
  noTitle: 'Meeting Subject is empty',
  noDate: 'Meeting Date is empty',
  badDate: (value: string) => `Meeting Date "${value}" is not a date Cadence can read`,
  meetingAhead: (day: string) => `Meeting Date is ${day}, which has not come yet, but the post-meeting form is in`,
  noBooker: 'Booked By is empty',
  bookerUnknown: (value: string) => `Booked By "${value}" is not an active Cadence user`,
  bookerAmbiguous: (value: string, names: string[]) => `Booked By "${value}" fits more than one Cadence user (${list(names)})`,
  bookerNoOwner: (name: string, role: string) => `Booked By is ${name}, who is ${role}, so the booker is the prospect's owner in the CRM, and no prospect here has an owner there who is a Junior FO, Senior FO, Sales Leader or Pod Manager`,
  bookerOwnersDiffer: (name: string, role: string, owners: string[]) => `Booked By is ${name}, who is ${role}, so the booker is the prospect's owner in the CRM, and the prospects here have different owners there (${list(owners)})`,
  noTeam: 'Our Team in a Call is empty',
  teamUnknown: (names: string[]) => `Nobody in Our Team in a Call (${list(names)}) is an active Cadence user`,
  noProspects: 'External Attendee is empty',
  prospectNoEmail: (who: string) => `${who} in External Attendee has no email address`,
  prospectNotInCrm: (who: string) => `${who} is not in the CRM`,
  prospectTwice: (who: string, count: number) => `${who} is in the CRM ${count} times: merge the records there`,
  prospectInternal: (who: string) => `${who} is on our team or at one of our own companies, not a prospect`,
  noProduct: 'Product is empty',
  productUnknown: (value: string) => `Product "${value}" is not one of PHH, Acubooth, Glynac`,
  noRecording: 'Recording Link is empty',
  notRecording: 'Recording Link is not a meeting recording Cadence takes (a join link, a page, or a file)',
  microsoftNotSetUp: 'Recording Link is a Teams recap link, and Microsoft sign-in is not set up in Cadence, so Microsoft cannot be asked for the recording',
  microsoftNoToken: (why: string) => `Recording Link is a Teams recap link, and Microsoft gave Cadence no token to ask for the recording: ${why}`,
  microsoftNoPermission: 'Recording Link is a Teams recap link, and the Microsoft app may not read files (it needs Files.Read.All, and nothing wider), so Microsoft cannot be asked for the recording',
  microsoftRefused: (why: string) => `Microsoft refused Cadence the recording behind the Teams recap link: ${why}`,
  microsoftGone: (why: string, link: string) => `Microsoft found no recording under the Teams recap link (Microsoft's answer: ${why}). ${linkWords(link)}`,
  linkNotFound: (why: string, link: string) => `Microsoft found no recording at Recording Link (Microsoft's answer: ${why}). ${linkWords(link)}`,
  recordingOtherDay: (name: string, made: string, day: string) => `The recording behind Recording Link ("${name}") was made on ${made}, but Meeting Date is ${day}: it looks like another meeting's recording`,
  recordingTaken: (title: string, day: string) => `Recording Link is the recording of another meeting in Cadence, "${title}" on ${day}, which has other prospects`,
  notSaved: (why: string) => `Cadence would not save it: ${why}`,

  // Held, but nobody is rung and no ticket is opened: it clears by itself.
  microsoftBusy: 'Microsoft could not be asked for the recording just now; it is asked again at the next pass',

  // Already in Cadence: linked to that meeting, no second one made.
  duplicateRecording: 'Cadence already has a meeting with this recording',
  duplicateDay: 'Cadence already has a meeting with these prospects on this day',
  duplicateDeclined: 'A meeting with these prospects on this day was declined in Cadence; it is not added again',
} as const;

/** The booker route that always works: the same-day check links the row to a meeting added by hand. */
const ADD_BY_HAND = 'Or add the meeting by hand in Meetings and choose who booked it there: Cadence then links this row to it and closes this ticket.';

/** Where each held reason is put right, in the words Biz Ops use. */
export const FIXES = {
  unknownOutcome: 'In Baserow, set Meeting Outcome to recording_available, no_recording or did_not_happen.',
  noTitle: 'In Baserow, fill in Meeting Subject.',
  noDate: 'In Baserow, fill in Meeting Date.',
  badDate: 'In Baserow, write Meeting Date as a date, such as "Monday, December 7, 2026" or 2026-12-07.',
  meetingAhead: 'If the meeting has not happened yet, clear Meeting Outcome in Baserow so the row waits for the real post-meeting form. If it has, correct Meeting Date to the day it took place. Once the day has come and nothing else is wrong, Cadence adds it and closes this ticket.',
  noBooker: `In Baserow, fill in Booked By with the username of who booked it (the part of their email before the @). ${ADD_BY_HAND}`,
  bookerUnknown: `In Baserow, correct Booked By to a Cadence user's username (the part of their email before the @), or have an admin add them in Settings > Users. ${ADD_BY_HAND}`,
  bookerAmbiguous: `In Baserow, write Booked By as the username (the part of the email before the @), which only one person has. ${ADD_BY_HAND}`,
  bookerNoOwner: `In the CRM, set the prospect's owner to the FO who booked the meeting: Cadence credits the owner. ${ADD_BY_HAND}`,
  bookerOwnersDiffer: `In the CRM, give the prospects the same owner (the FO who booked it), or in Baserow put that FO's username in Booked By. ${ADD_BY_HAND}`,
  noTeam: 'In Baserow, fill in Our Team in a Call with the names of the colleagues on the call.',
  teamUnknown: 'In Baserow, write at least one colleague in Our Team in a Call by their full name as Cadence knows them, or have an admin add them in Settings > Users.',
  noProspects: 'In Baserow, fill in External Attendee, each person with their email.',
  prospectNoEmail: 'In Baserow, add their email next to their name in External Attendee.',
  prospectNotInCrm: 'Add them to the CRM with this email, or correct the email in External Attendee in Baserow.',
  prospectTwice: 'In the CRM, merge their records into one.',
  prospectInternal: 'In Baserow, take them out of External Attendee: colleagues go in Our Team in a Call.',
  noProduct: 'In Baserow, fill in Product: PHH, Acubooth or Glynac.',
  productUnknown: 'In Baserow, set Product to PHH, Acubooth or Glynac.',
  noRecording: 'In Baserow, paste the recording\'s link in Recording Link, or set Meeting Outcome to no_recording if it was not recorded.',
  notRecording: 'In Baserow, replace Recording Link with the recording itself (the Teams recap link, a SharePoint or OneDrive link to the file, a Zoom cloud recording link or a Google Drive file), or set Meeting Outcome to no_recording if it was not recorded.',
  microsoftNotSetUp: 'An admin sets up Microsoft sign-in in Settings > Sign-in. Or, in Baserow, paste a SharePoint or OneDrive link to the recording in Recording Link.',
  microsoftNoToken: 'An admin checks the Microsoft app\'s client secret in Settings > Sign-in: it may have expired.',
  microsoftNoPermission: 'An admin grants the Microsoft app Files.Read.All (an application permission) in Microsoft Entra, with admin consent.',
  microsoftRefused: 'Check the recording is still in the organiser\'s OneDrive. Or, in Baserow, paste a SharePoint or OneDrive link to the recording in Recording Link.',
  linkNotFound: "Open the link. If it plays, the link lost part of itself when it was put in Baserow: copy the recording's address again (open the recording in the browser and copy the address) and paste it whole in Recording Link. If it does not play, the recording was deleted or has expired: set Meeting Outcome to no_recording.",
  microsoftGone: "Open the link. If it plays, the recording is kept where Cadence cannot read it (a meeting another company organised) or the link lost part of itself when copied: in Baserow, put the recording's SharePoint or OneDrive address in Recording Link (open the recording in the browser and copy the address). If it does not play, the recording was deleted or has expired: set Meeting Outcome to no_recording.",
  recordingOtherDay: "In Baserow, put this meeting's own recording in Recording Link, or correct Meeting Date. If it was not recorded, set Meeting Outcome to no_recording.",
  recordingTaken: "In Baserow, put this meeting's own recording in Recording Link, or set Meeting Outcome to no_recording if it was not recorded. If it is the other meeting that has the wrong recording, change it on that meeting in Cadence. If both are the same meeting, add these prospects to that meeting in Cadence and close this ticket to leave the row out.",
  notSaved: 'Add the meeting by hand in Meetings: Cadence then links this row to it and closes this ticket.',
  microsoftBusy: 'Nothing: Cadence asks Microsoft again at the next pass.',
} as const;

/** One held reason: what is wrong, and where to put it right. */
export type Problem = { text: string; fix: string };
type Fixable = keyof typeof FIXES;
type ArgsOf<K extends Fixable> = (typeof REASONS)[K] extends (...a: infer A) => string ? A : [];

/** A held reason as a Problem: `problem('badDate', 'sometime')`. */
export function problem<K extends Fixable>(key: K, ...args: ArgsOf<K>): Problem {
  const words = REASONS[key] as string | ((...a: unknown[]) => string);
  return { text: typeof words === 'function' ? words(...args) : words, fix: FIXES[key] };
}

/** Several reasons as one line. */
export const joinReasons = (reasons: (string | Problem)[]) => reasons.map((r) => (typeof r === 'string' ? r : r.text)).join('; ');
