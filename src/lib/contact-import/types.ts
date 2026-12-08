/**
 * Import contacts with Cadence AI (owner, 8 Dec 2026): the shapes the window and the server share. No
 * server code here, so the window can import it.
 */

/**
 * How many people one import adds to Cold outreach (or to a campaign), at most: Settings > Cold outreach,
 * `sandbox.importCap` (owner, 8 Dec 2026: 300). It can be set up to IMPORT_CAP_MAX, the most tested.
 */
export const IMPORT_CAP_DEFAULT = 300;
export const IMPORT_CAP_MAX = 500;
/** The largest file the window takes. */
export const IMPORT_MAX_BYTES = 15 * 1024 * 1024;

export const IMPORT_FIELDS = ['firstName', 'lastName', 'jobTitle', 'email', 'phone', 'phoneType', 'companyPhone', 'linkedinUrl', 'companyName', 'companyWebsite', 'city', 'state', 'country', 'individualCrd', 'companyCrd', 'notes'] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];

/** Why a person is never added: in the CRM, Do not contact, one of our own, a blocked firm. */
export type RefusedWhy = 'crm' | 'dnc' | 'ours' | 'blocked';
export const REFUSED_WORDS: Record<RefusedWhy, string> = { crm: 'In the CRM', dnc: 'Do not contact', ours: 'One of ours', blocked: 'Blocked firm' };

/** What the window shows for a person read, and the reason it can or cannot be added. */
export type Verdict =
  | { kind: 'new' }
  /** The same name at the same firm is in Cold outreach: maybe the same person, so left out unless ticked (B139). */
  | { kind: 'maybe_same'; contactId: string; name: string; owner: string | null }
  /** In Cold outreach already: added to a campaign as they are, never made twice. */
  | { kind: 'in_cold'; contactId: string; name: string; owner: string | null; active: boolean }
  /** Never added, and never editable in the window: in the CRM, Do not contact, ours, a blocked firm (owner, 8 Dec 2026). */
  | { kind: 'refused'; why: RefusedWhy; reason: string }
  /** What was read is not enough or not valid: no name, a broken email. */
  | { kind: 'invalid'; reason: string }
  /** The same person earlier in this file. */
  | { kind: 'repeat'; of: string };

export type ImportRow = {
  /** r1, r2: stable while the window is open. */
  key: string;
  /** Where in the file it was read: "Row 14", "Page 2", "Picture". */
  from: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
  email: string;
  phone: string;
  /** direct | mobile | office | unknown */
  phoneType: string;
  /** The firm's main line, which is never a person's own number. */
  companyPhone: string;
  linkedinUrl: string;
  companyName: string;
  companyWebsite: string;
  city: string;
  state: string;
  country: string;
  individualCrd: string;
  companyCrd: string;
  notes: string;
  /** Things the reader left out or doubts, said under the row. */
  warnings: string[];
  verdict: Verdict;
  /** In the import: on for new people, off for anyone who cannot or may not be added. */
  include: boolean;
};

export type ImportProgress = { step: string; done: number; total: number };

/** What the window reads back while the file is read, and once it has been. */
export type ImportView = {
  id: string;
  status: 'READING' | 'READY' | 'APPLYING' | 'FAILED' | 'APPLIED' | 'DISCARDED';
  fileName: string;
  progress: ImportProgress | null;
  rows: ImportRow[];
  notes: string[];
  error: string | null;
  result: ImportResult | null;
};

export type OwnerMethod = 'even' | 'lightest' | 'numbers';
export type OwnerPlan =
  | { mode: 'me'; podId: string }
  | { mode: 'share'; podId: string; foIds: string[]; method: OwnerMethod; numbers?: Record<string, number>; keepFirms: boolean };

export type OwnerChoice = { id: string; name: string; /** Active cold contacts they own in this pod now. */ load: number };
export type OwnerChoices = {
  pods: { id: string; name: string; fos: OwnerChoice[] }[];
  /** Null when the importer may own contacts; otherwise why not, in words. */
  meRefusal: string | null;
  /** The pod fixed by a campaign, when the import is for one. */
  fixedPodId: string | null;
};

export type ImportResult = {
  added: number;
  /** For a campaign: every contact it adds, new or already here. */
  contactIds: string[];
  /** New contacts by owner name. */
  byOwner: { name: string; count: number }[];
  /** Owners of the contacts added, so a campaign can run them. */
  ownerIds: string[];
  alreadyHere: number;
  leftOut: { name: string; reason: string }[];
};

export const verdictWords = (v: Verdict, rows?: ImportRow[]): string => {
  switch (v.kind) {
    case 'new': return 'New';
    case 'maybe_same': return `Same name at the firm: ${v.name}${v.owner ? `, ${v.owner}'s` : ', unclaimed'}`;
    case 'in_cold': return `Already in Cold outreach${v.owner ? `, ${v.owner}'s` : ', unclaimed'}${v.active ? '' : ' (not active)'}`;
    case 'refused': return `${REFUSED_WORDS[v.why ?? 'blocked']}: not added${v.reason ? ` (${v.reason})` : ''}`;
    case 'invalid': return v.reason;
    case 'repeat': { const r = rows?.find((x) => x.key === v.of); return `Repeat of ${r ? `${r.firstName} ${r.lastName}`.trim() || r.from : 'an earlier row'}`; }
  }
};

/** May this row be ticked? New people, and same-name people the importer says are someone else. */
export const mayInclude = (v: Verdict, forCampaign: boolean) => v.kind === 'new' || v.kind === 'maybe_same' || (forCampaign && v.kind === 'in_cold' && v.active);
/** May the importer correct this row? Not someone Cadence refused or already has: a correction must never get them in. */
export const mayEdit = (v: Verdict) => v.kind === 'new' || v.kind === 'maybe_same' || v.kind === 'invalid';
/** Does a ticked row make a new contact (and so need an owner)? */
export const makesContact = (v: Verdict) => v.kind === 'new' || v.kind === 'maybe_same';
