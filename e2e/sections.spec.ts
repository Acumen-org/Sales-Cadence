import { expect, test, type Page } from '@playwright/test';

const DEMO_EMAILS: Record<string, string> = {
  Admin: 'admin@cadence.local',
  Ria: 'ria@cadence.local',
  Leigh: 'leigh@cadence.local',
  Alisa: 'alisa@cadence.local',
  Andrew: 'andrew@cadence.local',
  Karson: 'karson@cadence.local',
  Daniel: 'daniel@cadence.local',
};

/** Sign in the way everyone signs in now: an email and a password, no one-click buttons. */
async function signInAs(page: Page, who: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(DEMO_EMAILS[who] ?? who);
  await page.getByLabel('Password').fill(who === 'Admin' ? 'admin12345' : 'password123');
  await page.getByRole('button', { name: /^Sign in/ }).click();
  await page.waitForURL(/\/home/);
}

/**
 * The sections added for meetings, accounts and activity, plus the Home and chrome rules:
 * Personal priorities, weekly team performance, global utilities and role-aware navigation.
 */
test.describe.configure({ mode: 'serial' });

async function loginAs(page: Page, name: 'Admin' | 'Alisa' | 'Karson') {
  await page.goto('/login');
  await signInAs(page, name);
  await expect(page).toHaveURL(/\/home/);
}

async function logout(page: Page) {
  await page.getByTitle('Sign out').click();
  await expect(page).toHaveURL(/\/login/);
}

test('Home greets the signed-in user and opens personal work from its priorities', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await expect(page.getByRole('heading', { name: 'Good day, Alisa' })).toBeVisible();

  for (const label of ['To reach today', 'Completed today', 'Calls today', 'Emails today', 'LinkedIn today', 'My accounts', 'My people']) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(page.getByRole('heading', { name: 'Up next' })).toBeVisible();
  // Every figure on Home is a value, so nothing that moves is left in muted prose.
  await expect(page.locator('main').getByText(/^\d+ overdue tasks?$/)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'The team this week' })).toBeVisible();
  await logout(page);
});

