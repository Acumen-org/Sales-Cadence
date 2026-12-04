import { beginStudio } from './studio-helper';
import { seedLegacyCampaign } from './legacy-campaign-fixture';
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
 * End-to-end flows an FO and a manager actually perform, against the seeded demo workspace.
 * Runs serially: later tests build on the campaign created earlier.
 */
test.describe.configure({ mode: 'serial' });

async function loginAs(page: Page, name: 'Admin' | 'Alisa' | 'Leigh' | 'Karson') {
  await page.goto('/login');
  await signInAs(page, name);
  await expect(page).toHaveURL(/\/home/);
}

async function logout(page: Page) {
  await page.getByTitle('Sign out').click();
  await expect(page).toHaveURL(/\/login/);
}

test('everyone signs in with an email and a password, and lands on Home', async ({ page }) => {
  await page.goto('/login');
  // One way in. There are no per-person shortcuts, on any deployment.
  await expect(page.getByLabel('Email')).toBeVisible();
  await expect(page.getByLabel('Password')).toBeVisible();
  await expect(page.getByRole('button', { name: /sign in as/i })).toHaveCount(0);
  // And the session can be kept on a machine one person uses, or expire in a day.
  await expect(page.getByLabel(/Keep me signed in/)).toBeVisible();

  await page.getByLabel('Email').fill('alisa@cadence.local');
  await page.getByLabel('Password').fill('wrong-password');
  await page.getByRole('button', { name: /^Sign in/ }).click();
  await expect(page.getByText(/Email or password is incorrect/i)).toBeVisible();

  await signInAs(page, 'Alisa');
  await expect(page).toHaveURL(/\/home/);
  await expect(page.getByRole('heading', { name: /Good day, Alisa/ })).toBeVisible();
  await expect(page.getByText('Calls today')).toBeVisible();
  await logout(page);
});

test('anonymous visitors are redirected to login', async ({ page }) => {
  await page.goto('/tasks');
  await expect(page).toHaveURL(/\/login\?next=/);
});

/** The new campaign form: pick people from the directory; the review runs by itself. */
test('an existing campaign remains readable after upgrading to campaign-owned outreach', async ({ page }) => {
  const id=await seedLegacyCampaign('E2E SaaStr follow-up',['dummy-01','dummy-02','dummy-03','dummy-04']);
  await loginAs(page,'Alisa'); await page.goto(`/campaigns/${id}`);
  await expect(page.getByRole('heading',{name:'E2E SaaStr follow-up'})).toBeVisible();
  await expect(page.locator('main')).toContainText('Dummy One'); await logout(page);
});

test('the same person cannot be enrolled twice', async ({ page }) => {
  await loginAs(page,'Alisa'); await page.goto('/campaigns/new');
  await page.getByLabel('Campaign name',{exact:true}).fill('Duplicate audience');
  await page.getByRole('button',{name:'PHH',exact:true}).click();
  await page.getByRole('checkbox',{name:'Alisa Senior',exact:true}).check();
  // Someone already in a campaign cannot be ticked, and the row says which campaign holds them.
  await page.getByLabel('Campaign state').selectOption('any');
  await page.getByLabel('Search people to add').fill('Dummy One');
  await expect(page.getByLabel('Select Dummy One',{exact:true})).toBeDisabled();
  await expect(page.getByRole('row',{name:/Dummy One/})).toContainText('Already in E2E SaaStr follow-up');
  await expect(page.getByRole('button',{name:'Publish campaign'})).toHaveCount(0); await logout(page);
});

