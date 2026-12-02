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
 * How the Tasks screen behaves after the rework: one action row, one panel slot, an editable
 * message, a person panel that carries the CRM record, and a task flow that is a different way
 * of working rather than the same layout with the list hidden.
 */
test.describe.configure({ mode: 'serial' });

async function loginAs(page: Page, name: 'Admin' | 'Alisa') {
  await page.goto('/login');
  await signInAs(page, name);
  await expect(page).toHaveURL(/\/home/);
}

async function logout(page: Page) {
  await page.getByTitle('Sign out').click();
  await expect(page).toHaveURL(/\/login/);
}

/**
 * Open the first task tab that has work in it. The suite shares one database, so which tab holds
 * a pending task depends on what earlier cases did; the point of these cases is the controls,
 * not which tab the work happens to be in.
 */
async function openTabWithWork(page: Page, extra = ''): Promise<string> {
  // Today first; on a weekend in the workspace's clock the first touches roll to Monday and sit
  // under Upcoming, so the calendar must not decide whether these cases can run.
  for (const tab of ['today', 'overdue', 'upcoming']) {
    await page.goto(`/tasks?tab=${tab}${extra}`);
    // The list shows once the page has hydrated; count it only then.
    await page.getByRole('link', { name: /^Today/ }).first().waitFor();
    if (await page.getByRole('button', { name: 'More', exact: true }).first().isVisible().catch(() => false)) return tab;
  }
  throw new Error(`No task tab has pending work${extra ? ` for ${extra}` : ''}; the seed or an earlier case cleared them all.`);
}

test('the header carries no counts, and no overdue banner interrupts the list', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await openTabWithWork(page);
  await expect(page.locator('main')).not.toContainText(/\d+ results? ·/);
  await expect(page.locator('main')).not.toContainText('Overdue work is never dropped');
  // The tab still reports the overdue count, which is where a count belongs.
  await expect(page.getByRole('link', { name: /^Overdue \d+$/ })).toBeVisible();
  await logout(page);
});

test('More becomes Less without moving, and everything opens in one place', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await openTabWithWork(page);

  // Measured in page coordinates: opening the panel may scroll the viewport, which is not
  // the same thing as the button moving.
  const pagePos = async (label: string) => {
    const box = await page.getByRole('button', { name: label, exact: true }).first().boundingBox();
    const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
    return { x: (box?.x ?? 0) + scroll.x, y: (box?.y ?? 0) + scroll.y };
  };

  const before = await pagePos('More');
  await page.getByRole('button', { name: 'More', exact: true }).first().click();
  const less = page.getByRole('button', { name: 'Less', exact: true }).first();
  await expect(less).toBeVisible();
  const after = await pagePos('Less');
  // Same button, same place: only the word changes.
  expect(Math.abs(after.x - before.x)).toBeLessThan(2);
  expect(Math.abs(after.y - before.y)).toBeLessThan(2);

  // The two things it reveals, both inside the one panel.
  await expect(page.getByText('End the sequence')).toBeVisible();
  await expect(page.getByText('Jump to another step')).toBeVisible();
  // Gone for good: pause, and the two "Finished (...)" buttons nobody could read.
  await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0);
  await expect(page.getByText(/Finish \(/)).toHaveCount(0);

  await less.click();
  await expect(page.getByText('End the sequence')).toHaveCount(0);
  await logout(page);
});

test('the shortcut list is gone from under the buttons', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await openTabWithWork(page);
  await expect(page.locator('main')).not.toContainText('next/previous');
  await expect(page.locator('main')).not.toContainText('Shortcuts:');
  // They still work, and the help button still lists them.
  await page.getByLabel('Help').click();
  await expect(page.getByText('Task flow shortcuts')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Task flow shortcuts')).toHaveCount(0);
  await logout(page);
});

test('the message is editable in place and the edit is kept against the task', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await openTabWithWork(page, '&type=EMAIL');
  const subject = page.getByLabel('Email subject').first();
  await expect(subject).toBeVisible();
  const original = await subject.inputValue();
  expect(original.length).toBeGreaterThan(0);

  await subject.fill('Following up after the webinar');
  const body = page.getByRole('textbox', { name: /message$/i }).first();
  await body.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' PS one more thing.');
  // The rich-text editor has to have taken the keystrokes before "was it kept?" means anything:
  // on a slow machine a click that has not focused the editor yet swallows them, and the failure
  // then reads as "the draft was not saved" when nothing was ever typed.
  await expect(body).toContainText('PS one more thing.');
  // Saved on the server against this task, not in this browser.
  await expect(page.getByRole('button', { name: 'Saved', exact: true }).first()).toBeVisible({ timeout: 15_000 });

  await page.reload();
  await expect(page.getByLabel('Email subject').first()).toHaveValue('Following up after the webinar');
  await expect(page.locator('main')).toContainText('PS one more thing.');
  await logout(page);
});