test('the team board reports this week, with a total row', async ({ page }) => {
  await loginAs(page, 'Admin');
  await expect(page.getByRole('heading', { name: 'The team this week' })).toBeVisible();
  const headers = page.locator('table thead th');
  await expect(headers.nth(0)).toHaveText('FO');
  await expect(headers.nth(1)).toHaveText('This week');
  // The week's parts are words beside its bar (owner, 2 Dec 2026); then what came of it.
  await expect(headers.nth(2)).toHaveText('Replies');
  await expect(headers.nth(3)).toHaveText('Meetings');
  // Calls made and post-call forms still waiting (N046).
  await expect(headers.nth(4)).toHaveText('Calls');
  await expect(headers.nth(5)).toHaveText('Forms waiting');
  await expect(headers).toHaveCount(6);
  // Each FO's own week: done out of what the week holds, never a bar scaled to somebody else.
  await expect(page.locator('table tbody').getByText(/\d+ of \d+ done|Nothing planned/).first()).toBeVisible();
  await expect(page.getByText('In sequence')).toHaveCount(0);
  await expect(page.getByText(/\(7d\)/)).toHaveCount(0);
  // Everyone's totals, and a link into each person's tasks.
  // Totals when more than one FO has work. Nobody is named for having nothing this week (B032).
  await expect(page.getByText('Nothing this week:')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /'s tasks$/ }).first()).toBeVisible();
  await logout(page);
});

test('search and help are available from every workspace section', async ({ page }) => {
  await loginAs(page, 'Alisa');
  const header = page.locator('.workspace-topbar');
  for (const path of ['/home', '/accounts', '/people', '/meetings', '/campaigns', '/activity']) {
    await page.goto(path);
    await expect(header.getByLabel('Help')).toBeVisible();
    await expect(header.getByLabel('Search')).toBeVisible();
    await expect(header.getByLabel('Notifications')).toBeVisible();
  }
  await page.goto('/tasks');
  await expect(header.getByLabel('Search')).toBeVisible();
  await expect(header.getByLabel('Help')).toBeVisible();
  await logout(page);
});

test('Settings is admin-only, in the sidebar and by URL, except the read-only Cold outreach tab', async ({ page }) => {
  await loginAs(page, 'Karson');
  await expect(page.locator('aside').getByRole('link', { name: 'Settings' })).toHaveCount(0);
  await expect(page.locator('aside').getByRole('link', { name: 'Reports' })).toHaveCount(0);
  await page.goto('/settings');
  // B215: anyone may read Settings > Cold outreach (read only); every other tab stays admin-only.
  await expect(page).toHaveURL(/\/settings\?tab=cold-outreach$/);
  await expect(page.getByRole('heading', { name: 'Cold outreach settings' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Rules and matching' })).toHaveCount(0);
  await page.goto('/settings?tab=rules');
  await expect(page).toHaveURL(/\/settings\?tab=cold-outreach$/);
  await expect(page.getByLabel(/Daily cap/)).toHaveCount(0);
  await logout(page);

  await loginAs(page, 'Admin');
  await expect(page.locator('aside').getByRole('link', { name: 'Settings' })).toBeVisible();
  await logout(page);
});

test('a meeting plays in the app with its transcript and no analysis until a model is connected', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await page.goto('/meetings/new');
  // Only meeting recordings are taken (18 Dec 2026): a plain file is refused, and the form says why.
  await page.getByLabel('Recording link').fill('https://files.example.com/e2e/recording.mp4');
  await expect(page.getByRole('alert').filter({ hasText: 'Cadence takes only meeting recordings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add meeting', exact: true })).toBeDisabled();
  // A Google Drive recording is read as it is typed, plays here, and the form shows it playing.
  await page.getByLabel('Recording link').fill(`https://drive.google.com/file/d/e2e-recording-${test.info().retry}/view`);
  await expect(page.getByText('Plays in Cadence', { exact: true })).toBeVisible();
  await expect(page.getByText(/Google Drive recording/)).toBeVisible();
  await expect(page.locator('form iframe')).toHaveCount(1);
  await page.getByLabel('Title').fill('E2E discovery call');
  await page.getByLabel('Date', { exact: true }).fill('2026-10-08');

  // Whoever adds it is on the team already; the rest of the team is found by name.
  const team = page.getByRole('list', { name: 'Our team on the call' });
  await expect(team).toContainText('Alisa Senior');
  const teamFinder = page.getByRole('combobox', { name: 'Add someone from the team' });
  await teamFinder.click();
  await teamFinder.fill('Kar');
  await page.getByRole('listbox', { name: 'Add someone from the team results' }).getByRole('option', { name: /Karson/ }).click();
  await expect(team).toContainText('Karson');

  // Prospects come from Twenty, by a few letters of a name or an address, never from the team.
  const finder = page.getByRole('combobox', { name: 'Find a prospect in the CRM' });
  await finder.fill('Karson');
  await expect(page.getByRole('listbox', { name: 'Find a prospect in the CRM results' })).toContainText('No one in the CRM matches');
  await finder.fill('dummy.one@');
  await page.getByRole('listbox', { name: 'Find a prospect in the CRM results' }).getByRole('option', { name: /Dummy One/ }).click({ timeout: 20_000 });
  const prospects = page.getByRole('list', { name: 'Prospects' });
  await expect(prospects).toContainText('Dummy One');
  // Which meeting with them this is, counting itself, and what the meeting counts as.
  await expect(prospects.getByText(/^\d+(st|nd|rd|th) meeting$/)).toBeVisible();
  await expect(page.getByText(/^(First meeting|Follow-up · \d+(st|nd|rd|th) meeting)$/)).toBeVisible();

  // Not saved without a product, and the form says what is still needed.
  await expect(page.getByRole('button', { name: 'Add meeting', exact: true })).toBeDisabled();
  await expect(page.getByText('Still needed: products')).toBeVisible();
  await page.getByRole('group', { name: 'Products' }).getByText('PHH', { exact: true }).click();

  // The form has no transcript box (2 Dec 2026): the meeting is saved, and a transcript nobody's
  // link brought is pasted on the meeting's own page.
  await expect(page.getByRole('heading', { name: 'Transcript' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add a transcript' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Add meeting', exact: true }).click();
  await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]+$/);
  await page.getByLabel('Transcript', { exact: true }).fill('WEBVTT\n\n00:00:01.000 --> 00:00:06.000\n<v Alisa Senior>Thanks for making the time today.\n\n00:00:07.000 --> 00:00:12.000\n<v Dummy One>Happy to. Tell me about the reporting pack.\n');
  await page.getByRole('button', { name: 'Save transcript' }).click();

  // Plays inline, in Google Drive's own player: not a link-out.
  await expect(page.locator(`iframe[src*="drive.google.com/file/d/e2e-recording-${test.info().retry}/preview"]`)).toHaveCount(1);
  // Transcript underneath, with speakers.
  await expect(page.getByText('Thanks for making the time today.')).toBeVisible();
  await expect(page.getByText('Dummy One').first()).toBeVisible();
  // No model is connected: the Cadence AI panel shows what the transcript itself says - who spoke
  // how much - and nothing that would need a model.
  await expect(page.locator('main').getByRole('heading', { name: 'Talk time' })).toBeVisible();
  await expect(page.locator('main').getByText('Analysis details')).toHaveCount(0);
  await expect(page.locator('main').getByText('Ready', { exact: true })).toHaveCount(0);
  await expect(page.locator('main').getByText('Not connected')).toHaveCount(0);

  // Found by who was there, and starred for later.
  await page.goto('/meetings?who=Dummy%20One');
  // `.first()`: a retried run in CI has created this meeting twice.
  await expect(page.getByRole('link', { name: /E2E discovery call/ }).first()).toBeVisible();
  // A retried run may already have starred one copy: take a row whose star is still off, by index,
  // so the locator does not lose the row the moment the star turns on.
  const rows = page.getByRole('row', { name: /E2E discovery call/ });
  let target = rows.first();
  for (let i = 0, n = await rows.count(); i < n; i++) if (await rows.nth(i).getByRole('button', { name: 'Add to favourites' }).count()) { target = rows.nth(i); break; }
  const star = target.getByRole('button', { name: /favourites/ });
  if ((await star.getAttribute('aria-pressed')) !== 'true') {
    await star.click();
    // The star is saved by a server action; the button changes once the list has re-rendered.
    await expect(star).toHaveAttribute('aria-pressed', 'true');
  }
  await page.goto('/meetings?fav=1');
  await expect(page.getByRole('link', { name: /E2E discovery call/ }).first()).toBeVisible();
  // The first table is the list of meetings in Cadence.
  await expect(page.locator('table').first()).toContainText(/\d external/);
  await logout(page);
});

test('a Zoom recording link is offered as a link-out, not a broken frame', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await page.goto('/meetings/new');
  await page.getByLabel('Title').fill('E2E zoom review');
  await page.getByLabel('Recording link').fill(`https://acme.zoom.us/rec/share/e2e-${test.info().retry}`);
  await expect(page.getByText('Opens in Zoom', { exact: true })).toBeVisible();
  await page.getByLabel('Date', { exact: true }).fill('2026-09-08');
  await page.getByRole('combobox', { name: 'Find a prospect in the CRM' }).fill('Dummy Two');
  await page.getByRole('listbox', { name: 'Find a prospect in the CRM results' }).getByRole('option', { name: /Dummy Two/ }).click({ timeout: 20_000 });
  await page.getByRole('group', { name: 'Products' }).getByText('Glynac', { exact: true }).click();
  await page.getByRole('button', { name: /Add meeting|Save/ }).click();
  await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]+$/);
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Open in Zoom|Open recording/ }).first()).toBeVisible();
  await logout(page);
});

