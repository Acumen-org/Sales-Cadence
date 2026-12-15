import { forgetMemo } from './memo';
import { z } from 'zod';
import { prisma } from './db';
import { env } from './env';
import { defaultNoteTitlePatterns, mergeTwentySchema, type TwentySchema, type TwentySchemaOverride } from './twenty/twenty-schema';
import { DEFAULT_CALL_BACK_RULES, type CallBackRuleKey } from './calls/answers';

/** One call-back rule: wait so many working days, weeks or months (src/lib/calls/answers.ts). */
const callBackRule = (key: CallBackRuleKey) => z.object({ wait: z.number().int().min(1).max(36), unit: z.enum(['workdays', 'weeks', 'months']) }).default(DEFAULT_CALL_BACK_RULES[key]);

// ---------------------------------------------------------------------------
// Schema (each top-level key is one row in the `Setting` table)
// ---------------------------------------------------------------------------

const regexString = z.string().refine(
  (s) => {
    try {
      new RegExp(s, 'i');
      return true;
    } catch {
      return false;
    }
  },
  { message: 'Invalid regular expression' },
);

export const TwentySettingsSchema = z.object({
  /** Overrides env TWENTY_API_URL when set. */
  baseUrl: z.string().trim().optional().nullable(),
  /** Overrides env TWENTY_API_KEY when set. Stored in the database in plain text. */
  apiKey: z.string().trim().optional().nullable(),
  /** Field mapping overrides, merged over twenty-schema.ts defaults. */
  schema: z.record(z.string(), z.any()).optional().nullable(),
});

export const MatchingSettingsSchema = z.object({
  outboundEmailTitle: regexString.default(defaultNoteTitlePatterns.outboundEmail),
  outboundCallTitle: regexString.default(defaultNoteTitlePatterns.outboundCall),
  callNotesTitle: regexString.default(defaultNoteTitlePatterns.callNotes),
  cadencePrefix: z.string().default(defaultNoteTitlePatterns.cadencePrefix),
  /** Treat "Call Notes [date]" notes as a completed outbound call. */
  callNotesCompleteCall: z.boolean().default(true),
  /** Evidence older than this many days before the task existed is ignored. */
  evidenceGraceDays: z.number().int().min(0).max(30).default(1),
});

