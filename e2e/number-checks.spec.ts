import { expect, test, type Page } from '@playwright/test';

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: /^Sign in/ }).click();
  await page.waitForURL(/\/home/);
}

/**
 * "Think this is wrong?" (owner, 30 October 2026): whoever adds a meeting can say a prospect's
 * meeting number looks wrong; Biz Ops (or an admin) sees it under Tickets, sets
 * the number on the right meeting, and closes it with what they found.
 */
test('a doubted meeting number reaches Biz Ops, who sets it and closes the check', async ({ page }) => {
  await signIn(page, 'alisa@cadence.local', 'password123');
  await page.goto('/meetings/new');
  // Recorded: a meeting with no link waits for approval and has no number until then (owner, 21 Nov 2026).
  await page.getByLabel('Recording link').fill(`https://acme.zoom.us/rec/share/e2e-number-check-${test.info().retry}`);
  await page.getByLabel('Title').fill('E2E number check');
  await page.getByLabel('Date', { exact: true }).fill('2026-10-02');
  await page.getByRole('combobox', { name: 'Find a prospect in the CRM' }).fill('Dummy Three');
  await page.getByRole('listbox', { name: 'Find a prospect in the CRM results' }).getByRole('option', { name: /Dummy Three/ }).click({ timeout: 20_000 });
  const prospects = page.getByRole('list', { name: 'Prospects' });
  await expect(prospects.getByText(/^\d+(st|nd|rd|th) meeting$/)).toBeVisible();

  // Two questions, either is enough; it goes to Biz Ops with the prospect, the number and the day.
  await prospects.getByRole('button', { name: 'Think the number for Dummy Three is wrong?' }).click();
  const check = page.getByRole('group', { name: 'Number check for Dummy Three' });
  await expect(check.getByRole('button', { name: 'Send to Biz Ops' })).toBeDisabled();
  await check.getByLabel('What should it be?').fill('3');
  await check.getByLabel('What do you know?').fill('Two calls before Cadence');
  await check.getByRole('button', { name: 'Send to Biz Ops' }).click();
  await expect(prospects.getByText('Sent to Biz Ops')).toBeVisible();

  await page.getByRole('group', { name: 'Products' }).getByText('Acubooth', { exact: true }).click();
  await page.getByRole('button', { name: 'Add meeting', exact: true }).click();
  await expect(page).toHaveURL(/\/meetings\/[0-9a-f-]+$/);
  await page.getByTitle('Sign out').click();
  await expect(page).toHaveURL(/\/login/);

  await signIn(page, 'admin@cadence.local', 'admin12345');
  // The open check counts on Tickets in the sidebar (D4: every kind of open ticket is listed there),
  // and the Tickets list shows it beside the other kinds.
  await expect(page.locator('aside').getByRole('link', { name: /Tickets/ })).toContainText(/\d/);
  // Meetings no longer has its own Number checks list (owner, 9 Nov 2026): Tickets is the one place.
  await page.goto('/meetings');
  await expect(page.getByRole('link', { name: /Number checks/ })).toHaveCount(0);
  // /meetings/checks is gone (owner, 20 Nov 2026): old links land on Tickets.
  await page.goto('/meetings/checks');
  await expect(page).toHaveURL(/\/tickets$/);
  const row = page.getByRole('row').filter({ hasText: 'Dummy Three' }).filter({ hasText: 'Two calls before Cadence' }).first();
  await expect(row).toContainText('Meeting number');
  await row.getByRole('link', { name: 'Look into it', exact: true }).click();
  await expect(page).toHaveURL(/\/tickets\/checks\/[0-9a-f-]+$/);
  // An old link to the check lands on the same check under Tickets.
  const checkUrl = page.url();
  await page.goto(checkUrl.replace('/tickets/checks/', '/meetings/checks/'));
  await expect(page).toHaveURL(checkUrl);

  // Set on the meeting it was raised about; the meetings after it count on from there.
  const number = page.getByLabel(/^Number for E2E number check/);
  await number.fill('3');
  await number.locator('xpath=..').getByRole('button', { name: 'Set' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'E2E number check' })).toContainText('3rd meeting');
  await expect(page.getByText('Set by Biz Ops').first()).toBeVisible();

  await page.getByLabel('What you found').fill('Confirmed two calls in September.');
  await page.getByRole('button', { name: 'Close check' }).click();
  await expect(page).toHaveURL(/\/tickets$/);
  await page.goto('/tickets?tab=closed');
  await expect(page.getByRole('row').filter({ hasText: 'Dummy Three' }).first()).toContainText('Confirmed two calls in September.');
});