test('an account shows its people, hierarchy and one timeline', async ({ page }) => {
  await loginAs(page, 'Admin');
  await page.goto('/accounts');
  await expect(page.getByRole('link', { name: 'Dummy Company A' })).toBeVisible();
  await page.getByRole('link', { name: 'Dummy Company A' }).click();
  await expect(page).toHaveURL(/\/accounts\//);
  await expect(page.getByRole('heading', { name: 'Dummy Company A' })).toBeVisible();

  // People holds the list and the view by title (owner, 13 Nov 2026).
  await page.locator('main').getByRole('link', { name: /^People/ }).first().click();
  await page.getByRole('link', { name: 'By title', exact: true }).click();
  await expect(page.locator('main').getByRole('link', { name: 'Dummy One' }).first()).toBeVisible();
  await expect(page.locator('main').getByRole('link', { name: 'Dummy Two' }).first()).toBeVisible();
  // Grouped by the job title the CRM holds, not by a stance nobody could measure.
  await expect(page.getByText(/^(Executive|Leadership|Management|Other) titles$/).first()).toBeVisible();
  for (const invented of ['Champion', 'Supporter', 'Detractor']) {
    await expect(page.getByText(invented, { exact: true }), invented).toHaveCount(0);
  }

  await page.getByRole('link', { name: 'List', exact: true }).click();
  // The people table names each person's manager.
  await expect(page.locator('table tbody tr').first()).toBeVisible();
  await expect(page.locator('table')).toContainText('Dummy One');

  await page.locator('main').getByRole('link', { name: 'Activity', exact: true }).click();
  await expect(page.locator('main')).toContainText(/Email|Call|Meeting|enrolled/i);
  await logout(page);
});

test('the people view is grouped from CRM titles and holds nothing invented', async ({ page }) => {
  await loginAs(page, 'Admin');
  await page.goto('/accounts');
  await page.getByRole('link', { name: 'Dummy Company B' }).click();
  await page.waitForURL(/\/accounts\//);
  // A full navigation to the tab: a client-side push into a record page has hung on the CI runner.
  await page.goto(`${page.url().split('?')[0]}?tab=relationships`);

  // Derived from what Twenty holds, so there is nothing to edit and nothing to keep in step.
  await expect(page.getByRole('button', { name: /^Edit / })).toHaveCount(0);
  await expect(page.getByLabel('Stance')).toHaveCount(0);
  await expect(page.getByLabel('Reports to')).toHaveCount(0);
  for (const invented of ['Champion', 'Supporter', 'Neutral', 'Detractor']) {
    await expect(page.locator('main').getByText(invented, { exact: true }), invented).toHaveCount(0);
  }
  // The titles themselves are what the reader sees.
  await expect(page.locator('main')).toContainText('CEO');
  await logout(page);
});

test('Activity lists work in time order and hides administration', async ({ page }) => {
  await loginAs(page, 'Admin');
  // Something administrative to prove it is filtered out.
  await page.goto('/settings?tab=rules');
  await page.getByLabel(/Daily cap/).fill('37');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Rules saved.')).toBeVisible();

  await page.goto('/activity');
  await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
  await expect(page.locator('main')).not.toContainText('Rules saved');
  await expect(page.locator('main')).not.toContainText('dailyCap');
  // "Settings" only exists in the sidebar, never as a feed row.
  await expect(page.locator('main').getByText(/^Settings/)).toHaveCount(0);

  // Filters are real query state, applied as they change; the event type sits behind Filters.
  await page.getByRole('button', { name: /^Filters/ }).click();
  await page.getByLabel('Event type').selectOption('touch');
  await expect(page).toHaveURL(/kind=touch/);
  await expect(page.locator('main')).toContainText(/Email|Call/);
  await logout(page);
});

test('per-user views: my accounts and my relationships', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await page.goto('/home');
  await page.getByRole('link', { name: /My accounts/ }).click();
  await expect(page).toHaveURL(/\/accounts\?pod=&fo=/);
  await expect(page.getByLabel('Filter by FO').locator('option:checked')).toHaveText(/Alisa/);
  await expect(page.locator('table tbody tr').first()).toBeVisible();

  await page.goto('/home');
  await page.getByRole('link', { name: /My people/ }).click();
  await expect(page).toHaveURL(/\/people\?pod=&fo=/);
  await expect(page.getByLabel('Filter by FO').locator('option:checked')).toHaveText(/Alisa/);
  await expect(page.locator('table tbody tr').first()).toBeVisible();
  await logout(page);
});

test('the person record shows the real Twenty fields, grouped as Twenty groups them', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await page.goto('/people/dummy-01?tab=overview');
  const main = page.locator('main');

  // Contact details beside the work; the CRM's own fields in one card, filled ones only, with what
  // the CRM itself last recorded and the row's provenance in one line (owner, 13 Nov 2026).
  for (const card of ['Contact details', 'CRM profile', 'Latest in the CRM']) {
    await expect(main.getByText(card, { exact: true }), card).toBeVisible();
  }

  // The owner comes from assignedTo and podOwner, not from an invented owner field.
  await expect(main.getByText('Alisa Senior').first()).toBeVisible();
  await expect(main.getByText("Alisa's pod").first()).toBeVisible();

  // How they are classified, with every option rendered as a label rather than a constant.
  await expect(main.getByText('Tier 1').first()).toBeVisible();
  await expect(main.getByText('Prospect').first()).toBeVisible();
  await expect(main.getByText(/Bi-weekly \(was Monthly\)/)).toBeVisible();
  await expect(main.getByText('FPA Wisconsin July 2026')).toBeVisible();
  await expect(main.getByText('AY PHH post-webinar')).toBeVisible();
  await expect(main.getByText(/^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/)).toHaveCount(0);

  // Twenty's own next action, which Cadence reads and never overwrites.
  await expect(main.getByText('FU-2', { exact: true })).toBeVisible();
  await expect(main.getByText('FU 1 done, asked for the PHH one-pager.')).toBeVisible();
  await logout(page);
});