export const RulesSettingsSchema = z.object({
  dailyCap: z.number().int().min(1).max(500).default(40),
  /** 0 = Sunday ... 6 = Saturday. */
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).default([1, 2, 3, 4, 5]),
  /** shift: late steps push later steps by the same delay. hold: keep the planned dates. */
  clockMode: z.enum(['shift', 'hold']).default('shift'),
  companyReplyPausesColleagues: z.boolean().default(false),
  meetingOnOpportunityCreated: z.boolean().default(true),
  reconcileLookbackDays: z.number().int().min(1).max(90).default(3),
  /** Default daily ramp (new enrollments per FO per day) for new campaigns. */
  defaultDailyRampPerFo: z.number().int().min(1).default(20),
  /**
   * Our own email domains. An attendee or participant outside these is "external", which is how
   * Cadence tells a real prospect meeting from an internal one.
   */
  internalDomains: z
    .array(z.string().trim().toLowerCase())
    .default(['acumen-strategy.com', 'acumen-talent.com', 'prairie-hill.com', 'glynac.ai', 'acubooth.com', 'tbt.ai']),
  internalCompanyNames: z.array(z.string().trim().min(1)).default(['Acumen Strategy', 'Glynac', 'Prairie Hill', 'Prairie Hill Holdings', 'Acumen Talent']),
  /**
   * Organisations that are never prospects - vendors and platforms Twenty holds because someone
   * there sent an email. Matched on domain (and its subdomains) or normalised name; each match is
   * blocked as an account, with its people, and can be unblocked by an admin, which adds an
   * exception so the next sync leaves it alone. The bare brands ("microsoft") cover the brand
   * top-level domains and the malformed hosts Twenty makes from system mail, like "mail.microsoft".
   */
  neverProspectDomains: z
    .array(z.string().trim().toLowerCase().min(1))
    .default(['microsoft.com', 'google.com', 'openai.com', 'anthropic.com', 'apple.com', 'amazon.com', 'meta.com', 'facebook.com', 'linkedin.com', 'salesforce.com', 'hubspot.com', 'zoom.us', 'slack.com', 'adobe.com', 'oracle.com', 'ibm.com', 'nvidia.com', 'github.com', 'atlassian.com', 'dropbox.com', 'docusign.com', 'calendly.com', 'microsoftonline.com', 'onmicrosoft.com', 'microsoft', 'google', 'apple', 'amazon', 'office.com', 'office365.com', 'sharepoint.com', 'azure.com', 'windows.net', 'amazonaws.com', 'googleusercontent.com', 'youtube.com', 'x.com', 'twitter.com', 'instagram.com', 'tiktok.com', 'stripe.com', 'intuit.com', 'quickbooks.com', 'godaddy.com', 'squarespace.com', 'wix.com', 'mailchimp.com', 'constantcontact.com', 'sendgrid.net', 'notion.so', 'canva.com', 'figma.com', 'asana.com', 'monday.com', 'trello.com', 'zendesk.com', 'intercom.io', 'twilio.com', 'okta.com', 'cloudflare.com', 'wordpress.com', 'shopify.com', 'paypal.com', 'uber.com', 'doordash.com', 'airbnb.com', 'booking.com', 'expedia.com', 'delta.com', 'united.com', 'aa.com', 'marriott.com', 'hilton.com']),
  neverProspectNames: z
    .array(z.string().trim().min(1))
    .default(['Microsoft', 'Google', 'Alphabet', 'OpenAI', 'Anthropic', 'Apple', 'Amazon', 'Amazon Web Services', 'Meta', 'Facebook', 'LinkedIn', 'Salesforce', 'HubSpot', 'Zoom', 'Slack', 'Adobe', 'Oracle', 'IBM', 'Nvidia', 'GitHub', 'Atlassian', 'Dropbox', 'DocuSign', 'Calendly', 'Microsoft Online', 'Microsoftonline', 'Microsoft Teams', 'Google Meet', 'Google Calendar', 'YouTube', 'Twitter', 'Instagram', 'TikTok', 'Stripe', 'Intuit', 'QuickBooks', 'GoDaddy', 'Squarespace', 'Wix', 'Mailchimp', 'Notion', 'Canva', 'Figma', 'Asana', 'Trello', 'Zendesk', 'Intercom', 'Twilio', 'Okta', 'Cloudflare', 'WordPress', 'Shopify', 'PayPal', 'Uber', 'DoorDash', 'Airbnb']),
  /** Company ids an admin unblocked by hand; the never-prospect rule leaves these alone. */
  neverProspectExceptions: z.array(z.string().trim().min(1)).default([]),
  /**
   * Free-mail domains. Twenty makes a company out of every email domain it sees, so "gmail.com"
   * arrives as an account with thousands of people. It is not an account: it is hidden from
   * Accounts and enrichment, and its people stay in People with no account, because a prospect
   * writing from a personal address is still a prospect.
   */
  notAccountDomains: z
    .array(z.string().trim().toLowerCase().min(1))
    .default(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'protonmail.com', 'proton.me', 'zoho.com', 'mail.com', 'yandex.com', 'yandex.ru', 'qq.com', '163.com', 'gmx.com', 'gmx.de', 'comcast.net', 'att.net', 'verizon.net', 'sbcglobal.net', 'mail.ru', 'inbox.ru', 'list.ru', 'bk.ru', 'rediffmail.com', 'rocketmail.com', 'btinternet.com', 'sky.com', 'live.co.uk', 'hotmail.co.uk', 'outlook.co.uk', 'yahoo.com.au', 'yahoo.ca', 'yahoo.in', 'yahoo.fr', 'yahoo.de', 'googlemail.co.uk', 'hey.com', 'fastmail.com', 'tutanota.com', 'pm.me', 'cox.net', 'charter.net', 'earthlink.net', 'optonline.net', 'bellsouth.net', 'roadrunner.com', 'frontier.com', 'windstream.net', 'centurylink.net', 'shaw.ca', 'rogers.com', 'telus.net', 'sympatico.ca', 'bigpond.com', 'optusnet.com.au', 'web.de', 'freenet.de', 't-online.de', 'orange.fr', 'free.fr', 'wanadoo.fr', 'laposte.net', 'libero.it', 'virgilio.it', 'telefonica.net', 'me.com']),
  /**
   * Where a Call button goes: the team's dialpad, with `{phone}` standing for the number. It opens
   * in a new tab. Blank means a tel: link, which hands the number to the machine's own dialler.
   */
  clickToCallUrl: z
    .string()
    .trim()
    .refine((v) => v === '' || /^https?:\/\/\S+$/i.test(v), 'Enter an http(s) URL, or leave it blank.')
    .default('https://h00ks.acm.acumen-strategy.com/admin/dialpad?number={phone}'),
  /** The clock the workspace runs on (IANA zone). Central Time unless changed here. */
  workspaceTimezone: z
    .string()
    .trim()
    .refine((tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }, 'Enter a valid timezone, like America/Chicago.')
    .default('America/Chicago'),
  /** A skip reason flagged as bounce ends the sequence (Outreach: Bounced state). */
  exitOnBounce: z.boolean().default(true),
  /** A call logged with an "answered" disposition counts as a reply and finishes the sequence. */
  answeredCallIsReply: z.boolean().default(true),
  /** Call outcomes an FO must pick when completing a call (Outreach: dispositions). */
  callDispositions: z
    .array(
      z.object({
        key: z.string().min(1),
        label: z.string().min(1),
        answered: z.boolean().default(false),
        /** Mark the person's phone as bad data. */
        badPhone: z.boolean().default(false),
      }),
    )
    .default([
      { key: 'connected', label: 'Connected', answered: true, badPhone: false },
      { key: 'gatekeeper', label: 'Spoke to gatekeeper', answered: false, badPhone: false },
      { key: 'voicemail', label: 'Left voicemail', answered: false, badPhone: false },
      { key: 'no_answer', label: 'No answer', answered: false, badPhone: false },
      { key: 'busy', label: 'Busy / call back', answered: false, badPhone: false },
      { key: 'wrong_number', label: 'Wrong number', answered: false, badPhone: true },
    ]),
  /**
   * How long the post-call form waits before the next step, by kind of call (owner, 9 Dec 2026): the
   * day it starts on. The rep can always pick another. src/lib/calls/answers.ts names each kind.
   */
  callBackRules: z
    .object({
      voicemail: callBackRule('voicemail'), nothing_left: callBackRule('nothing_left'), busy: callBackRule('busy'),
      gatekeeper_message: callBackRule('gatekeeper_message'), gatekeeper_call_back: callBackRule('gatekeeper_call_back'), gatekeeper_refused: callBackRule('gatekeeper_refused'),
      not_listed: callBackRule('not_listed'), wrong_number: callBackRule('wrong_number'), wants_info: callBackRule('wants_info'), call_back: callBackRule('call_back'), not_now: callBackRule('not_now'),
    })
    .default(DEFAULT_CALL_BACK_RULES),
  /** Skip reasons offered to FOs; `exit` ends the enrollment with that reason. */
  skipReasons: z
    .array(
      z.object({
        key: z.string().min(1),
        label: z.string().min(1),
        exit: z.enum(['none', 'bounced', 'not_interested', 'opted_out', 'bad_data']).default('none'),
        badEmail: z.boolean().default(false),
        badPhone: z.boolean().default(false),
      }),
    )
    .default([
      { key: 'bounced', label: 'Email bounced', exit: 'bounced', badEmail: true, badPhone: false },
      { key: 'wrong_details', label: 'Wrong or missing contact details', exit: 'bad_data', badEmail: false, badPhone: false },
      { key: 'not_interested', label: 'Not interested', exit: 'not_interested', badEmail: false, badPhone: false },
      { key: 'opted_out', label: 'Asked not to be contacted', exit: 'opted_out', badEmail: false, badPhone: false },
      { key: 'already_talking', label: 'Already in conversation elsewhere', exit: 'none', badEmail: false, badPhone: false },
      { key: 'no_linkedin', label: 'No LinkedIn profile', exit: 'none', badEmail: false, badPhone: false },
      { key: 'other', label: 'Other', exit: 'none', badEmail: false, badPhone: false },
    ]),
});

