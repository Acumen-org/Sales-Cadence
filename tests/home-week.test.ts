import { beforeAll, describe, expect, it } from 'vitest';
import type { Role } from '@prisma/client';
import { prisma } from '@/lib/db';
import { SYSTEM_ACTOR } from '@/lib/audit';
import type { SessionUser } from '@/lib/auth/current-user';
import { buildHome, weekTotal } from '@/lib/home-query';
import { myOwnershipCounts } from '@/lib/accounts-query';
import { workWeekRange } from '@/lib/dates';
import { enrollPeople } from '@/lib/engine';
import { completeTask } from '@/lib/engine/tasks';
import { overdueByPerson } from '@/lib/overdue-by-person';
import { resetDb, seedBasics, type Basics } from './helpers/db';

// 2026-09-08 is a Tuesday, so this working week is Mon 7th to Sun 13th.
const TUESDAY = new Date('2026-09-08T10:00:00Z');

function sessionUser(
  u: { id: string; email: string; name: string; role: Role; timezone: string; twentyMemberId: string | null; dailyCap: number | null },
  podIds: string[],
): SessionUser {
  return { id: u.id, email: u.email, name: u.name, role: u.role, timezone: u.timezone, twentyMemberId: u.twentyMemberId, dailyCap: u.dailyCap, podIds, pods: podIds.map((id) => ({ id, name: id })) };
}

