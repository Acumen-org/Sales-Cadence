import { prisma } from '../db';
import type { SessionUser } from '../auth/current-user';
import { listCampaigns } from '../campaigns-query';
import { personKeyOf, sentRows, type Period } from '../outreach/metrics';
import { openWorkByFo } from '../tasks-query';
import type { LocalDate } from '../dates';

/**
 * One pod's lists for the Sales Portal's new MSR and SSR (owner, 11 Dec 2026), for the read API's
 * reports scope: `GET /api/v1/reports/sprint-list`, `/reports/tasks`, `/reports/meetings` and
 * `/reports/campaigns`. Each figure is read by the rule Cadence's own screens use, so the portal never
 * shows a number that disagrees with Cadence:
 *
 *   touches   the one "sent" rule (metrics.ts `sentRows`, All outreach), whoever did it and whichever
 *             pod it is credited to; a cold contact and the CRM person it is are one (`personKeyOf`)
 *   tasks     the Tasks tabs and the sidebar badge (tasks-query.ts `dueCounts`, `openWorkByFo`)
 *   meetings  what the read API's meetings resource serves: review APPROVED
 *   campaigns the Campaigns list and Reports' running campaigns (campaigns-query.ts `listCampaigns`)
 *
 * Nothing here sends a prospect's email or phone, a transcript, notes, an analysis or a raw payload.
 * A fixed few reads per call, however many people a pod has.
 */

export type Who = { id: string; name: string; email: string };
type Pod = { id: string; name: string; podOwnerValue: string };

/** The tiers a sprint list holds: Tier 4 is not worked in sprints. */
const SPRINT_TIERS = ['LEVEL_1', 'LEVEL_2', 'LEVEL_3'] as const;
type SprintTier = (typeof SPRINT_TIERS)[number];

const personName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();
const who = (u: { id: string; name: string; email: string }): Who => ({ id: u.id, name: u.name, email: u.email });