test('a recording Twenty holds on a person is added from their page, pre-filled', async ({ page }) => {
  await loginAs(page, 'Alisa');
  // Meetings lists the meetings people added; nothing is fetched or offered there by itself.
  await page.goto('/meetings');
  await expect(page.getByText('Recordings on people')).toHaveCount(0);
  await expect(page.getByText('To approve')).toHaveCount(0);

  // Adding one starts from the person record: link, account and attendee are filled in. The FO
  // still says when it happened - Twenty has no meeting time and Cadence does not invent one.
  await page.goto('/meetings/new?personId=dummy-04');
  await expect(page.getByLabel('Title')).toHaveValue(/Dummy Four/);
  await expect(page.getByLabel('Recording link')).toHaveValue(/ForBiggerMeetings\.mp4/);
  // The person is already a prospect, and whoever adds it is on the team.
  await expect(page.getByRole('list', { name: 'Prospects' })).toContainText('Dummy Four');
  await expect(page.getByRole('list', { name: 'Our team on the call' })).toContainText('Alisa Senior');
  await expect(page.locator('#main-content')).toContainText('dummy.four@dummy-b.example');
  // That link is a plain file, which a meeting no longer takes (18 Dec 2026): the form says so.
  await expect(page.getByRole('alert').filter({ hasText: 'Cadence takes only meeting recordings' })).toBeVisible();
  await logout(page);
});