export const SyncSettingsSchema = z.object({
  /** Write `[Cadence] Email 2 sent by Alisa` notes to Twenty on completion. */
  writeCompletionNotes: z.boolean().default(true),
  /** Mirror open Cadence tasks as Twenty Tasks. */
  mirrorOpenTasks: z.boolean().default(true),
  /** When a Cadence task is skipped or cancelled, delete its mirrored Twenty task (else mark done). */
  deleteMirroredTaskOnSkip: z.boolean().default(true),
  /** Write the Cadence task id into the optional Task.cadenceTaskId field. */
  writeCadenceTaskIdField: z.boolean().default(false),
});

/** How the team signs in: the Microsoft app an admin saved, and when passwords stopped working. */
export const SignInSettingsSchema = z.object({
  microsoftClientId: z.string().trim().default(''),
  microsoftTenantId: z.string().trim().default(''),
  /** Stored in the database in plain text, like the Twenty key; never shown again once saved. */
  microsoftClientSecret: z.string().trim().default(''),
  /** Set by the first sign-in through Microsoft: from then on there is no password sign-in. */
  passwordRetiredAt: z.string().nullable().default(null),
});

/** The outreach sandbox: contacts that are not in Twenty yet (docs/outreach-sandbox-plan.md). */
export const SandboxSettingsSchema = z.object({
  /** Off: Bellwether's pushes are refused (503 integration_disabled) and nothing new enters the sandbox. */
  enabled: z.boolean().default(true),
  /** Contacts per Move to CRM. Rahul's limit is 50 (decision 10); it can be lowered, never raised. */
  moveBatchLimit: z.number().int().min(1).max(50).default(50),
  /** A move can be undone for this many days (decision 10: one year). */
  undoDays: z.number().int().min(1).max(366).default(365),
  /** People one Import a file adds at most (owner, 8 Dec 2026: 300; 500 is the most tested). */
  importCap: z.number().int().min(1).max(500).default(300),
  /** Retention for contacts who never convert (decision 13). */
  retentionInactiveDays: z.number().int().min(30).max(3650).default(180),
  retentionUnworkedDays: z.number().int().min(30).max(3650).default(90),
  /** What Move to CRM writes on the person it creates (decision 8): the usual CRM values. */
  leadSource: z.string().trim().default('BELLWETHER'),
  leadSourceFallback: z.string().trim().default('LEADGEN'),
  contactType: z.array(z.string().trim()).default(['PROSPECT']),
  listCategory: z.string().trim().default('COLD_BD'),
  pipelineStage: z.string().trim().default('PROSPECT'),
  /** CRM-ready rules an admin may switch off. Names, a status that is ACTIVE and no CRM match always apply. */
  requireFirm: z.boolean().default(true),
  requireEmailOrPhone: z.boolean().default(true),
  requireOwnerLogin: z.boolean().default(true),
  requirePod: z.boolean().default(true),
  /**
   * Remove (soft-delete, restorable from Twenty's trash) the people Twenty's mail or calendar sync
   * creates for sandbox contacts, when nobody has worked them (src/lib/sandbox/crm-cleanup.ts).
   */
  cleanupAutoCreated: z.boolean().default(true),
});

