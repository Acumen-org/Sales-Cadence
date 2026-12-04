import { afterEach, beforeEach, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { listAccounts } from '@/lib/accounts-query';
import type { SessionUser } from '@/lib/auth/current-user';
import { resetDb, seedBasics, type Basics } from './helpers/db';

/**
 * Accounts' per-account figures are worked out once and shared (4 Dec 2026), and worked out again
 * the moment something they count changes. Tests normally read them fresh; this one turns the
 * sharing on, as it is in production.
 */
let b: Basics;
const was = process.env.NODE_ENV;
const kept = globalThis as unknown as { __cadenceAccountAggregates?: unknown };
const admin = (): SessionUser => ({ ...b.users.ria, pods: [], podIds: [] });
const row = async () => (await listAccounts(admin(), { q: 'Shared' })).rows.find((r) => r.id === 'co-shared')!;

beforeEach(async () => {
  await resetDb();
  b = await seedBasics();
  kept.__cadenceAccountAggregates = undefined;
  (process.env as Record<string, string>).NODE_ENV = 'production';
  await prisma.companyCache.create({ data: { id: 'co-shared', name: 'Shared Capital', sortName: 'shared capital' } });
  await prisma.personCache.createMany({ data: [
    { id: 'p-s1', firstName: 'Sam', lastName: 'One', companyId: 'co-shared', companyName: 'Shared Capital', podOwner: 'ALISA' },
    { id: 'p-s2', firstName: 'Sue', lastName: 'Two', companyId: 'co-shared', companyName: 'Shared Capital', podOwner: 'ALISA' },
  ] });
});

afterEach(() => {
  (process.env as Record<string, string>).NODE_ENV = was ?? 'test';
  kept.__cadenceAccountAggregates = undefined;
});

it('reuses the figures while nothing changes, and works them out again when an enrollment, a touch, a person or a meeting arrives', async () => {
  expect(await row()).toMatchObject({ people: 2, inSequence: 0, replied: 0, meetings: 0 });
  const first = kept.__cadenceAccountAggregates;
  await row();
  expect(kept.__cadenceAccountAggregates).toBe(first);

  await prisma.enrollment.create({ data: { personId: 'p-s1', companyId: 'co-shared', foUserId: b.users.alisa.id, podId: b.pods.Alisa.id, sequenceId: b.sequence.id, startDate: '2026-12-01', status: 'ACTIVE' } });
  expect((await row()).inSequence).toBe(1);

  await prisma.touch.create({ data: { personId: 'p-s2', channel: 'EMAIL', direction: 'INBOUND', summary: 'Re: hello', externalId: 'shared-touch-1', occurredAt: new Date('2026-12-02T10:00:00Z') } as never });
  expect(await row()).toMatchObject({ replied: 1 });

  await prisma.personCache.create({ data: { id: 'p-s3', firstName: 'Sid', lastName: 'Three', companyId: 'co-shared', companyName: 'Shared Capital', podOwner: 'ALISA', twentyUpdatedAt: new Date() } });
  expect((await row()).people).toBe(3);

  // A person deleted in the CRM leaves the count at once.
  await prisma.personCache.update({ where: { id: 'p-s3' }, data: { deletedAt: new Date() } });
  expect((await row()).people).toBe(2);

  await prisma.meeting.create({ data: { title: 'Shared intro', sourceUrl: 'https://example.test/rec', occurredAt: new Date('2026-12-03T15:00:00Z'), companyId: 'co-shared', review: 'APPROVED' } as never });
  expect((await row()).meetings).toBe(1);
});
