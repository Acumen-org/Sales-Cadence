/*
 * Every reason a Baserow row can show in Settings > Meetings and email, in one place, so the screen,
 * the bell, the tests and the notes say the same words. A row held for several things lists them all,
 * joined with "; ".
 */

const list = (names: string[]) => names.join(', ');
/** A person as the reason names them: "Kurtis Freeman (kurtis.freeman@schwab.com)". */
export const personWords = (p: { name: string; email: string | null }) => (p.email ? (p.name ? `${p.name} (${p.email})` : p.email) : `"${p.name}"`);

export const REASONS = {
  // Not a problem: the row is simply not ready, or never will be.
  formNotIn: 'Post-meeting form not in yet',
  didNotHappen: 'Did not happen',
  beforeStart: 'Set aside when "Start from now" was pressed',
  expired: (last: string | null) => `Waited 30 days without becoming ready${last ? `. Last reason: ${last}` : ''}`,

  // Held: something on the row needs putting right in Baserow, the CRM or Cadence.
  unknownOutcome: (value: string) => `Meeting Outcome "${value}" is not one Cadence knows (recording_available, no_recording, did_not_happen)`,
  noTitle: 'Meeting Subject is empty',
  noDate: 'Meeting Date is empty',
  badDate: (value: string) => `Meeting Date "${value}" is not a date Cadence can read`,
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
  notRecording: 'Recording Link is not a recording',
  microsoftNotSetUp: 'Recording Link is a Teams recap link, and Microsoft sign-in is not set up in Cadence, so Microsoft cannot be asked for the recording',
  microsoftNoToken: (why: string) => `Recording Link is a Teams recap link, and Microsoft gave Cadence no token to ask for the recording: ${why}`,
  microsoftNoPermission: 'Recording Link is a Teams recap link, and the Microsoft app may not read files (it needs Files.Read.All, and nothing wider), so Microsoft cannot be asked for the recording',
  microsoftRefused: (why: string) => `Microsoft refused Cadence the recording behind the Teams recap link: ${why}`,
  microsoftGone: 'Microsoft has no file for the Teams recap link: the recording was deleted or has expired',
  notSaved: (why: string) => `Cadence would not save it: ${why}`,

  // Held, but nobody is rung: it clears by itself.
  microsoftBusy: 'Microsoft could not be asked for the recording just now; it is asked again at the next pass',

  // Already in Cadence: linked to that meeting, no second one made.
  duplicateRecording: 'Cadence already has a meeting with this recording',
  duplicateDay: 'Cadence already has a meeting with these prospects on this day',
  duplicateDeclined: 'A meeting with these prospects on this day was declined in Cadence; it is not added again',
} as const;

/** Several reasons as one line. */
export const joinReasons = (reasons: string[]) => reasons.join('; ');
