/**
 * Search finds places and things to do, not only records (redesign step four, 4 December 2026).
 * The owner: "There are a lot of powerful features in cadence that people can't find or don't know
 * about so we will have to make it easily discoverable too." Ctrl K is the one place to type what
 * you want, in your own words: "meeting", "report", "notifications", "one at a time".
 *
 * Only addresses that exist, and only what the reader may open: the sidebar's own rules.
 */
export type Place = {
  title: string;
  /** What it is, in a few words, under the title. */
  sub: string;
  href: string;
  /** "Page" for somewhere to go, "Action" for something to do. */
  kind: 'Page' | 'Action';
  /** The words people use for it, beyond its title. */
  words: string;
  /** Shown before anything is typed. */
  suggested?: boolean;
  needs?: keyof PlaceAccess;
};

export type PlaceAccess = { reports: boolean; tickets: boolean; settings: boolean; /** Start a campaign: `canCreateCampaign`. */ campaigns: boolean };

const SETTINGS: [string, string, string][] = [
  ['users', 'Team & pods', 'team users people members roles pods invite add colleague remove'],
  ['signin', 'Sign-in', 'microsoft login password transcripts permissions'],
  ['twenty', 'CRM connection', 'twenty crm sync api key webhook'],
  ['sync', 'Sync out', 'write back crm'],
  ['rules', 'Rules and matching', 'daily cap working days call outcomes skip reasons dispositions timezone'],
  ['blocked', 'Blocked accounts', 'block company never prospect domains'],
  ['activity', 'Activity log', 'events errors review webhooks'],
  ['calling', 'Calling', 'twilio phone numbers dialer connect'],
  ['meetings', 'Meetings and email', 'meetings target recordings library emails baserow'],
  ['cold-outreach', 'Cold outreach settings', 'bellwether moves retention suppression cold'],
  ['linkedin', 'LinkedIn', 'linkedin console accounts limits'],
  ['sales-portal', 'Sales Portal', 'portal events results'],
  ['api', 'API keys', 'api keys read'],
  ['ai', 'Cadence AI', 'assistant ai analysis model provider talk time'],
];