/** Active users of the pod, by name. */
const podMembers = (podId: string) =>
  prisma.user.findMany({ where: { active: true, pods: { some: { podId } } }, select: { id: true, name: true, email: true, twentyMemberId: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });

/** Cadence users by the Twenty workspace member id of "Assigned To": whoever it is, in this pod or not. */
async function usersByMember(memberIds: (string | null)[]): Promise<Map<string, Who>> {
  const ids = [...new Set(memberIds.filter((m): m is string => Boolean(m)))];
  if (!ids.length) return new Map();
  const users = await prisma.user.findMany({ where: { twentyMemberId: { in: ids } }, select: { id: true, name: true, email: true, twentyMemberId: true } });
  return new Map(users.map((u) => [u.twentyMemberId!, who(u)]));
}

// ---------------------------------------------------------------------------
// Sprint list
// ---------------------------------------------------------------------------

export type SprintProspect = {
  personId: string;
  name: string;
  company: string | null;
  tier: SprintTier;
  assignee: Who | null;
  assigneeMemberId: string | null;
  /** When the person last moved into the tier they are in now (TierChange); null when Cadence never saw it. */
  tierSince: Date | null;
  /** Every piece of outreach done for them since `since`, oldest first. */
  touches: Date[];
};

/**
 * The pod's Tier 1 to 3 people (PersonCache podOwner = the pod's value in Twenty, not deleted) with
 * every touch since `since`. A touch is a row of `sentRows` ("sent", All outreach) on that person,
 * whoever made it and whichever pod it is credited to: the sprint asks whether the person was reached,
 * not by whom. A cold contact that is the person counts as the person (`personKeyOf`, as
 * outreachByPerson reads it).
 */
export async function sprintList(pod: Pod, since: Date, until: Date) {
  const [members, people] = await Promise.all([
    podMembers(pod.id),
    pod.podOwnerValue
      ? prisma.personCache.findMany({ where: { podOwner: pod.podOwnerValue, deletedAt: null, tier: { in: [...SPRINT_TIERS] } }, select: { id: true, firstName: true, lastName: true, companyName: true, tier: true, ownerMemberId: true } })
      : Promise.resolve([]),
  ]);
  const ids = people.map((p) => p.id);
  const [assignees, changes, rows] = await Promise.all([
    usersByMember(people.map((p) => p.ownerMemberId)),
    ids.length ? prisma.tierChange.groupBy({ by: ['personId', 'toTier'], where: { personId: { in: ids }, toTier: { in: [...SPRINT_TIERS] } }, _max: { changedAt: true } }) : Promise.resolve([]),
    ids.length ? sentRows('all', { from: since, to: until }, { pods: false }) : Promise.resolve([]),
  ]);
  const tierSinceOf = new Map(changes.map((c) => [`${c.personId}:${c.toTier}`, c._max.changedAt]));
  const keyOf = await personKeyOf(rows);
  const wanted = new Set(ids);
  const touches = new Map<string, Date[]>();
  for (const r of rows) {
    const key = keyOf(r);
    if (!key?.startsWith('p:')) continue;
    const id = key.slice(2);
    if (!wanted.has(id)) continue;
    const list = touches.get(id) ?? [];
    list.push(r.at);
    touches.set(id, list);
  }
  const prospects = people.map((p): SprintProspect => ({
    personId: p.id,
    name: personName(p),
    company: p.companyName,
    tier: p.tier as SprintTier,
    assignee: (p.ownerMemberId && assignees.get(p.ownerMemberId)) || null,
    assigneeMemberId: p.ownerMemberId,
    tierSince: tierSinceOf.get(`${p.id}:${p.tier}`) ?? null,
    touches: (touches.get(p.id) ?? []).sort((a, b) => a.getTime() - b.getTime()),
  }));
  prospects.sort((a, b) => a.tier.localeCompare(b.tier) || a.name.localeCompare(b.name) || a.personId.localeCompare(b.personId));
  return {
    pod: { id: pod.id, name: pod.name },
    since,
    members: members.map((m) => ({ id: m.id, name: m.name, email: m.email, twentyMemberId: m.twentyMemberId })),
    prospects,
  };
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

/**
 * Each active user of the pod: `overdue` is their Overdue tab and badge (dueCounts(user, 'all', today)),
 * `open` all their open work counted the same way, whatever its due day (Today + Overdue + Upcoming).
 */
export async function podTasks(podId: string, today: LocalDate) {
  const people = await podMembers(podId);
  const work = await openWorkByFo(people.map((p) => p.id), today);
  return {
    people: people.map((p) => {
      const w = work.get(p.id) ?? { today: 0, overdue: 0, upcoming: 0 };
      return { ...who(p), overdue: w.overdue, open: w.today + w.overdue + w.upcoming };
    }),
  };
}

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------

/**
 * The pod's meetings held in the period, newest first: those the read API's meetings resource serves
 * (review APPROVED, resources.ts), where a prospect attendee is one of the pod's people (PersonCache
 * podOwner) or the person who booked or added it is in the pod. Note the Meetings scoreboard also
 * leaves out one still WAITING for its Sales Leader (meetings/counted.ts); this list keeps the read
 * API's rule. `bookedBy` is the "Booked by" Cadence asks for on every meeting (Meeting.bookedById).
 */
export async function podMeetings(pod: Pod, period: Period) {
  const meetings = await prisma.meeting.findMany({
    where: {
      review: 'APPROVED',
      occurredAt: { gte: period.from, lt: period.to },
      OR: [
        ...(pod.podOwnerValue ? [{ attendees: { some: { prospect: true, person: { is: { podOwner: pod.podOwnerValue } } } } }] : []),
        { bookedBy: { is: { pods: { some: { podId: pod.id } } } } },
        { createdBy: { is: { pods: { some: { podId: pod.id } } } } },
      ],
    },
    select: {
      id: true, title: true, occurredAt: true, products: true,
      bookedBy: { select: { id: true, name: true, email: true } },
      attendees: { where: { prospect: true, personId: { not: null } }, select: { personId: true, name: true, person: { select: { firstName: true, lastName: true, tier: true, ownerMemberId: true } } }, orderBy: { id: 'asc' } },
    },
    orderBy: [{ occurredAt: 'desc' }, { id: 'asc' }],
  });
  const assignees = await usersByMember(meetings.flatMap((m) => m.attendees.map((a) => a.person?.ownerMemberId ?? null)));
  return {
    meetings: meetings.map((m) => {
      const seen = new Set<string>();
      const prospects = m.attendees.flatMap((a) => {
        if (!a.personId || seen.has(a.personId)) return [];
        seen.add(a.personId);
        const owner = a.person?.ownerMemberId;
        return [{ personId: a.personId, name: (a.person ? personName(a.person) : '') || a.name || '', tier: a.person?.tier ?? null, assignee: (owner && assignees.get(owner)) || null }];
      });
      return { id: m.id, title: m.title, occurredAt: m.occurredAt, products: m.products, bookedBy: m.bookedBy ? who(m.bookedBy) : null, prospects };
    }),
  };
}

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

/** The read API reads as an admin would: every pod (as GET /api/v1/reports does). */
const reader = (timezone: string): SessionUser => ({ id: 'read-api', email: '', name: 'Read API', role: 'ADMIN', timezone, twentyMemberId: null, dailyCap: null, podIds: [], pods: [] });

type TierBucket = '1' | '2' | '3' | '4' | 'none';
const TIER_BUCKET: Record<string, TierBucket> = { LEVEL_1: '1', LEVEL_2: '2', LEVEL_3: '3', LEVEL_4: '4' };

/**
 * The pod's running campaigns (ACTIVE or PAUSED), CRM and cold.
 *
 * enrolled, replies and meetings are listCampaigns' own figures (campaigns-query.ts), the ones the
 * Campaigns list shows (People, Replied, Meetings) and Reports' "Running campaigns" reads
 * (reports-bundle.ts runningCampaigns): the campaign's current run; replies = people in it with
 * Enrollment.repliedAt (R12: everyone who replied, those who went on to a meeting too); meetings =
 * people whose outreach booked one (CAMPAIGN_MEETING, enrollment status MEETING, B128). Reused, not
 * re-counted, so they cannot drift from those screens. A studio campaign's own page counts the same
 * way over every run, so the two differ only for a campaign restarted after it stopped.
 *
 * replyRate is replies / enrolled (null with nobody enrolled), as the portal asked; the Campaigns
 * list's rate column divides by people not exited instead.
 *
 * byTier: the CRM tier each enrolled person has now, over the same run, so it adds up to enrolled.
 * A cold enrollment (a cold contact's, stamped SANDBOX) counts under '4', even when its contact has
 * since moved to the CRM: it was cold outreach.
 */
export async function podCampaigns(podId: string, timezone: string) {
  const lists = await Promise.all((['CRM', 'SANDBOX'] as const).map((audience) => listCampaigns(reader(timezone), { podId, statuses: ['ACTIVE', 'PAUSED'], audience }).then((list) => list.map((c) => ({ ...c, kind: audience })))));
  const campaigns = lists.flat();
  const ids = campaigns.map((c) => c.id);
  const [runs, enrollments] = ids.length
    ? await Promise.all([
      prisma.campaign.findMany({ where: { id: { in: ids } }, select: { id: true, runNumber: true } }),
      prisma.enrollment.findMany({ where: { campaignId: { in: ids } }, select: { campaignId: true, campaignRun: true, sandboxContactId: true, audience: true, person: { select: { tier: true } } } }),
    ])
    : [[], []];
  const runOf = new Map(runs.map((r) => [r.id, r.runNumber]));
  const tiers = new Map<string, Record<TierBucket, number>>();
  for (const e of enrollments) {
    if (!e.campaignId || e.campaignRun !== runOf.get(e.campaignId)) continue;
    const t = tiers.get(e.campaignId) ?? { '1': 0, '2': 0, '3': 0, '4': 0, none: 0 };
    const cold = e.sandboxContactId !== null || e.audience === 'SANDBOX';
    t[cold ? '4' : TIER_BUCKET[e.person?.tier ?? ''] ?? 'none'] += 1;
    tiers.set(e.campaignId, t);
  }
  const rank = (s: string) => (s === 'ACTIVE' ? 0 : 1);
  return {
    campaigns: campaigns
      .sort((a, b) => rank(a.status) - rank(b.status) || b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status as 'ACTIVE' | 'PAUSED',
        audience: c.kind,
        startDate: c.startDate,
        endDate: c.endDate,
        enrolled: c.counts.total,
        byTier: tiers.get(c.id) ?? { '1': 0, '2': 0, '3': 0, '4': 0, none: 0 },
        replies: c.counts.replied,
        meetings: c.counts.meeting,
        replyRate: c.counts.total ? c.counts.replied / c.counts.total : null,
      })),
  };
}