test('the person panel carries the CRM record, not a made-up stage', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await openTabWithWork(page);
  const panel = page.locator('aside');

  // "Approaching" was a label Cadence invented; it is gone.
  await expect(panel.getByText('Approaching')).toHaveCount(0);
  // What the CRM holds, in the CRM's own terms: the record, its own next action, its tags.
  for (const section of ['Contact details', 'CRM profile', 'CRM tags', 'Outreach progress', 'Recent activity']) {
    await expect(panel.getByText(section, { exact: true }).first(), section).toBeVisible();
  }
  // The CRM's own next action appears for the people who have one written in Twenty.
  await page.goto('/people/dummy-01?tab=overview');
  await expect(page.locator('main')).toContainText('FU-2');
  await openTabWithWork(page);
  // The tier is a badge on the person, reading as a label rather than the stored LEVEL_n.
  await expect(page.locator('main').getByText(/^Tier \d$/).first()).toBeVisible();
  // Option constants are never shown raw: LEVEL_2 reads "Tier 2", not "LEVEL_2".
  await expect(panel.getByText(/^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/)).toHaveCount(0);
  // The assistant has a reserved place and says plainly that no model is connected.
  await expect(panel.getByText('Cadence AI').first()).toBeVisible();
  await expect(panel.getByText('Not connected').first()).toBeVisible();
  await logout(page);
});

test('task flow is a different screen from the list', async ({ page }) => {
  await loginAs(page, 'Alisa');
  await openTabWithWork(page);
  // List: a table of tasks to pick from.
  await expect(page.getByLabel(/^Select /).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Task flow', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Task flow', exact: true }).click();
  await expect(page).toHaveURL(/mode=flow/);
  // Flow: no list, a progress rail, and a way back.
  await expect(page.getByLabel(/^Select /)).toHaveCount(0);
  await expect(page.getByText(/^Task flow$/).first()).toBeVisible();
  // R07: the counter says what it counts, "1 / 5 steps, 2 other tasks".
  await expect(page.getByText(/^\d+ \/ \d+ steps?(, \d+ other tasks?)?$/).first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to list' })).toBeVisible();
  await logout(page);
});

test('jumping to a step confirms with a toast that says only what happened', async ({ page }) => {
  await loginAs(page, 'Admin');
  // Earlier cases in the run may have cleared a tab, so work the first one that has something.
  await openTabWithWork(page);
  await page.getByRole('button', { name: 'More', exact: true }).first().click();
  await page.getByLabel('Step to jump to').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Jump' }).click();
  // The steps jumped over are never worked, so it asks first (2 Dec 2026), in Cadence's own dialog.
  const confirm = page.getByRole('dialog').last();
  await expect(confirm.getByRole('heading')).toHaveText(/^Jump .+ to step \d+\?$/);
  await expect(confirm).toContainText('A sequence only moves forward: there is no jumping back.');
  await confirm.getByRole('button', { name: 'Jump', exact: true }).click();

  const toast = page.getByRole('status');
  await expect(toast).toContainText(/Moved to step \d+\./);
  // The old message trailed "2 tasks due now.", which nobody asked for.
  await expect(toast).not.toContainText('due now');
  await logout(page);
});

test('ending a sequence asks why, warns what it does, and then stops the person', async ({ page }) => {
  await loginAs(page, 'Admin');
  await page.goto('/tasks?tab=upcoming');
  const person = await page.locator('#main-content a[href^="/people/"]').first().textContent();
  await page.getByRole('button', { name: 'More', exact: true }).first().click();
  await page.getByLabel('Why are you ending the sequence?').selectOption('not_interested');
  await page.getByRole('button', { name: 'End sequence' }).click();
  // Owner, 2 Dec 2026: ending a sequence warns first, naming the person and what happens. Cancel changes nothing.
  const confirm = page.getByRole('dialog').last();
  await expect(confirm.getByRole('heading')).toHaveText(/^End .+ for .+\?$/);
  await expect(confirm).toContainText('It shows as "Not interested" and cannot be started again from where it stopped.');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('Why are you ending the sequence?')).toHaveValue('not_interested');
  await page.getByRole('button', { name: 'End sequence' }).click();
  await page.getByRole('dialog').last().getByRole('button', { name: 'End sequence', exact: true }).click();
  await expect(page.getByRole('status')).toContainText(/Sequence ended/);

  // That person no longer has work due. Scoped to the list: their name still appears in the
  // "colleagues" list of whoever is selected next, which is correct.
  await page.goto('/tasks?tab=upcoming');
  if (person) await expect(page.getByLabel(`Select ${person.trim()}`)).toHaveCount(0);
  await logout(page);
});

test('a task that is not in this view is never silently swapped for another', async ({ page }) => {
  await loginAs(page, 'Alisa');
  // The person on the first row of the tab with work, and their task id.
  const tab = await openTabWithWork(page);
  const first = page.locator('#main-content a[href*="task="]').first();
  const href = (await first.getAttribute('href'))!;
  const taskId = new URL(href, 'http://x').searchParams.get('task')!;
  const person = (await first.getByTestId('task-person').textContent())!.trim();

  // Asking for that task from a tab it is not in must open that task, not the first row of the tab.
  await page.goto(`/tasks?tab=done&task=${taskId}`);
  await expect(page.locator('main')).toContainText(person);
  await expect(page.getByText(/not in/i).first()).toBeVisible();

  // And a task that does not exist says so rather than opening somebody else's.
  await page.goto(`/tasks?tab=${tab}&task=00000000-0000-0000-0000-000000000000`);
  await expect(page.getByText(/not in your list any more/i)).toBeVisible();
  await logout(page);
});