export const PLACES: Place[] = [
  { title: 'Start task flow', sub: "Work through today's tasks one at a time", href: '/tasks?tab=today&mode=flow', kind: 'Action', words: 'one at a time focus work start begin flow next task', suggested: true },
  { title: 'Add a meeting', sub: 'Log a meeting with its recording', href: '/meetings/new', kind: 'Action', words: 'new meeting log book booked recording teams zoom', suggested: true },
  { title: 'New campaign', sub: 'Pick people, write the steps, set the dates', href: '/campaigns/new', kind: 'Action', words: 'create campaign sequence outreach start enrol enroll', suggested: true, needs: 'campaigns' },
  { title: "Today's tasks", sub: 'Tasks', href: '/tasks?tab=today', kind: 'Page', words: 'tasks today due to do calls emails linkedin' },
  { title: 'Overdue tasks', sub: 'Tasks past their day', href: '/tasks?tab=overdue', kind: 'Page', words: 'late overdue missed tasks' },
  { title: 'Upcoming tasks', sub: 'Tasks on later days', href: '/tasks?tab=upcoming', kind: 'Page', words: 'later future scheduled tasks' },
  { title: 'Finished tasks', sub: 'Done and skipped, last 30 days', href: '/tasks?tab=done', kind: 'Page', words: 'done completed skipped history tasks' },
  { title: 'Home', sub: "Your day and the team's week", href: '/home', kind: 'Page', words: 'start dashboard overview week team' },
  { title: 'People', sub: 'Everyone in the CRM', href: '/people', kind: 'Page', words: 'contacts prospects directory persons crm' },
  { title: 'Most-important people', sub: 'People marked MIP', href: '/people?mip=1', kind: 'Page', words: 'mip important stars vip' },
  { title: 'People without an account', sub: 'People under no company', href: '/people?account=none', kind: 'Page', words: 'no company missing account orphan' },
  { title: 'Accounts', sub: 'Companies and their people', href: '/accounts', kind: 'Page', words: 'companies firms organisations organizations' },
  { title: 'Enrichment', sub: 'Missing emails, phones and titles', href: '/enrichment', kind: 'Page', words: 'data quality missing email phone export upload enrich scorecard verify' },
  { title: 'Meetings', sub: 'Every meeting, and the scoreboard', href: '/meetings', kind: 'Page', words: 'meetings scoreboard podium cheer leaderboard recordings transcripts', suggested: true },
  { title: 'Meetings waiting for approval', sub: 'Meetings with no recording', href: '/meetings/approval', kind: 'Page', words: 'approve approval waiting no recording decline' },
  { title: 'Tickets', sub: 'Questions for Biz Ops', href: '/tickets', kind: 'Page', words: 'tickets questions wrong number check biz ops', needs: 'tickets' },
  { title: 'Campaigns', sub: 'Upcoming, active and finished', href: '/campaigns', kind: 'Page', words: 'campaigns sequences outreach running' },
  { title: 'Cold outreach', sub: 'Contacts from Bellwether and LinkedIn', href: '/cold-outreach', kind: 'Page', words: 'cold contacts bellwether claim unclaimed prospects new' },
  { title: 'Cold campaigns', sub: 'Campaigns for cold contacts', href: '/cold-outreach/campaigns', kind: 'Page', words: 'cold campaigns sequences' },
  { title: 'Moves to the CRM', sub: 'Cold contacts on their way to the CRM', href: '/cold-outreach/moves', kind: 'Page', words: 'move crm promote convert' },
  { title: 'Activity', sub: 'Everything that happened, newest first', href: '/activity', kind: 'Page', words: 'timeline history log feed what happened' },
  { title: 'Reports', sub: 'Sent, replies and meetings by FO and pod', href: '/reports', kind: 'Page', words: 'report numbers stats performance results export pdf pods fos', needs: 'reports', suggested: true },
  { title: 'Calls report', sub: 'Calls, connects and forms', href: '/reports?view=calls', kind: 'Page', words: 'calls connects dial phone forms report', needs: 'reports' },
  { title: 'My notifications by email', sub: 'Which emails Cadence sends you', href: '/email-preferences', kind: 'Page', words: 'notifications email alerts bell preferences digest summary unsubscribe' },
  ...SETTINGS.map(([key, label, words]): Place => ({ title: label, sub: 'Settings', href: `/settings?tab=${key}`, kind: 'Page', words: `settings ${words}`, needs: 'settings' })),
];

const norm = (s: string) => s.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9& ]+/g, ' ');

/**
 * The places for what was typed: every word typed starts a word of the title, the line under it or
 * its words, and a match in the title ranks first. Nothing typed: the suggestions.
 */
export function findPlaces(query: string, access: PlaceAccess, limit = 5): Place[] {
  const allowed = PLACES.filter((p) => !p.needs || access[p.needs]);
  const q = norm(query).trim();
  if (!q) return allowed.filter((p) => p.suggested).slice(0, limit);
  const typed = q.split(/\s+/);
  const scored: { p: Place; score: number; at: number }[] = [];
  allowed.forEach((p, at) => {
    const title = norm(p.title).split(/\s+/);
    const all = [...title, ...norm(`${p.sub} ${p.words}`).split(/\s+/)];
    if (!typed.every((t) => all.some((w) => w.startsWith(t)))) return;
    const inTitle = typed.filter((t) => title.some((w) => w.startsWith(t))).length;
    scored.push({ p, score: inTitle * 10 + (p.kind === 'Action' ? 1 : 0), at });
  });
  return scored.sort((a, b) => b.score - a.score || a.at - b.at).slice(0, limit).map((s) => s.p);
}