test('task flow: complete an email, log a call with an outcome, skip with a bounce', async ({ page }) => {
  await loginAs(page, 'Alisa');
  // A weekend start rolls to Monday, so the first touches sit under Upcoming rather than Today.
  // Which weekend, though, is the workspace's (US Central), not the runner's: at 00:00 UTC on a
  // Saturday it is still Friday evening in Chicago and the work is under Today. Look for the
  // work rather than guessing the calendar.
  await page.goto('/tasks?tab=today&fo=');
  // The list shows once the page has hydrated; count it only then.
  await page.getByRole('link', { name: /^Today/ }).first().waitFor();
  const dueToday = await page.locator('main').getByRole('link', { name: /^Dummy \w+/ }).count();
  const tab = dueToday ? 'today' : 'upcoming';
  if (!dueToday) await page.goto(`/tasks?tab=${tab}&fo=`);
  // Something is due: the list names at least one person to reach.
  await expect(page.locator('main').getByRole('link', { name: /^Dummy \w+/ }).first()).toBeVisible();

  // Task flow, emails only. The heading is the person; the step is in the line above it.
  await page.goto(`/tasks?tab=${tab}&type=EMAIL&mode=flow`);
  await expect(page.getByText('Task flow', { exact: true }).first()).toBeVisible();
  // R07: the counter says what it counts, "1 / 5 steps, 2 other tasks".
  await expect(page.getByText(/^\d+ \/ \d+ steps?(, \d+ other tasks?)?$/).first()).toBeVisible();
  const firstPerson = (await page.locator('#main-content a[href^="/people/"]').first().textContent())!.trim();
  await expect(page.getByLabel('Email subject').first()).toBeVisible(); // template rendered
  await page.getByRole('button', { name: /^Done(: .+)?$/ }).first().click();
  await expect(page.getByRole('status').or(page.getByText(/Step \d+ of \d+/))).toBeVisible();
  // A step is one unit of work: while its LinkedIn module is open the row stays where it is.
  await page.goto(`/tasks?tab=${tab}&type=LINKEDIN`);
  await page.getByRole('link', { name: new RegExp(firstPerson) }).first().click();
  await page.getByRole('button', { name: /^Done(: .+)?$/ }).first().click();
  await expect(page.getByRole('status')).toContainText(/Done\./);

  // Now that both modules are resolved the step has moved to Done, and step 2 is generated.
  await page.goto('/tasks?tab=done');
  await expect(page.getByRole('link', { name: new RegExp(firstPerson) }).first()).toBeVisible();

  // The call is now upcoming (day 3). Log it with an outcome.
  await page.goto('/tasks?tab=upcoming&type=CALL');
  await page.getByRole('link', { name: new RegExp(firstPerson) }).first().click();
  // A call task opens on the call block: the number to ring and the script to work from.
  await expect(page.getByText('Call preparation').first()).toBeVisible();
  await page.getByRole('button', { name: 'Log call' }).click();
  await expect(page.getByText('How did the call go?')).toBeVisible();
  // submit without an outcome must be blocked
  await expect(page.getByRole('button', { name: 'Log call' }).last()).toBeDisabled();
  await page.getByText('Left voicemail').click();
  await page.getByLabel(/Call notes/).fill('Voicemail left, try again Thursday');
  await page.getByRole('button', { name: 'Log call' }).last().click();
  await expect(page.getByText(/Call logged/)).toBeVisible();

  // Skip with a bounce on another person: the enrollment ends as Bounced
  await page.goto(`/tasks?tab=${tab}&type=EMAIL`);
  const secondLink = page.locator('a[href*="task="]').filter({ hasNot: page.getByText(firstPerson, { exact: true }) }).first();
  const secondPerson = (await secondLink.getByTestId('task-person').textContent())!.trim();
  await secondLink.click();
  await page.getByRole('button', { name: /^Skip(: .+)?$/ }).first().click();
  await page.getByLabel('Why?', { exact: true }).selectOption('bounced');
  await page.getByRole('button', { name: 'Skip step' }).first().click();
  // A reason that ends the sequence asks first (2 Dec 2026), in Cadence's own dialog.
  const skipConfirm = page.getByRole('dialog').last();
  await expect(skipConfirm.getByRole('heading')).toHaveText(/^Skip this step and end .+ for .+\?$/);
  await skipConfirm.getByRole('button', { name: 'Skip and end', exact: true }).click();
  await expect(page.getByText(/Skipped and removed from the sequence \(bounced\)/)).toBeVisible();

  // Person page reflects it
  await page.goto('/people?q=' + encodeURIComponent(secondPerson.split(' ')[1] ?? secondPerson));
  await page.getByRole('link', { name: secondPerson, exact: true }).click();
  await expect(page.getByText('Bounced').first()).toBeVisible();
  await expect(page.getByText('Email bounced').first()).toBeVisible();
  // And the address it bounced from is now work waiting in Enrichment.
  await page.goto('/enrichment?q=' + encodeURIComponent(secondPerson));
  await expect(page.locator('main')).toContainText('Email needs verification');
  await logout(page);
});