describe('home', () => {
  let b: Basics;

  beforeAll(async () => {
    await resetDb();
    b = await seedBasics();
    // person-01 is Alisa's in the mock fixture, enrolled with her as the FO.
    await enrollPeople(
      { personIds: ['person-01'], sequenceId: b.sequence.id, podId: b.pods.Alisa.id, startDate: '2026-09-07', assignment: { mode: 'FIXED', foUserId: b.users.alisa.id }, actor: SYSTEM_ACTOR },
      { now: TUESDAY },
    );
  });

  it('counts today, overdue and upcoming per channel, and people rather than tasks', async () => {
    const alisa = sessionUser(b.users.alisa, [b.pods.Alisa.id]);
    const home = await buildHome(alisa, TUESDAY);
    expect(home.today).toBe('2026-09-08');
    // Day 1 of the default sequence is one email and one LinkedIn connect, both for one person:
    // two modules on the channel strip, one touchpoint in the headline - the same unit the Tasks
    // tabs and the sidebar badge count, so every figure on the way to the list agrees.
    const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);
    expect(sum(home.my.today) + sum(home.my.overdue)).toBe(2);
    expect(home.my.overdueTotal + home.my.todayTotal).toBe(1);
    expect(home.my.peopleToReachToday + (home.my.overdueTotal ? 1 : 0)).toBeGreaterThan(0);
  });

  it('labels the week Monday to Sunday in the user timezone', async () => {
    const home = await buildHome(sessionUser(b.users.alisa, [b.pods.Alisa.id]), TUESDAY);
    expect([home.week.from, home.week.to]).toEqual(['2026-09-07', '2026-09-13']);
    expect(home.week.fromInstant).toEqual(workWeekRange('2026-09-08', 'Europe/London').fromInstant);
    // A Sunday belongs to the week that started the Monday before, not to a fresh empty week.
    expect(workWeekRange('2026-09-13', 'Europe/London').from).toBe('2026-09-07');
    expect(workWeekRange('2026-09-14', 'Europe/London').from).toBe('2026-09-14');
  });

  it('shows what is next as one row per person and step, with the campaign it belongs to', async () => {
    const alisa = sessionUser(b.users.alisa, [b.pods.Alisa.id]);
    const home = await buildHome(alisa, TUESDAY);
    // Day 1 of the default sequence is an email and a LinkedIn connect for one person: one row.
    expect(home.my.nextTasks).toHaveLength(1);
    expect(home.my.nextTasks[0]).toEqual(expect.objectContaining({ name: expect.any(String), actions: expect.arrayContaining(['EMAIL']) }));
    expect(home.my.nextForTeam).toBe(false);
    // An admin with no work of their own sees the team's next steps, with whose they are.
    const admin = await buildHome(sessionUser(b.users.ria, []), TUESDAY);
    expect(admin.my.nextForTeam).toBe(true);
    expect(admin.my.nextTasks[0]).toEqual(expect.objectContaining({ fo: 'Alisa Marsh' }));
  });

  it('counts what a user owns: accounts and relationships', async () => {
    const alisa = sessionUser(b.users.alisa, [b.pods.Alisa.id]);
    const mine = await myOwnershipCounts(alisa);
    const owned = await prisma.personCache.count({ where: { deletedAt: null, ownerMemberId: 'wm-alisa' } });
    expect(mine.relationships).toBe(owned);
    expect(mine.accounts).toBeGreaterThan(0);

    // Owning an account with nobody in it still counts as an account.
    const empty = await prisma.companyCache.create({ data: { id: 'co-empty', name: 'Empty Co', ownerMemberId: 'wm-alisa' } });
    expect((await myOwnershipCounts(alisa)).accounts).toBe(mine.accounts + 1);
    await prisma.companyCache.delete({ where: { id: empty.id } });

    const home = await buildHome(alisa, TUESDAY);
    expect(home.my.accounts).toBe(mine.accounts);
    expect(home.my.relationships).toBe(mine.relationships);
  });

  it('reports the team board on this week, not a rolling window', async () => {
    // Finish one task inside this week and one before it.
    const tasks = await prisma.task.findMany({ where: { foUserId: b.users.alisa.id, state: 'PENDING' }, orderBy: { actionIndex: 'asc' } });
    await completeTask({ taskId: tasks[0].id, source: 'MANUAL' }, { actor: SYSTEM_ACTOR, now: TUESDAY });
    await prisma.task.update({ where: { id: tasks[1].id }, data: { state: 'DONE', completedAt: new Date('2026-08-30T10:00:00Z') } });

    const admin = sessionUser(b.users.ria, []);
    const home = await buildHome(admin, TUESDAY);
    const row = home.team.find((t) => t.id === b.users.alisa.id)!;
    expect(row.name).toBe('Alisa Marsh');
    expect(row.done).toBe(1); // the August one is last week
    // The week's total is exactly its parts: done, overdue, due today and later this week.
    expect(weekTotal(row)).toBe(row.done + row.overdue + row.today + row.later);
    expect(weekTotal(row)).toBe(1);
    // B032: admins see everyone with anything this week; a rep with nothing simply has no row.
    expect(home.team.map((t) => t.id)).not.toContain(b.users.leigh.id);
    // FOs only: an admin carries no outreach and is not a row.
    expect(home.team.some((t) => t.id === b.users.ria.id)).toBe(false);
  });

  it('credits replies and meetings to the FO whose enrollment they belong to', async () => {
    const enrollment = await prisma.enrollment.findFirstOrThrow({ where: { personId: 'person-01' } });
    await prisma.enrollment.update({
      where: { id: enrollment.id },
      data: { repliedAt: new Date('2026-09-09T09:00:00Z'), meetingAt: new Date('2026-09-10T14:00:00Z'), status: 'MEETING' },
    });
    // Meetings are the ones recorded in Meetings, credited to whoever booked them, held this week
    // up to today: a meeting carries its day only (midday, Central time).
    await prisma.meeting.create({ data: { title: 'Intro', sourceUrl: 'https://example.com/rec/home', occurredAt: new Date('2026-09-08T17:00:00Z'), bookedById: b.users.alisa.id } });
    await prisma.meeting.create({ data: { title: 'Thursday', sourceUrl: 'https://example.com/rec/thu', occurredAt: new Date('2026-09-10T17:00:00Z'), bookedById: b.users.alisa.id } });
    await prisma.meeting.create({ data: { title: 'Last week', sourceUrl: 'https://example.com/rec/old', occurredAt: new Date('2026-09-03T14:00:00Z'), bookedById: b.users.alisa.id } });
    await prisma.touch.create({ data: { personId: 'person-01', channel: 'EMAIL', direction: 'INBOUND', occurredAt: new Date('2026-09-09T09:00:00Z'), summary: 'Reply: Re: intro', externalId: 'message:home-week:person:person-01' } });
    const admin = sessionUser(b.users.ria, []);
    const home = await buildHome(admin, TUESDAY);
    const mine = home.team.find((t) => t.id === b.users.alisa.id)!;
    expect(mine.replies).toBe(1);
    expect(mine.meetings).toBe(1);
    // Nobody else gets the credit.
    expect(home.team.filter((t) => t.replies > 0)).toHaveLength(1);
  });

  // A junior reads the same board as everyone: the colleagues with work this week. B032 (owner, 3 Nov):
  // nobody is named for having nothing, so Karson, with no work, has no row, and no idle line names him.
  it('gives a junior the same board as everyone: colleagues with work, and no row for nothing (B032)', async () => {
    const home = await buildHome(sessionUser(b.users.karson, [b.pods.Alisa.id]), TUESDAY);
    expect(home.team.map((t) => t.id)).not.toContain(b.users.karson.id);
    expect(home.team.map((t) => t.id)).toContain(b.users.alisa.id);
    expect(home.needsReview).toBe(0);
  });

  it("the team board's red overdue figure is the count the person's Overdue tab shows (owner, 4 Dec 2026)", async () => {
    const person = await prisma.personCache.findFirstOrThrow({ where: { id: { not: 'person-01' } }, orderBy: { id: 'asc' } });
    const e = await prisma.enrollment.create({ data: { personId: person.id, sequenceId: b.sequence.id, foUserId: b.users.alisa.id, podId: b.pods.Alisa.id, status: 'ACTIVE', startDate: '2026-08-31', audience: 'CRM', currentStep: 0 } });
    const open = await prisma.task.create({ data: { enrollmentId: e.id, foUserId: b.users.alisa.id, stepIndex: 1, stepId: 's1', stepDay: 1, actionIndex: 0, actionId: 's1-0', action: 'EMAIL', label: 'EMAIL', dueDate: '2026-09-01', dueAt: new Date('2026-09-01T15:00:00Z'), plannedDate: '2026-09-01' } });
    // A reply waiting since last week is overdue work in Tasks, so on the board too.
    await prisma.linkedInFollowUp.create({ data: { kind: 'EMAIL_REPLY', trigger: 'replied', triggeredAt: new Date('2026-09-03T12:00:00Z'), personId: person.id, foUserId: b.users.alisa.id, dueDate: '2026-09-04' } });
    const home = await buildHome(sessionUser(b.users.ria, []), TUESDAY);
    const row = home.team.find((t) => t.id === open.foUserId)!;
    const tab = (await overdueByPerson('2026-09-08', [open.foUserId])).get(open.foUserId);
    expect(tab?.overdue).toBe(2);
    expect(row.overdue).toBe(tab?.overdue);
  });
});