/** Calls read from Twilio and the post-call form. Cadence changes nothing in Twilio. */
export const CallingSettingsSchema = z.object({
  // No calling hours (owner, 10 Nov 2026): where a contact is cannot be known, so Call is never held for the time.
  /** A call counts as a connect before its form is in when the talk lasted this long. */
  connectSeconds: z.number().int().min(1).max(600).default(30),
  /** A connect with at least this much talk is a conversation. */
  conversationSeconds: z.number().int().min(1).max(3600).default(120),
});

/**
 * LinkedIn, as the LinkedIn Console reports it (Notes/linkedin-2026-11-12/PLAN.md). Cadence never acts
 * on LinkedIn; these only say when it asks a teammate to.
 */
export const LinkedInSettingsSchema = z.object({
  /** Off: events from the Console are kept but nothing is closed or created from them. */
  enabled: z.boolean().default(true),
  /** A request still waiting after this many days gets a "Withdraw request" task (owner, 12 Nov 2026: 14). */
  withdrawAfterDays: z.number().int().min(7).max(90).default(14),
  /** LinkedIn's cool-off after a withdrawal: the request is sent again this many days later (owner: 3 weeks). */
  resendAfterDays: z.number().int().min(21).max(90).default(21),
  /** How many times a withdrawn request is sent again (owner: once, then stop). */
  maxResends: z.number().int().min(0).max(3).default(1),
  /** An accepted request is followed by a message this many working days later (owner: 2). */
  messageAfterAcceptDays: z.number().int().min(0).max(10).default(2),
  /** Requests per account per 7 days before Cadence warns (LinkedIn's own limit is about 100). */
  inviteWeeklyLimit: z.number().int().min(10).max(200).default(80),
  /**
   * The LinkedIn Console's read-only feed key, entered in Settings > LinkedIn (owner, 17 Nov 2026: no Nomad step).
   * Stored like the Twenty key; never sent to a browser. LINKEDIN_CONSOLE_API_KEY, when set, wins.
   */
  consoleApiKey: z.string().trim().max(500).default(''),
});