test('answered call finishes the sequence as replied and shows on Home', async ({ page }) => {
  await loginAs(page, 'Alisa');
  // Today or Upcoming, by the workspace's clock rather than the runner's: see the task-flow case.
  await page.goto('/tasks?tab=today&type=EMAIL');
  const tab = (await page.locator('a[href*="task="]').count()) ? 'today' : 'upcoming';
  // Take a fresh person still on Email 1 through both step-1 tasks, then answer the call
  await page.goto(`/tasks?tab=${tab}&type=EMAIL`);
  const link = page.locator('a[href*="task="]').first();
  const person = (await link.getByTestId('task-person').textContent())!.trim();
  await link.click();
  await page.getByRole('button', { name: /^Done(: .+)?$/ }).first().click();
  await expect(page.getByText(/Done\./).first()).toBeVisible();
  await page.goto(`/tasks?tab=${tab}&type=LINKEDIN`);
  await page.getByRole('link', { name: new RegExp(person) }).first().click();
  await page.getByRole('button', { name: /^Done(: .+)?$/ }).first().click();
  await expect(page.getByText(/Done\./).first()).toBeVisible();
  await page.goto('/tasks?tab=upcoming&type=CALL');
  await page.getByRole('link', { name: new RegExp(person) }).first().click();
  await page.getByRole('button', { name: 'Log call' }).click();
  await page.getByText('Connected', { exact: true }).click();
  await page.getByRole('button', { name: 'Log call' }).last().click();
  await expect(page.getByText(/answered, so the sequence is finished as replied/)).toBeVisible();
  // Home counts this as a reply for the FO who owns the enrollment. The "Replies this week" box
  // is about inbound emails Twenty synced, so a logged call belongs in the team column, not there.
  await page.goto('/home');
  await expect(page.getByRole('heading', { name: /this week/ })).toBeVisible();
  // The enrollment's own FO gets the credit, so somebody in the pod table has a reply this week.
  // FO, This week, Replies: the third column.
  const replyCells = await page.locator('table tbody tr td:nth-child(3)').allTextContents();
  expect(replyCells.some((v) => Number(v.trim()) > 0)).toBe(true);
  // And the person is finished as replied.
  await page.goto('/people?q=' + encodeURIComponent(person.split(' ')[1] ?? person));
  await page.getByRole('link', { name: person }).click();
  // With nothing running, the overview leads with how the last engagement ended.
  await expect(page.getByRole('heading', { name: 'Last campaign' })).toBeVisible();
  await expect(page.locator('main').getByText('Finished (Replied)')).toBeVisible();
  await logout(page);
});

test('outreach is edited inside campaigns and the old library no longer opens', async ({ page }) => {
  await loginAs(page,'Admin'); await page.goto('/sequences'); await expect(page).toHaveURL(/\/campaigns$/);
  await beginStudio(page,'StudioInline');
  await expect(page.getByRole('heading',{name:'Default',exact:true})).toBeVisible();
  await page.getByLabel('Step 1 email subject').fill('Campaign-only subject');

  await expect(page.getByLabel('Step 1 email subject')).toHaveValue('Campaign-only subject');
});