test('a meeting is tagged with the products it was about', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await page.goto('/meetings');
  await page.getByRole('link', { name: /intro call/ }).first().click();
  await page.waitForURL(/\/meetings\/[0-9a-f-]+/);

  // Three products, none tagged to begin with, toggled from the record itself.
  const phh = page.getByRole('button', { name: 'PHH', exact: true });
  await expect(phh).toHaveAttribute('aria-pressed', 'false');
  await phh.click();
  await expect(phh).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Glynac', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Glynac', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // Both saves reach the server before the page is read again: on a busy runner the reload used to
  // beat the second one, and the retry then began with PHH already on.
  await page.waitForLoadState('networkidle');

  // It survives a reload, and the list shows both.
  await page.reload();
  await expect(page.getByRole('button', { name: 'PHH', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Glynac', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/meetings');
  const row = page.locator('table').first().locator('tr').filter({ hasText: 'intro call' }).first();
  await expect(row).toContainText('PHH');
  await row.getByRole('button',{name:'Show 1 more products'}).click();
  await expect(row).toContainText('Glynac');

  // Untagging takes it off again.
  await row.getByRole('link').first().click();
  await page.getByRole('button', { name: 'PHH', exact: true }).click();
  await expect(page.getByRole('button', { name: 'PHH', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await logout(page);
});