/** Meetings, gamified (owner, 21 Nov 2026): one company target, the same for every FO. */
export const MeetingsSettingsSchema = z.object({
  /** Meetings each FO aims to book in a month; only approved or recorded meetings count toward it. */
  monthlyGoal: z.number().int().min(1).max(200).default(8),
});

/**
 * The bell by email (owner, 21 Nov 2026). Off until an admin turns it on, once IT has given the
 * Microsoft app Mail.Send for the sender mailbox only. Each person picks smart, digest or off.
 */
export const EmailSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** The Microsoft 365 mailbox Cadence sends from, e.g. cadence@company.com. */
  senderMailbox: z.string().trim().max(200).default(''),
  /** The morning digest's hour, in each person's own time zone, on weekdays. */
  digestHour: z.number().int().min(5).max(11).default(8),
  /** Something that needs action is emailed this many minutes after it rings, unless read by then. */
  urgentDelayMinutes: z.number().int().min(2).max(120).default(10),
  /** Work hours for urgent emails, in each person's time zone; outside them it waits for the digest. */
  workStartHour: z.number().int().min(5).max(12).default(8),
  workEndHour: z.number().int().min(13).max(23).default(19),
});

/**
 * The Sales Portal (owner, 1 Dec 2026): where the studio's "Which event?" list comes from. Entered by an admin in
 * Settings > Sales Portal, no server step, as the LinkedIn key is. SALES_PORTAL_URL and SALES_PORTAL_EVENTS_KEY,
 * when set, win. The key is stored like the Twenty key and never sent to a browser.
 */
export const SalesPortalSettingsSchema = z.object({
  url: z.string().trim().max(300).default(''),
  eventsKey: z.string().trim().max(500).default(''),
});

/**
 * Meetings from Baserow (owner, 2 Dec 2026): the table an n8n workflow fills, read every five minutes
 * (src/lib/baserow). Off until an admin turns it on in Settings > Meetings and email. The token is
 * stored like the Twenty key and never sent to a browser.
 */
export const BaserowSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().max(300).default('https://b4s3r0w.acm.acumen-strategy.com'),
  tableId: z.number().int().min(1).max(2_000_000_000).nullable().default(2847),
  token: z.string().trim().max(500).default(''),
  /**
   * The table's highest row id when the import was turned on (or "Start from now" was pressed): rows
   * at or below it are never imported. Null until then, and nothing is imported while it is null.
   */
  watermark: z.number().int().min(0).nullable().default(null),
  /**
   * When the import was first switched on for this table; null until then. The first switch-on always
   * reads the table again, so "Start from now" pressed days earlier never lets older rows in.
   */
  turnedOnAt: z.string().nullable().default(null),
});

/**
 * Cadence AI's model (owner, 8 Dec 2026): any server that speaks the OpenAI chat completions API, so an
 * open-source model the team runs itself (vLLM, Ollama, LM Studio, llama.cpp) or a hosted one (OpenRouter,
 * Together, Groq). Entered by an admin in Settings > Cadence AI; CADENCE_AI_URL, CADENCE_AI_KEY,
 * CADENCE_AI_MODEL and CADENCE_AI_PICTURE_MODEL, when set, win. The key is stored like the Twenty key and
 * never sent to a browser. `pictureModel` reads photos and screenshots; blank: pictures are not read.
 */
export const AiSettingsSchema = z.object({
  url: z.string().trim().max(300).default(''),
  key: z.string().trim().max(500).default(''),
  model: z.string().trim().max(200).default(''),
  pictureModel: z.string().trim().max(200).default(''),
});

// .prefault, not .default: Zod 4 returns a default as given, so only a parsed {} fills in each
// section's own defaults (what .default({}) did in Zod 3).
export const SettingsSchema = z.object({
  twenty: TwentySettingsSchema.prefault({}),
  matching: MatchingSettingsSchema.prefault({}),
  rules: RulesSettingsSchema.prefault({}),
  sync: SyncSettingsSchema.prefault({}),
  signIn: SignInSettingsSchema.prefault({}),
  sandbox: SandboxSettingsSchema.prefault({}),
  calling: CallingSettingsSchema.prefault({}),
  linkedin: LinkedInSettingsSchema.prefault({}),
  meetings: MeetingsSettingsSchema.prefault({}),
  email: EmailSettingsSchema.prefault({}),
  salesPortal: SalesPortalSettingsSchema.prefault({}),
  baserow: BaserowSettingsSchema.prefault({}),
  ai: AiSettingsSchema.prefault({}),
});