test('admin saves rules; a junior FO reads only Cold outreach settings', async ({ page }) => {
  await loginAs(page, 'Admin');
  await page.goto('/settings?tab=rules');
  const cap = page.getByLabel(/Daily cap/);
  await cap.fill('35');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Rules saved.')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(/Daily cap/)).toHaveValue('35');
  await logout(page);

  await loginAs(page, 'Karson');
  await page.goto('/settings');
  // B215: anyone may read Settings > Cold outreach (read only); every other tab stays admin-only.
  await expect(page).toHaveURL(/\/settings\?tab=cold-outreach$/);
  await expect(page.getByRole('heading', { name: 'Cold outreach settings' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Rules and matching' })).toHaveCount(0);
  await page.goto('/settings?tab=rules');
  await expect(page).toHaveURL(/\/settings\?tab=cold-outreach$/);
  await expect(page.getByLabel(/Daily cap/)).toHaveCount(0);
  await page.goto('/tasks');
  // A junior has the pod and FO filters like everyone, opened on their own pod and name.
  await expect(page.getByLabel('Filter by pod')).toBeVisible();
  await page.goto('/reports');
  await expect(page).not.toHaveURL(/\/reports/);
  await logout(page);
});

test('reports and people pages render with data', async ({ page }) => {
  await loginAs(page, 'Admin');
  await page.goto('/reports');
  // One question per tab (owner, 4 Dec 2026), and the periods a leader asks for.
  for (const tab of ['Overview', 'Tier activity', 'Tier changes', 'Team', 'Campaigns', 'Calls', 'LinkedIn', 'Cold outreach']) await expect(page.locator('main').getByRole('link', { name: tab, exact: true })).toBeVisible();
  const period = page.getByRole('navigation', { name: 'Period' });
  for (const p of ['2 weeks', '1 month', '3 months', '6 months', 'Custom']) await expect(period.getByRole('link', { name: p, exact: true })).toBeVisible();
  await expect(period.getByRole('link', { name: '2 weeks', exact: true })).toHaveAttribute('aria-current', 'true');
  // Overview: five figures, the chart, what needs a look, the pods.
  for (const figure of ['Outreach sent', 'Replies', 'Reply rate', 'Meetings booked', 'Meetings held', 'Worth a look']) await expect(page.locator('main').getByText(figure, { exact: true }).first()).toBeVisible();
  for (const gone of ['By channel', 'Product performance', 'Meetings by product', 'Touches by channel']) await expect(page.locator('main').getByText(gone, { exact: true })).toHaveCount(0);
  // Dates of one's own, under Custom.
  await period.getByRole('link', { name: 'Custom', exact: true }).click();
  await page.getByLabel('From').fill('2026-01-01');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page).toHaveURL(/from=2026-01-01/);
  await expect(page.getByLabel('From')).toHaveValue('2026-01-01');
  // Tier activity: every tier, the chosen one by pod, and who was not contacted; the filters follow.
  await page.locator('main').getByRole('link', { name: 'Tier activity', exact: true }).click();
  await expect(page).toHaveURL(/tab=tiers/);
  await expect(page).toHaveURL(/from=2026-01-01/);
  await expect(page.locator('main').getByText('Every tier', { exact: true })).toBeVisible();
  await expect(page.locator('main').getByText('Tier 1 by pod', { exact: true })).toBeVisible();
  await expect(page.locator('main table:visible').getByRole('link', { name: "Alisa's pod" }).first()).toBeVisible();
  await expect(page.locator('main')).not.toContainText('No tier');
  await page.getByLabel('Tier', { exact: true }).selectOption('2');
  await expect(page).toHaveURL(/tier=2/);
  await expect(page.locator('main').getByText('Tier 2 by pod', { exact: true })).toBeVisible();
  await page.getByLabel('Pod', { exact: true }).selectOption({ label: "Alisa's pod" });
  await expect(page.locator('main').getByText("Tier 2 in Alisa's pod, by FO", { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Clear', exact: true })).toBeVisible();
  // Tier changes says since when they are on record.
  await page.locator('main').getByRole('link', { name: 'Tier changes', exact: true }).click();
  await expect(page.locator('main')).toContainText('Tier changes are recorded since');
  await expect(page.locator('main').getByText('From what to what', { exact: true })).toBeVisible();
  // Links from before the tabs land on the tab that holds what they showed.
  await page.goto('/reports?view=table&tab=pods');
  await expect(page.locator('main').getByRole('link', { name: 'Team', exact: true })).toHaveAttribute('aria-current', 'page');
  // The people list is filtered on what Twenty holds, and shows it as Twenty's own labels.
  await page.goto('/people?tier=LEVEL_1');
  await expect(page.locator('table').getByText('Tier 1', { exact: true }).first()).toBeVisible();
  await page.goto('/people?list=COLD_BD');
  // Tags show one and then +N; the rest open in place.
  const more = page.locator('table').getByRole('button', { name: /Show \d+ more tags/ });
  for (let i = 0; i < 50 && (await more.count()) > 0; i++) await more.first().click();
  await expect(page.locator('table').getByText('Cold BD', { exact: true }).first()).toBeVisible();
  // No option constant ever reaches the screen.
  await expect(page.locator('table').getByText(/^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/)).toHaveCount(0);
  await page.goto('/people?q=One');
  await page.getByRole('link', { name: 'Dummy One' }).click();
  await expect(page.getByRole('heading', { name: 'Dummy One' })).toBeVisible();
  // The record's own tabs, Overview first and selected; each carries its own live count, so
  // they are matched by prefix.
  const main = page.locator('main');
  for (const tab of [/^Overview/, /^Campaigns/, /^Tasks/, /^Activity/, /^Emails/, /^Notes/]) await expect(main.getByRole('link', { name: tab })).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Contact details' })).toBeVisible();
  // Pods are administered here (point 16): the pod table is a real table with live counts.
  await page.goto('/settings?tab=users');
  const pods = page.locator('table').nth(1);
  await expect(pods.getByRole('cell', { name: "Alisa's pod" })).toBeVisible();
  const podRow = pods.locator('tr').filter({ hasText: "Alisa's pod" }).first();
  await expect(podRow.locator('td').nth(1)).toHaveText(/^\d+$/); // contacts, from the CRM
  await expect(podRow.locator('td').nth(2)).toHaveText(/^\d+$/); // team members
  await expect(podRow).toContainText('Available');
  await logout(page);
});
