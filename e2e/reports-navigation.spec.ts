import { expect, test, type Page } from '@playwright/test';

/*
 * Reports answers every click at once (owner, 4 Dec 2026: "every single button and thing in reports
 * section is slow or does not load properly"). Here the server is made slow on purpose: the clicked
 * tab, period or filter must show as chosen straight away, the report must say it is loading, and
 * clicks made before the last one landed must all be kept.
 */

async function signIn(page: Page, email: string, password = 'password123') {
  await page.context().clearCookies();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: /^Sign in/ }).click();
  await page.waitForURL(/\/home/);
}

const busy = (page: Page) => page.locator('[aria-busy="true"]');

test('Reports: a click shows at once while a slow server reads, and quick clicks are all kept', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signIn(page, 'admin@cadence.local', 'admin12345');
  await page.goto('/reports?pod=&fo=');
  await page.route(/\/reports\?.*_rsc=/, async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  const main = page.locator('main');

  // A tab: open at once, the report dimmed under Cadence's mark until it lands.
  await main.getByRole('link', { name: 'Tier activity', exact: true }).click();
  await expect(main.locator('a[aria-current="page"]').first()).toHaveText('Tier activity', { timeout: 500 });
  await expect(page.getByText('Loading report…')).toBeAttached();
  await expect(page).toHaveURL(/tab=tiers/);
  await expect(busy(page)).toHaveCount(0);

  // A filter keeps the choice shown instead of springing back while it is read.
  const pod = page.getByLabel('Pod', { exact: true });
  const value = (await pod.locator('option').nth(1).getAttribute('value'))!;
  await pod.selectOption(value);
  await expect(pod).toHaveValue(value, { timeout: 500 });
  await expect(page).toHaveURL(new RegExp(`pod=${value}`));
  await expect(busy(page)).toHaveCount(0);

  // A period, then at once the tier: both are kept.
  await main.getByRole('navigation', { name: 'Period' }).getByRole('link', { name: '3 months', exact: true }).click();
  await expect(main.getByRole('navigation', { name: 'Period' }).locator('a[aria-current="true"]')).toHaveText('3 months', { timeout: 500 });
  await page.getByLabel('Tier', { exact: true }).selectOption('2');
  await expect(page).toHaveURL(/tier=2/);
  await expect(busy(page)).toHaveCount(0);
  const q = new URL(page.url()).searchParams;
  expect(q.get('pod')).toBe(value);
  expect(q.get('tab')).toBe('tiers');
  await expect(main.getByRole('navigation', { name: 'Period' }).locator('a[aria-current="true"]')).toHaveText('3 months');

  // Two tabs in a row: the last one is where it lands.
  await main.getByRole('link', { name: 'Team', exact: true }).click();
  await main.getByRole('link', { name: 'Calls', exact: true }).click();
  await expect(page).toHaveURL(/tab=calls/);
  await expect(busy(page)).toHaveCount(0);
  await expect(main.locator('a[aria-current="page"]').first()).toHaveText('Calls');
  expect(new URL(page.url()).searchParams.get('pod')).toBe(value);
  expect(errors).toEqual([]);
});

test('Reports: Products shows each product, and Tier changes lists the moves From one tier To another', async ({ page }) => {
  await signIn(page, 'admin@cadence.local', 'admin12345');
  await page.goto('/reports?tab=products&pod=&fo=');
  const results = page.locator('section', { hasText: 'Results by product' });
  for (const name of ['PHH', 'Acubooth', 'Glynac']) await expect(results.getByRole('cell', { name, exact: true })).toBeVisible();
  await expect(page.getByText('Interest in each product', { exact: true })).toBeVisible();

  await page.goto('/reports?tab=tier-changes&pod=&fo=');
  const list = page.locator('section', { hasText: 'Contacts whose tier changed' });
  // Picked one after the other at once: both are kept.
  await page.getByLabel('From tier').selectOption('4');
  await page.getByLabel('To tier').selectOption('1');
  await expect(page).toHaveURL(/move=4-1/);
  await expect(busy(page)).toHaveCount(0);
  await expect(list.getByText('No contacts moved from Tier 4 to Tier 1 in this period.')).toBeVisible();
  await list.getByRole('link', { name: 'Clear', exact: true }).click();
  await expect(page).not.toHaveURL(/move=/);
  await expect(page.getByLabel('From tier')).toHaveValue('');
});
