'use client';

/*
 * Help is "What can I do here?" (redesign step four, 4 December 2026): a short list for the page
 * you are on, and "Show me" points at the control itself, so the answer is the screen. Only what
 * is on the page right now is listed: a control the reader cannot use is never pointed at.
 */
export type Teach = { text: string; sub: string; target: string };

const EVERYWHERE: Teach[] = [
  { text: 'Find anyone, or anything to do', sub: 'Type a name, a page or what you want, like "meeting" or "report".', target: 'button[aria-label="Search"]' },
];

const BY_SECTION: Record<string, Teach[]> = {
  home: [
    { text: 'Work through your tasks one at a time', sub: 'Each task fills the screen with what you need for it.', target: 'a[href*="mode=flow"]' },
    { text: 'See every task', sub: 'Today, overdue and upcoming, in one list.', target: 'a[href^="/tasks"]:not([href*="mode=flow"])' },
  ],
  tasks: [
    { text: 'Work through tasks one at a time', sub: 'Switch the list to Task flow.', target: '[data-teach="task-flow"]' },
    { text: 'Finish several tasks in one go', sub: 'Tick them, then choose Done, Skip, Snooze or Reassign.', target: '[data-teach="select-several"]' },
    { text: 'Use the keys', sub: 'The letter on each button does the same: D, S, Z, O, M.', target: '.keycap' },
  ],
  people: [
    { text: 'Find a person', sub: 'By name, company, email or phone.', target: 'input[aria-label="Search people"]' },
    { text: 'See only the most important people', sub: 'Press MIP.', target: 'button[title="Most-important people"]' },
    { text: 'Add people to a campaign', sub: 'Tick them; the bar above the list offers Add to campaign.', target: 'input[aria-label="Select people"]' },
    { text: 'Narrow the list further', sub: 'Tier, type, lead source and more.', target: '[data-teach="more-filters"]' },
  ],
  accounts: [
    { text: 'Find accounts nobody is working', sub: 'Choose "Nobody in a campaign".', target: 'select[aria-label="Filter by campaign membership"]' },
    { text: 'Find people with no account', sub: 'Open the figure.', target: 'a[href*="account=none"]' },
    { text: 'Put the busiest first', sub: 'Order by people, replies or last touch.', target: 'select[aria-label="Sort accounts"]' },
  ],
  meetings: [
    { text: 'Add a meeting', sub: 'Paste the recording link; Cadence fills in the rest.', target: 'a[href="/meetings/new"]' },
    { text: 'Keep the meetings you come back to', sub: 'Star them, then show only Favourites.', target: '[data-teach="favourites"]' },
    { text: 'Find a meeting', sub: 'By who was there, its title or its account.', target: 'input[aria-label="Search meetings"]' },
  ],
  campaigns: [
    { text: 'Start a campaign', sub: 'Pick people, write the steps, set the dates.', target: 'a[href="/campaigns/new"]' },
  ],
  'cold-outreach': [
    { text: 'Add a contact by hand', sub: 'Or they arrive from Bellwether and LinkedIn.', target: '[data-teach="add-contact"]' },
    { text: 'See someone else\'s contacts', sub: 'Change whose contacts are shown.', target: 'select[aria-label="Filter by owner"]' },
  ],
  reports: [
    { text: 'See one pod or one FO', sub: 'Pick it in the filters at the top; every tab follows.', target: 'select[aria-label="Pod"]' },
    { text: 'Send the report on', sub: 'Export it as a document.', target: '[data-teach="export-report"]' },
  ],
};

/** What this page offers, then what every page offers; only what is on the screen now. */
export function teachFor(section: string): Teach[] {
  return [...(BY_SECTION[section] ?? []), ...EVERYWHERE].filter((t) => typeof document !== 'undefined' && document.querySelector(t.target));
}

/** Scroll the control into view and draw a ring round it for a moment. */
export function showMe(target: string): void {
  const el = document.querySelector<HTMLElement>(target);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('teach-flash');
  void el.offsetWidth;
  el.classList.add('teach-flash');
  window.setTimeout(() => el.classList.remove('teach-flash'), 2600);
}
