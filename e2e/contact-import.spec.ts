import { expect, test, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';

/**
 * Import contacts with Cadence AI (owner, 8 Dec 2026), in the browser: the window's four steps against
 * the stand-in model server (CADENCE_AI_URL in playwright.config.ts). Nothing reaches Cold outreach
 * before Confirm; the window cannot be escaped, only discarded; owners are required; the cold campaign
 * studio takes what was imported into its contacts.
 */
test.describe.configure({ mode: 'serial' });

const db = new PrismaClient({ datasourceUrl: `postgresql://postgres:postgres@localhost:${process.env.E2E_DB_PORT ?? '5435'}/cadence` });
test.afterAll(async () => db.$disconnect());
const stamp = Date.now() % 1_000_000;

async function signIn(page: Page, email: string, password = 'password123') {
  await page.context().clearCookies();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: /^Sign in/ }).click();
  await page.waitForURL(/\/home/);
}

const csv = (rows: string[][]) => rows.map((r) => r.join(',')).join('\n');

test('a rep imports a spreadsheet: read, checked, owned by them, and added only on confirm', async ({ page }) => {
  const file = csv([
    ['First Name', 'Last Name', 'Email', 'Firm', 'Title'],
    ['Imani', `Grant${stamp}`, `imani${stamp}@grant-wealth.com`, 'Grant Wealth', 'Partner'],
    ['Theo', `Marsh${stamp}`, `theo${stamp}@marsh-capital.com`, 'Marsh Capital', 'CIO'],
    ['Ana', 'Ours', `ana${stamp}@acumen-strategy.com`, 'Acumen Strategy', 'Analyst'],
  ]);
  await signIn(page, 'alisa@cadence.local');
  await page.goto('/cold-outreach');
  await page.getByRole('button', { name: 'Import a file' }).click();
  const win = page.getByRole('dialog', { name: 'Import contacts' });
  await expect(win.getByText('Nothing is added until you confirm.')).toBeVisible();

  // Escape does not close it once a file is in: it asks to discard.
  await win.getByLabel('Choose a file').setInputFiles({ name: 'attendees.csv', mimeType: 'text/csv', buffer: Buffer.from(file) });
  await win.getByRole('button', { name: 'Read with Cadence AI' }).click();
  await expect(win.getByText(/Read 3 people from attendees\.csv/)).toBeVisible({ timeout: 30_000 });
  await expect(win.getByRole('row').filter({ hasText: 'Ours' })).toContainText('One of our own people or firms');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Discard this import?' })).toBeVisible();
  await page.getByRole('button', { name: 'Keep going' }).click();
  expect(await db.sandboxContact.count({ where: { lastName: `Grant${stamp}` } })).toBe(0);

  await win.getByRole('button', { name: 'Next: owners' }).click();
  await expect(win.getByText(/Who owns the 2 new contacts/)).toBeVisible();
  await win.getByLabel(/^Me/).check();
  await win.getByRole('button', { name: 'Next: confirm' }).click();
  await expect(win.getByText(/2 new contacts go into Cold outreach/)).toBeVisible();
  expect(await db.sandboxContact.count({ where: { lastName: `Grant${stamp}` } })).toBe(0);
  await win.getByRole('button', { name: 'Add 2 contacts' }).click();
  await expect(win.getByText('Added 2 contacts.')).toBeVisible();
  const alisa = await db.user.findUniqueOrThrow({ where: { email: 'alisa@cadence.local' } });
  const made = await db.sandboxContact.findFirstOrThrow({ where: { lastName: `Grant${stamp}` } });
  expect(made).toMatchObject({ source: 'CSV', ownerId: alisa.id });
  await win.getByRole('button', { name: 'Close' }).click();
  await expect(win).toBeHidden();
});

