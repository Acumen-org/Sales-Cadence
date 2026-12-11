import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { SYSTEM_ACTOR } from '@/lib/audit';
import { addDays, startOfLocalDay, todayIn } from '@/lib/dates';
import { getSettings } from '@/lib/settings';
import { workspaceTimezone } from '@/lib/workspace';
import { dueCounts, openWorkByFo } from '@/lib/tasks-query';
import { campaignPeoplePage } from '@/lib/campaign-people-page';
import { createApiKey, type Scope } from '@/lib/public-api/keys';
import { handleReadApi, resetReadApiLimits } from '@/lib/public-api/http';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { readyContact } from './helpers/sandbox';

/**
 * The read API's report lists for the Sales Portal's new MSR and SSR (owner, 11 Dec 2026):
 * reports/sprint-list, reports/tasks, reports/meetings and reports/campaigns, each counted as
 * Cadence's own screens count it. Every date is relative to today in the workspace's time zone.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

async function call(path: string, key: string): Promise<{ status: number; body: Body }> {
  const res = await handleReadApi(new Request(`http://cadence.test/api/v1${path}`, { headers: { authorization: `Bearer ${key}` } }));
  return { status: res.status, body: await res.json() };
}

describe('read API: the Sales Portal’s report lists', () => {
  let b: Basics;
  let today: string;
  let tz: string;
  let zed: { id: string; name: string };
  let users: Record<'zara' | 'zeke' | 'zoe', { id: string; name: string; email: string }>;
  const day = (n: number) => addDays(today, n);
  const noon = (n: number) => new Date(startOfLocalDay(day(n), tz).getTime() + 12 * 3600_000);
  const makeKey = async (scopes: Scope[]) => {
    const r = await createApiKey({ name: 'Sales Portal', scopes, expiresInDays: 90, allowedIps: [] }, { id: b.users.ria.id, name: 'Ria' }, SYSTEM_ACTOR);
    if (!r.ok) throw new Error(r.error);
    return r.key;
  };
  const person = (id: string) => prisma.personCache.findUniqueOrThrow({ where: { id }, select: { firstName: true, lastName: true, companyName: true, email: true } });
  const nameOf = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();

  const enrol = (data: Omit<Prisma.EnrollmentUncheckedCreateInput, 'sequenceId' | 'startDate'>) => prisma.enrollment.create({ data: { sequenceId: b.sequence.id, startDate: day(-30), ...data } });
  let actionIndex = 0;
  const task = (enrollmentId: string, foUserId: string, stepIndex: number, dueDate: string, over: Partial<Prisma.TaskUncheckedCreateInput> = {}) =>
    prisma.task.create({ data: { enrollmentId, foUserId, stepIndex, stepId: `s${stepIndex}`, stepDay: stepIndex, actionIndex: actionIndex++, actionId: `a${actionIndex}`, action: 'EMAIL', label: 'Email', dueDate, dueAt: startOfLocalDay(dueDate, tz), plannedDate: dueDate, ...over } });
  const nextAction = (data: Omit<Prisma.NextActionUncheckedCreateInput, 'label' | 'crmPending'>) => prisma.nextAction.create({ data: { label: 'Next step', crmPending: false, ...data } });

  beforeEach(async () => {
    await resetDb();
    b = await seedBasics();
    await resetReadApiLimits();
    await getSettings();
    tz = workspaceTimezone();
    today = todayIn(tz);
    actionIndex = 0;
    // Pod Zed holds Zara and Zeke; Zoe is in it but no longer active.
    zed = await prisma.pod.create({ data: { name: 'Pod Zed', podOwnerValue: 'ZED' }, select: { id: true, name: true } });
    const mk = (name: string, memberId: string, active = true) => prisma.user.create({
      data: { email: `${name.split(' ')[0].toLowerCase()}@cadence.local`, name, role: 'SENIOR_FO', passwordHash: 'x', twentyMemberId: memberId, active, timezone: 'Europe/London', pods: { create: [{ podId: zed.id }] } },
      select: { id: true, name: true, email: true },
    });
    users = { zara: await mk('Zara Quinn', 'wm-zara'), zeke: await mk('Zeke Moss', 'wm-zeke'), zoe: await mk('Zoe Hart', 'wm-zoe', false) };
    // The pod's people: one in each of tiers 1 to 3, one in tier 4 and one deleted in the CRM (both left out).
    const set = (id: string, data: Prisma.PersonCacheUpdateInput) => prisma.personCache.update({ where: { id }, data: { podOwner: 'ZED', ...data } });
    await set('person-01', { tier: 'LEVEL_1', ownerMemberId: 'wm-zara' });
    await set('person-02', { tier: 'LEVEL_2', ownerMemberId: 'wm-leigh' }); // assigned to someone outside the pod
    await set('person-03', { tier: 'LEVEL_3', ownerMemberId: null });
    await set('person-04', { tier: 'LEVEL_4', ownerMemberId: 'wm-zara' });
    await set('person-06', { tier: 'LEVEL_1', ownerMemberId: 'wm-zara', deletedAt: new Date() });
    await set('person-08', { tier: null, ownerMemberId: 'wm-zeke' });
  });

  describe('sprint-list', () => {
    it('lists the pod’s tier 1 to 3 people with every touch since the day asked, by the one sent rule', async () => {
      const key = await makeKey(['reports']);
      // Tier changes: person-01 came into Tier 1 fifty days ago (a later move to Tier 2 is not its tier now); person-02 into Tier 2 twenty days ago.
      await prisma.tierChange.createMany({ data: [
        { personId: 'person-01', fromTier: 'LEVEL_2', toTier: 'LEVEL_1', changedAt: noon(-50), source: 'test' },
        { personId: 'person-01', fromTier: 'LEVEL_1', toTier: 'LEVEL_2', changedAt: noon(-30), source: 'test' },
        { personId: 'person-02', fromTier: 'LEVEL_2', toTier: 'LEVEL_3', changedAt: noon(-40), source: 'test' },
        { personId: 'person-02', fromTier: 'LEVEL_3', toTier: 'LEVEL_2', changedAt: noon(-20), source: 'test' },
      ] });
      // person-01: a step done 110 days ago (before the default 100), a step done 5 days ago, and a
      // next step done 3 days ago by Leigh, in another pod: it still counts.
      const old = await enrol({ personId: 'person-01', foUserId: users.zara.id, podId: zed.id, status: 'COMPLETED', audience: 'CRM' });
      await task(old.id, users.zara.id, 0, day(-110), { state: 'DONE', completedAt: noon(-110) });
      const e1 = await enrol({ personId: 'person-01', foUserId: users.zara.id, podId: zed.id, status: 'ACTIVE', audience: 'CRM' });
      await task(e1.id, users.zara.id, 0, day(-5), { state: 'DONE', completedAt: noon(-5) });
      await nextAction({ personId: 'person-01', foUserId: b.users.leigh.id, action: 'CALL', dueDate: day(-3), state: 'DONE', lastDoneAt: noon(-3), audience: 'CRM' });
      // person-02: a next step done by Zeke two days ago.
      await nextAction({ personId: 'person-02', foUserId: users.zeke.id, action: 'EMAIL', dueDate: day(-2), state: 'DONE', lastDoneAt: noon(-2), audience: 'CRM' });
      // person-03: reached as a cold contact that is the same person ("Also in CRM").
      const cold = await readyContact(users.zara.id, zed.id, { crmMatchPersonId: 'person-03' });
      await nextAction({ sandboxContactId: cold.id, foUserId: users.zara.id, action: 'EMAIL', dueDate: day(-4), state: 'DONE', lastDoneAt: noon(-4), audience: 'SANDBOX' });
      // person-04 is Tier 4: touched, but not on the list. A step left open is no touch.
      await nextAction({ personId: 'person-04', foUserId: users.zara.id, action: 'EMAIL', dueDate: day(-1), state: 'DONE', lastDoneAt: noon(-1), audience: 'CRM' });
      await task(e1.id, users.zara.id, 1, day(-1));

      const r = await call(`/reports/sprint-list?podId=${zed.id}`, key);
      expect(r.status).toBe(200);
      const data = r.body.data;
      expect(data.pod).toEqual({ id: zed.id, name: 'Pod Zed' });
      expect(data.since).toBe(startOfLocalDay(day(-100), tz).toISOString());
      expect(data.members).toEqual([
        { id: users.zara.id, name: 'Zara Quinn', email: 'zara@cadence.local', twentyMemberId: 'wm-zara' },
        { id: users.zeke.id, name: 'Zeke Moss', email: 'zeke@cadence.local', twentyMemberId: 'wm-zeke' },
      ]);
      const [p1, p2, p3] = await Promise.all(['person-01', 'person-02', 'person-03'].map(person));
      expect(data.prospects).toEqual([
        { personId: 'person-01', name: nameOf(p1), company: p1.companyName, tier: 'LEVEL_1', assignee: { id: users.zara.id, name: 'Zara Quinn', email: 'zara@cadence.local' }, assigneeMemberId: 'wm-zara', tierSince: noon(-50).toISOString(), touches: [noon(-5).toISOString(), noon(-3).toISOString()] },
        { personId: 'person-02', name: nameOf(p2), company: p2.companyName, tier: 'LEVEL_2', assignee: { id: b.users.leigh.id, name: b.users.leigh.name, email: b.users.leigh.email }, assigneeMemberId: 'wm-leigh', tierSince: noon(-20).toISOString(), touches: [noon(-2).toISOString()] },
        { personId: 'person-03', name: nameOf(p3), company: p3.companyName, tier: 'LEVEL_3', assignee: null, assigneeMemberId: null, tierSince: null, touches: [noon(-4).toISOString()] },
      ]);
      // Nothing about how to reach a prospect.
      expect(JSON.stringify(data)).not.toContain(p1.email!);

      // A later `since` cuts the touches; exactly 120 days back is allowed.
      const recent = await call(`/reports/sprint-list?podId=${zed.id}&since=${day(-4)}`, key);
      expect(recent.body.data.prospects.find((p: Body) => p.personId === 'person-01').touches).toEqual([noon(-3).toISOString()]);
      expect(recent.body.data.since).toBe(startOfLocalDay(day(-4), tz).toISOString());
      const furthest = await call(`/reports/sprint-list?podId=${zed.id}&since=${day(-120)}`, key);
      expect(furthest.status).toBe(200);
      expect(furthest.body.data.prospects[0].touches).toEqual([noon(-110), noon(-5), noon(-3)].map((d) => d.toISOString()));
    });

    it('gives a pod with no value in the CRM no prospects, and refuses what it cannot answer', async () => {
      const key = await makeKey(['reports']);
      const empty = await prisma.pod.create({ data: { name: 'Pod Empty', podOwnerValue: '' } });
      const none = await call(`/reports/sprint-list?podId=${empty.id}`, key);
      expect(none.status).toBe(200);
      expect(none.body.data.prospects).toEqual([]);

      expect((await call('/reports/sprint-list', key)).status).toBe(422);
      expect((await call('/reports/sprint-list?podId=no-such-pod', key)).body.error).toEqual(expect.objectContaining({ code: 'invalid_request', fields: [expect.objectContaining({ path: 'podId' })] }));
      expect((await call(`/reports/sprint-list?podId=${zed.id}&from=${day(-7)}`, key)).body.error.code).toBe('unsupported_filter');
      const tooFar = await call(`/reports/sprint-list?podId=${zed.id}&since=${day(-121)}`, key);
      expect(tooFar.status).toBe(422);
      expect(tooFar.body.error.fields[0].path).toBe('since');
      expect((await call(`/reports/sprint-list?podId=${zed.id}&since=${day(1)}`, key)).status).toBe(422);
      expect((await call(`/reports/sprint-list?podId=${zed.id}&since=yesterday`, key)).status).toBe(422);
      expect((await call(`/reports/sprint-list?podId=${zed.id}&since=2026-02-30`, key)).status).toBe(422);
    });
  });

  describe('tasks', () => {
    it('gives each active user of the pod their Overdue tab and all their open work, as Tasks counts them', async () => {
      const key = await makeKey(['reports']);
      const zara = users.zara.id;
      // A step with two open actions, one overdue: one overdue step. Another step later: upcoming.
      const e1 = await enrol({ personId: 'person-01', foUserId: zara, podId: zed.id, status: 'ACTIVE', audience: 'CRM' });
      await task(e1.id, zara, 0, day(-8), { state: 'DONE', completedAt: noon(-8) });
      await task(e1.id, zara, 1, day(-3));
      await task(e1.id, zara, 1, day(2), { action: 'CALL' });
      await task(e1.id, zara, 2, day(5));
      // Overdue but snoozed to tomorrow: upcoming.
      const e2 = await enrol({ personId: 'person-02', foUserId: zara, podId: zed.id, status: 'ACTIVE', audience: 'CRM' });
      await task(e2.id, zara, 0, day(-6), { snoozedTo: day(1) });
      // Held by a pause: nobody's work.
      const e3 = await enrol({ personId: 'person-03', foUserId: zara, podId: zed.id, status: 'PAUSED', audience: 'CRM' });
      await task(e3.id, zara, 0, day(-2));
      // Next steps: one overdue, one due today.
      await nextAction({ personId: 'person-05', foUserId: zara, action: 'CALL', dueDate: day(-1), audience: 'CRM' });
      await nextAction({ personId: 'person-07', foUserId: zara, action: 'EMAIL', dueDate: today, audience: 'CRM' });
      // LinkedIn follow-ups: one due in three days, one with no day (on no tab).
      await prisma.linkedInFollowUp.create({ data: { kind: 'MESSAGE', personId: 'person-01', foUserId: zara, trigger: 'accepted', triggeredAt: noon(-1), dueDate: day(3), audience: 'CRM' } });
      await prisma.linkedInFollowUp.create({ data: { kind: 'MESSAGE', personId: 'person-02', foUserId: zara, trigger: 'accepted', triggeredAt: noon(-1), dueDate: null, audience: 'CRM' } });
      // Zeke: an overdue step and a next step in ten days. Zoe is inactive: not listed.
      const e4 = await enrol({ personId: 'person-10', foUserId: users.zeke.id, podId: zed.id, status: 'ACTIVE', audience: 'CRM' });
      await task(e4.id, users.zeke.id, 0, day(-1));
      await nextAction({ personId: 'person-09', foUserId: users.zeke.id, action: 'EMAIL', dueDate: day(10), audience: 'CRM' });
      await nextAction({ personId: 'person-11', foUserId: users.zoe.id, action: 'EMAIL', dueDate: day(-1), audience: 'CRM' });

      const r = await call(`/reports/tasks?podId=${zed.id}`, key);
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ people: [
        { id: zara, name: 'Zara Quinn', email: 'zara@cadence.local', overdue: 2, open: 6 },
        { id: users.zeke.id, name: 'Zeke Moss', email: 'zeke@cadence.local', overdue: 1, open: 2 },
      ] });
      // The same overdue (and due today) as the Tasks badge and tabs, person by person.
      const work = await openWorkByFo([zara, users.zeke.id, users.zoe.id], today);
      for (const u of [zara, users.zeke.id, users.zoe.id]) {
        const due = await dueCounts(u, 'all', today);
        expect(work.get(u)).toEqual(expect.objectContaining({ today: due.today, overdue: due.overdue }));
      }
      expect(work.get(zara)).toEqual({ today: 1, overdue: 2, upcoming: 3 });
    });

    it('refuses no pod, an unknown pod, an unknown parameter', async () => {
      const key = await makeKey(['reports']);
      expect((await call('/reports/tasks', key)).status).toBe(422);
      expect((await call('/reports/tasks?podId=no-such-pod', key)).status).toBe(422);
      expect((await call(`/reports/tasks?podId=${zed.id}&foUserId=${users.zara.id}`, key)).body.error.code).toBe('unsupported_filter');
    });
  });

  describe('meetings', () => {
    it('lists the pod’s approved meetings in the period, newest first, without transcripts, notes or emails', async () => {
      const key = await makeKey(['reports']);
      const meeting = (title: string, n: number, over: Partial<Prisma.MeetingUncheckedCreateInput> = {}) =>
        prisma.meeting.create({ data: { title, sourceUrl: 'https://example.test/rec', occurredAt: noon(n), transcript: 'secret transcript', notes: 'secret notes', ...over } });
      // Booked by Zara, with person-01 twice, a guest the CRM does not know, and Zara herself.
      const m1 = await meeting('Booked in the pod', -3, { products: ['PHH'], bookedById: users.zara.id, createdById: users.zara.id, attendees: { create: [
        { personId: 'person-01', email: 'p1@prospect.test', name: 'P One', prospect: true, external: true },
        { personId: 'person-01', email: 'p1b@prospect.test', prospect: true, external: true },
        { email: 'guest@prospect.test', name: 'Guest', prospect: true, external: true },
        { userId: users.zara.id, email: 'zara@cadence.local', name: 'Zara Quinn', host: true },
      ] } });
      // Booked by Leigh (another pod) with one of the pod's people: the pod's.
      const m2 = await meeting('With a pod prospect', -2, { products: ['GLYNAC', 'PHH'], bookedById: b.users.leigh.id, attendees: { create: [{ personId: 'person-02', email: 'p2@prospect.test', prospect: true }] } });
      // Added by Zeke, nobody booked it in Cadence, no prospect matched.
      const m5 = await meeting('Added by Zeke', -4, { createdById: users.zeke.id });
      // Not the pod's: dismissed, another pod's prospect and booker, a person who is not a prospect, outside the dates.
      await meeting('Dismissed', -2, { review: 'DISMISSED', bookedById: users.zara.id });
      await meeting('Another pod', -1, { bookedById: b.users.leigh.id, attendees: { create: [{ personId: 'person-12', email: 'p12@prospect.test', prospect: true }] } });
      await meeting('Not a prospect', -1, { bookedById: b.users.leigh.id, attendees: { create: [{ personId: 'person-03', email: 'p3@prospect.test', prospect: false }] } });
      await meeting('Too early', -40, { bookedById: users.zara.id });

      const r = await call(`/reports/meetings?podId=${zed.id}&from=${day(-7)}&to=${today}`, key);
      expect(r.status).toBe(200);
      const [p1, p2] = await Promise.all(['person-01', 'person-02'].map(person));
      expect(r.body.data).toEqual({ meetings: [
        { id: m2.id, title: 'With a pod prospect', occurredAt: noon(-2).toISOString(), products: ['GLYNAC', 'PHH'], bookedBy: { id: b.users.leigh.id, name: b.users.leigh.name, email: b.users.leigh.email }, prospects: [{ personId: 'person-02', name: nameOf(p2), tier: 'LEVEL_2', assignee: { id: b.users.leigh.id, name: b.users.leigh.name, email: b.users.leigh.email } }] },
        { id: m1.id, title: 'Booked in the pod', occurredAt: noon(-3).toISOString(), products: ['PHH'], bookedBy: { id: users.zara.id, name: 'Zara Quinn', email: 'zara@cadence.local' }, prospects: [{ personId: 'person-01', name: nameOf(p1), tier: 'LEVEL_1', assignee: { id: users.zara.id, name: 'Zara Quinn', email: 'zara@cadence.local' } }] },
        { id: m5.id, title: 'Added by Zeke', occurredAt: noon(-4).toISOString(), products: [], bookedBy: null, prospects: [] },
      ] });
      const text = JSON.stringify(r.body);
      for (const hidden of ['secret', 'prospect.test', p1.email!, 'transcript', 'notes', 'analysis']) expect(text).not.toContain(hidden);

      // The days are inclusive: from and to the day of m1 is m1 alone.
      const one = await call(`/reports/meetings?podId=${zed.id}&from=${day(-3)}&to=${day(-3)}`, key);
      expect(one.body.data.meetings.map((m: Body) => m.id)).toEqual([m1.id]);
    });

    it('needs from and to, in order, and refuses no pod, an unknown pod or an unknown parameter', async () => {
      const key = await makeKey(['reports']);
      const q = `from=${day(-7)}&to=${today}`;
      expect((await call(`/reports/meetings?${q}`, key)).status).toBe(422);
      expect((await call(`/reports/meetings?podId=no-such-pod&${q}`, key)).status).toBe(422);
      expect((await call(`/reports/meetings?podId=${zed.id}&${q}&tier=LEVEL_1`, key)).body.error.code).toBe('unsupported_filter');
      expect((await call(`/reports/meetings?podId=${zed.id}&from=${day(-7)}`, key)).body.error.fields[0].path).toBe('to');
      expect((await call(`/reports/meetings?podId=${zed.id}&to=${today}`, key)).body.error.fields[0].path).toBe('from');
      expect((await call(`/reports/meetings?podId=${zed.id}&from=${today}&to=${day(-7)}`, key)).status).toBe(422);
      expect((await call(`/reports/meetings?podId=${zed.id}&from=October&to=${today}`, key)).status).toBe(422);
    });
  });

  describe('campaigns', () => {
    it('lists the pod’s running campaigns with the figures the Campaigns list and Reports show', async () => {
      const key = await makeKey(['reports']);
      const campaign = (name: string, data: Partial<Prisma.CampaignUncheckedCreateInput>) =>
        prisma.campaign.create({ data: { name, sequenceId: b.sequence.id, podId: zed.id, startDate: day(-20), status: 'ACTIVE', ...data } });
      // A CRM campaign on its second run: five people now (tiers 1, 2, 3, 4 and none), one who replied
      // and one who replied and booked a meeting; one who replied in the first run is not counted.
      const crm = await campaign('Q4 Tier push', { endDate: day(20), runNumber: 2, audience: 'CRM' });
      const inCrm = (personId: string, data: Partial<Prisma.EnrollmentUncheckedCreateInput>) => enrol({ personId, foUserId: users.zara.id, podId: zed.id, campaignId: crm.id, campaignRun: 2, audience: 'CRM', status: 'ACTIVE', ...data });
      await inCrm('person-01', { status: 'REPLIED', repliedAt: noon(-5) });
      await inCrm('person-02', { status: 'MEETING', repliedAt: noon(-6), meetingAt: noon(-4) });
      await inCrm('person-03', { status: 'COMPLETED' });
      await inCrm('person-04', {});
      await inCrm('person-08', { status: 'EXITED' });
      await inCrm('person-12', { campaignRun: 1, status: 'REPLIED', repliedAt: noon(-15) });
      // A paused cold campaign: two cold contacts (one replied) and one that has since moved to the CRM as
      // person-03 (Tier 3). All three are cold outreach, so all three count under Tier 4.
      const cold = await campaign('Cold Chicago RIAs', { startDate: day(-10), status: 'PAUSED', audience: 'SANDBOX' });
      const inCold = async (data: Partial<Prisma.EnrollmentUncheckedCreateInput>) => enrol({ sandboxContactId: (await readyContact(users.zeke.id, zed.id)).id, foUserId: users.zeke.id, podId: zed.id, campaignId: cold.id, audience: 'SANDBOX', status: 'ACTIVE', ...data });
      await inCold({});
      await inCold({ status: 'REPLIED', repliedAt: noon(-2) });
      await inCold({ personId: 'person-03', status: 'COMPLETED' });
      // Not listed: finished, a draft, another pod's.
      await campaign('Finished', { status: 'COMPLETED' });
      await campaign('Draft', { status: 'DRAFT' });
      await campaign('Leigh’s', { podId: b.pods.Leigh.id });

      const r = await call(`/reports/campaigns?podId=${zed.id}`, key);
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ campaigns: [
        { id: crm.id, name: 'Q4 Tier push', status: 'ACTIVE', audience: 'CRM', startDate: day(-20), endDate: day(20), enrolled: 5, byTier: { '1': 1, '2': 1, '3': 1, '4': 1, none: 1 }, replies: 2, meetings: 1, replyRate: 0.4 },
        { id: cold.id, name: 'Cold Chicago RIAs', status: 'PAUSED', audience: 'SANDBOX', startDate: day(-10), endDate: null, enrolled: 3, byTier: { '1': 0, '2': 0, '3': 0, '4': 3, none: 0 }, replies: 1, meetings: 0, replyRate: 1 / 3 },
      ] });
      // The campaign's own page agrees for a campaign on its first run (it counts every run of a restarted one).
      const page = await campaignPeoplePage({ id: cold.id, personIds: [], plannerDraft: null, publishedPlan: null, audience: 'SANDBOX' }, undefined, undefined);
      expect({ people: page.stats.people, replies: page.stats.replies, meetings: page.stats.meetings }).toEqual({ people: 3, replies: 1, meetings: 0 });

      // A pod with no running campaign has none; one running with nobody in it has no rate.
      expect((await call(`/reports/campaigns?podId=${b.pods.Alisa.id}`, key)).body.data).toEqual({ campaigns: [] });
      const empty = await campaign('Nobody yet', { podId: b.pods.Andrew.id });
      expect((await call(`/reports/campaigns?podId=${b.pods.Andrew.id}`, key)).body.data.campaigns).toEqual([
        expect.objectContaining({ id: empty.id, enrolled: 0, byTier: { '1': 0, '2': 0, '3': 0, '4': 0, none: 0 }, replies: 0, meetings: 0, replyRate: null }),
      ]);
    });

    it('refuses no pod, an unknown pod, an unknown parameter', async () => {
      const key = await makeKey(['reports']);
      expect((await call('/reports/campaigns', key)).status).toBe(422);
      expect((await call('/reports/campaigns?podId=no-such-pod', key)).status).toBe(422);
      expect((await call(`/reports/campaigns?podId=${zed.id}&status=ACTIVE`, key)).body.error.code).toBe('unsupported_filter');
    });
  });

  it('needs the reports scope, and lists the four for a key that has it', async () => {
    const crm = await makeKey(['crm', 'campaigns', 'tasks', 'meetings']);
    for (const path of [`/reports/sprint-list?podId=${zed.id}`, `/reports/tasks?podId=${zed.id}`, `/reports/meetings?podId=${zed.id}&from=${day(-7)}&to=${today}`, `/reports/campaigns?podId=${zed.id}`]) {
      const r = await call(path, crm);
      expect(r.status).toBe(403);
      expect(r.body.error.message).toContain('reports');
    }
    const listed = (await call('', await makeKey(['reports']))).body.resources.map((x: { name: string }) => x.name);
    expect(listed).toEqual(['reports', 'reports/outreach', 'reports/sprint-list', 'reports/tasks', 'reports/meetings', 'reports/campaigns']);
  });
});