export type Settings = z.infer<typeof SettingsSchema>;
export type SettingsSection = keyof Settings;
export type MatchingSettings = Settings['matching'];
export type RulesSettings = Settings['rules'];
export type SyncSettings = Settings['sync'];
export type SandboxSettings = Settings['sandbox'];
export type CallingSettings = Settings['calling'];
export type LinkedInSettings = Settings['linkedin'];
export type MeetingsSettings = Settings['meetings'];
export type EmailSettings = Settings['email'];
export type BaserowSettings = Settings['baserow'];

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({});

// ---------------------------------------------------------------------------
// Load / save with a short in-process cache
// ---------------------------------------------------------------------------

const CACHE_MS = 5_000;
// On globalThis, not module scope: Next.js bundles pages and server actions as separate module
// instances in the same process, so a module-level cache would not see invalidations.
const g = globalThis as unknown as { __cadenceSettingsCache?: { at: number; value: Settings } };

export async function getSettings(): Promise<Settings> {
  const cached = g.__cadenceSettingsCache;
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const rows = await prisma.setting.findMany();
  const raw: Record<string, unknown> = {};
  for (const row of rows) raw[row.key] = row.value;
  const parsed = SettingsSchema.safeParse(raw);
  const value = parsed.success ? parsed.data : DEFAULT_SETTINGS;
  if (!parsed.success) {
    console.warn('[settings] stored settings invalid, using defaults:', parsed.error.message);
  }
  g.__cadenceSettingsCache = { at: Date.now(), value };
  return value;
}

export async function saveSettingsSection<K extends SettingsSection>(key: K, value: Settings[K]): Promise<Settings[K]> {
  const parsed = SettingsSchema.shape[key].parse(value) as Settings[K];
  await prisma.setting.upsert({
    where: { key },
    create: { key, value: parsed as object },
    update: { value: parsed as object },
  });
  // P29: the saved section goes into the cache, marked stale, rather than the cache being emptied: the
  // synchronous readers (workspaceTimezone) keep the right values until the next full read.
  const cached = g.__cadenceSettingsCache;
  g.__cadenceSettingsCache = cached ? { at: 0, value: { ...cached.value, [key]: parsed } } : undefined;
  // What the directory leaves out is partly Settings (our own domains and organisations).
  forgetMemo('directory');
  return parsed;
}

export function invalidateSettingsCache() {
  g.__cadenceSettingsCache = undefined;
}

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

export async function getTwentySchema(): Promise<TwentySchema> {
  const s = await getSettings();
  return mergeTwentySchema((s.twenty.schema ?? undefined) as TwentySchemaOverride | undefined);
}

export type TwentyConnection = { mode: 'mock' | 'graphql'; baseUrl: string | null; apiKey: string | null; dryRun: boolean };

export async function getTwentyConnection(): Promise<TwentyConnection> {
  const s = await getSettings();
  const e = env();
  return {
    mode: e.TWENTY_MODE,
    baseUrl: (s.twenty.baseUrl || e.TWENTY_API_URL || null)?.replace(/\/+$/, '') ?? null,
    apiKey: s.twenty.apiKey || e.TWENTY_API_KEY || null,
    dryRun: e.CADENCE_DRY_RUN,
  };
}

/** Effective daily cap for a user: personal override, else global. */
export function effectiveDailyCap(user: { dailyCap: number | null }, rules: RulesSettings): number {
  return user.dailyCap ?? rules.dailyCap;
}

/** Domain part of an email address, lower-cased. */
export function domainOf(email: string | null | undefined): string | null {
  const at = (email ?? '').lastIndexOf('@');
  return at > 0 ? email!.slice(at + 1).trim().toLowerCase() : null;
}

/** True when the address is outside our own domains (i.e. a prospect, not a colleague). */
export function isExternalEmail(email: string | null | undefined, internalDomains: string[]): boolean {
  const d = domainOf(email);
  if (!d) return false;
  return !internalDomains.some((i) => d === i || d.endsWith(`.${i}`));
}