test('an admin cannot own contacts: the window needs FOs before it goes on, and shares them out', async ({ page }) => {
  const text = [`Rosa Vance${stamp}, Wealth Advisor, Vance Partners, rosa${stamp}@vance-partners.com, (312) 555-0199`, `Ben Hale${stamp}, Advisor, Hale Group, ben${stamp}@hale-group.com`].join('\n');
  await signIn(page, 'admin@cadence.local', 'admin12345');
  await page.goto('/cold-outreach');
  await page.getByRole('button', { name: 'Import a file' }).click();
  const win = page.getByRole('dialog', { name: 'Import contacts' });
  await win.getByLabel(/Or paste the text/).fill(text);
  await win.getByRole('button', { name: 'Read with Cadence AI' }).click();
  await expect(win.getByText(/Read 2 people/)).toBeVisible({ timeout: 30_000 });
  await win.getByRole('button', { name: 'Next: owners' }).click();
  await expect(win.getByLabel(/^Me/)).toBeDisabled();
  await expect(win.getByText(/Admins do not own cold contacts/)).toBeVisible();
  const next = win.getByRole('button', { name: 'Next: confirm' });
  await expect(next).toBeDisabled();
  await win.getByRole('button', { name: 'All of them' }).click();
  await expect(next).toBeEnabled();
  await next.click();
  await win.getByRole('button', { name: 'Add 2 contacts' }).click();
  await expect(win.getByText('Added 2 contacts.')).toBeVisible();
  const owned = await db.sandboxContact.findMany({ where: { lastName: { in: [`Vance${stamp}`, `Hale${stamp}`] } }, select: { ownerId: true } });
  expect(owned.every((c) => c.ownerId)).toBe(true);
});

test('starting a cold campaign: the imported people become its contacts, and their owner one of the FOs who run it', async ({ page }) => {
  await signIn(page, 'alisa@cadence.local');
  await page.goto('/campaigns/new?audience=cold');
  await page.getByLabel('Campaign pod').selectOption({ label: "Alisa's pod" });
  const contacts = page.getByRole('heading', { name: /Your contacts/ });
  await expect(contacts).toContainText('0');
  await page.getByRole('button', { name: 'Import a file' }).click();
  const win = page.getByRole('dialog', { name: 'Import contacts' });
  await expect(win.getByRole('heading', { name: 'Import contacts into this campaign' })).toBeVisible();
  await win.getByLabel(/Or paste the text/).fill([`Dana Pike${stamp}, Partner, Pike Wealth, dana${stamp}@pike-wealth.com`, `Eli Moss${stamp}, CIO, Moss Capital, eli${stamp}@moss-capital.com`].join('\n'));
  await win.getByRole('button', { name: 'Read with Cadence AI' }).click();
  await expect(win.getByText(/Read 2 people/)).toBeVisible({ timeout: 30_000 });
  await win.getByRole('button', { name: 'Next: owners' }).click();
  await expect(win.getByText("Pod: Alisa's pod (the campaign's)")).toBeVisible();
  await win.getByLabel(/^Me/).check();
  await win.getByRole('button', { name: 'Next: confirm' }).click();
  await win.getByRole('button', { name: 'Add 2 to the campaign' }).click();
  await expect(win.getByText('Added 2 contacts.')).toBeVisible({ timeout: 60_000 });
  await win.getByRole('button', { name: 'Close' }).click();
  await expect(contacts).toContainText('2');
  await expect(page.getByRole('checkbox', { name: 'Alisa Senior' })).toBeChecked();
});

test('discarding adds nothing', async ({ page }) => {
  await signIn(page, 'alisa@cadence.local');
  await page.goto('/cold-outreach');
  await page.getByRole('button', { name: 'Import a file' }).click();
  const win = page.getByRole('dialog', { name: 'Import contacts' });
  await win.getByLabel(/Or paste the text/).fill(`Cara Dune${stamp}, Partner, Dune Wealth, cara${stamp}@dune-wealth.com`);
  await win.getByRole('button', { name: 'Read with Cadence AI' }).click();
  await expect(win.getByText(/Read 1 person/)).toBeVisible({ timeout: 30_000 });
  await win.getByRole('button', { name: 'Discard import' }).click();
  await page.getByRole('dialog', { name: 'Discard this import?' }).getByRole('button', { name: 'Discard' }).click();
  await expect(win).toBeHidden();
  expect(await db.sandboxContact.count({ where: { lastName: `Dune${stamp}` } })).toBe(0);
});
