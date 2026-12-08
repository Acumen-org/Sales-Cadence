import { expect, test, type Page } from '@playwright/test';
import { PrismaClient } from '@prisma/client';

/**
 * Meetings from Baserow: what goes wrong is a ticket for Biz Ops, not an error in Settings (owner, 8 Dec
 * 2026). The worker does not reach a Baserow here, so the tickets it would raise are written as it
 * writes them: a held row with what is wrong and where to put it right, and a connection that stopped.
 */

const db = new PrismaClient({ datasourceUrl: `postgresql://postgres:postgres@localhost:${process.env.E2E_DB_PORT ?? '5435'}/cadence` });
const TABLE = 990001;
const ROW = 456;

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: /^Sign in/ }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

test.afterAll(async () => { await db.$disconnect(); });

test('a held Baserow row is a well described ticket that Biz Ops work and close, and Settings shows no errors', async ({ page }) => {
  await db.ticket.deleteMany({ where: { kind: { in: ['BASEROW_ROW', 'BASEROW_CONNECTION'] } } });
  await db.baserowMeetingRow.deleteMany({ where: { tableId: TABLE } });
  const problems = [
    { text: 'Booked By is Shrutkirti, who is Biz Ops, so the booker is the prospect\'s owner in the CRM, and the prospects here have different owners there (Alyssa, Francisca Vivan)', fix: 'In the CRM, give the prospects the same owner (the FO who booked it), or in Baserow put that FO\'s username in Booked By. Or add the meeting by hand in Meetings and choose who booked it there: Cadence then links this row to it and closes this ticket.' },
    { text: 'Product "Tollbooth" is not one of PHH, Acubooth, Glynac', fix: 'In Baserow, set Product to PHH, Acubooth or Glynac.' },
  ];
  const ticket = await db.ticket.create({ data: {
    kind: 'BASEROW_ROW', note: problems.map((p) => p.text).join('; '),
    details: { scope: 'row', tableId: TABLE, rowId: ROW, title: 'E2E Uwe Schillhorn - PHH Meeting with Alisa', problems, heldSince: new Date().toISOString(), cells: {
      title: 'E2E Uwe Schillhorn - PHH Meeting with Alisa', date: 'Monday, December 7, 2026 at 11:00 AM CT', bookedBy: 'Shrutkirti Parasher', team: 'Alisa Kolodizner',
      prospects: 'Uwe Schillhorn (uwe@prairie.example), Jeff Story (jeff@story.example)', products: 'Tollbooth', outcome: 'recording_available', recording: 'https://teams.microsoft.com/l/meetingrecap?driveId=b!x&driveItemId=y',
    } },
  } });
  await db.baserowMeetingRow.create({ data: { tableId: TABLE, rowId: ROW, status: 'WAITING', problem: true, reason: ticket.note, title: 'E2E Uwe Schillhorn - PHH Meeting with Alisa', ticketId: ticket.id } });
  const connection = await db.ticket.create({ data: {
    kind: 'BASEROW_CONNECTION', note: 'Baserow refused the token: it is wrong, was deleted, or may not read table 2847.',
    details: { scope: 'connection', error: 'Baserow refused the token: it is wrong, was deleted, or may not read table 2847.', fix: 'An admin makes a new database token in Baserow (under Database tokens, with read access to the meetings table), pastes it in Settings > Meetings and email > Meetings from Baserow, and presses Save and check.', since: new Date(Date.now() - 45 * 60_000).toISOString() },
  } });

  // Biz Ops find both in Tickets, raised by Cadence.
  await signIn(page, 'bea@cadence.local', 'password123');
  await page.goto('/tickets');
  const rowLine = page.getByRole('row').filter({ hasText: 'E2E Uwe Schillhorn' });
  await expect(rowLine).toContainText('Meeting from Baserow');
  await expect(rowLine).toContainText(`Baserow row ${ROW}`);
  await expect(rowLine).toContainText('Cadence');
  await expect(page.getByRole('row').filter({ hasText: 'Meetings from Baserow' })).toContainText('Baserow connection');

  // The ticket: each thing wrong, where to put it right, and the row as read.
  await rowLine.getByRole('link', { name: 'Look into it' }).click();
  await expect(page).toHaveURL(new RegExp(`/tickets/${ticket.id}$`));
  const main = page.locator('main');
  await expect(main.getByText('What needs putting right')).toBeVisible();
  await expect(main.getByText(`1. ${problems[0].text}`)).toBeVisible();
  await expect(main.getByText(`2. ${problems[1].text}`)).toBeVisible();
  await expect(main.getByText('Where to put it right:').first()).toBeVisible();
  await expect(main.getByText('The row in Baserow')).toBeVisible();
  await expect(main.getByText('Shrutkirti Parasher')).toBeVisible();
  await expect(main.getByRole('link', { name: /meetingrecap/ })).toBeVisible();
  await expect(main.getByText(/^Cadence, /)).toBeVisible();
  await page.screenshot({ path: 'test-results/baserow-row-ticket.png', fullPage: true });

  // Leaving the row out needs a note and a confirmation, and closes the ticket.
  await main.getByLabel('Why it should not be a meeting').fill('A test row for the e2e suite');
  await main.getByRole('button', { name: 'Leave the row out and close' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Leave it out' }).click();
  await expect(page).toHaveURL(/\/tickets$/);
  expect(await db.baserowMeetingRow.findUniqueOrThrow({ where: { tableId_rowId: { tableId: TABLE, rowId: ROW } } })).toMatchObject({ status: 'SKIPPED', reason: 'Left out by Bea Ops when closing its ticket: A test row for the e2e suite' });
  await page.goto(`/tickets/${ticket.id}`);
  await expect(main.getByText('Row left out')).toBeVisible();

  // The connection ticket closes itself: no form to close it.
  await page.goto(`/tickets/${connection.id}`);
  await expect(main.getByText('What is wrong')).toBeVisible();
  await expect(main.getByText(/^An admin makes a new database token/)).toBeVisible();
  await expect(main.getByText('This ticket closes itself once Cadence reads the Baserow table again.')).toBeVisible();
  await expect(main.getByRole('button', { name: /close/i })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/baserow-connection-ticket.png', fullPage: true });
  await page.getByTitle('Sign out').click();

  // Settings shows where things stand and points to the ticket; no error text, no list of reasons.
  await signIn(page, 'admin@cadence.local', 'admin12345');
  await page.goto('/settings?tab=meetings');
  const card = page.locator('section', { has: page.getByRole('heading', { name: 'Meetings from Baserow' }) });
  await expect(card.getByText('Rows not added yet')).toHaveCount(0);
  await expect(card.getByText('Last error')).toHaveCount(0);
  await expect(card.getByText(/refused the token/)).toHaveCount(0);
  await card.screenshot({ path: 'test-results/baserow-settings-card.png' });

  await db.ticket.deleteMany({ where: { id: { in: [ticket.id, connection.id] } } });
  await db.baserowMeetingRow.deleteMany({ where: { tableId: TABLE } });
});
