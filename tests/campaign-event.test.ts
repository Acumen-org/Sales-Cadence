import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { resetDb, seedBasics, type Basics } from './helpers/db';
import { previewCampaignCalendar, saveCampaignCalendar } from '@/lib/campaign-planning-service';
import { CampaignDraftSaveSchema, CampaignDraftSchema, type CampaignDraft } from '@/lib/campaign-planner';
import { RESOURCES } from '@/lib/public-api/resources';
import type { SessionUser } from '@/lib/auth/current-user';

/** A campaign made for a Sales Portal event (owner, 1 Dec 2026): what the studio saves and the read API sends. */
describe('event campaigns', () => {
  let b: Basics, user: SessionUser, d: CampaignDraft;
  const columns = async (id: string) => prisma.campaign.findUniqueOrThrow({ where: { id }, select: { eventId: true, eventPhase: true, eventName: true } });
  beforeEach(async () => {
    await resetDb(); b = await seedBasics(); user = { ...b.users.ria, podIds: [], pods: [] };
    await prisma.personCache.updateMany({ where: { id: { in: ['person-01', 'person-02'] } }, data: { ownerMemberId: b.users.alisa.twentyMemberId, podOwner: 'ALISA', dnd: false, optedOut: false } });
    d = { name: 'Forum invites', podId: b.pods.Alisa.id, startDate: '2027-01-04', endDate: '2027-01-08', productInterest: ['PHH'], defaultBatchSize: 1, fos: [{ id: b.users.alisa.id, batchSize: 1 }], personIds: ['person-01', 'person-02'], assignments: {}, flows: [{ id: 'default', name: 'Default', steps: [{ id: 'first', day: 1, actions: [{ id: 'email', type: 'EMAIL', label: 'Email', template: 'Hi {{firstName}}' }] }, { id: 'second', day: 2, actions: [{ id: 'call', type: 'CALL', label: 'Call' }] }] }] };
  });

  it('a draft keeps the chosen event; an answer with no event chosen yet keeps none', async () => {
    const c = await saveCampaignCalendar({ ...d, event: { phase: 'PRE', id: 'trk-forum', name: 'Great Lakes Advisor Forum' } }, user, {});
    expect(await columns(c.id)).toEqual({ eventId: 'trk-forum', eventPhase: 'PRE', eventName: 'Great Lakes Advisor Forum' });
    const asked = await saveCampaignCalendar({ ...d, event: { phase: 'POST' } }, user, { id: c.id, revision: c.updatedAt.toISOString() });
    expect(await columns(c.id)).toEqual({ eventId: null, eventPhase: null, eventName: null });
    // The editor reopens the answer as it was given.
    expect((asked.plannerDraft as CampaignDraft).event).toEqual({ phase: 'POST' });
    const named = await saveCampaignCalendar({ ...d, event: { phase: 'POST', id: 'trk-forum' } }, user, { id: c.id, revision: asked.updatedAt.toISOString() });
    expect(await columns(c.id)).toEqual({ eventId: 'trk-forum', eventPhase: 'POST', eventName: null });
    await saveCampaignCalendar({ ...d, event: null }, user, { id: c.id, revision: named.updatedAt.toISOString() });
    expect(await columns(c.id)).toEqual({ eventId: null, eventPhase: null, eventName: null });
  });

  it('publishing keeps the event, and the read API sends it', async () => {
    const draft = { ...d, event: { phase: 'PRE' as const, id: 'trk-forum', name: 'Great Lakes Advisor Forum' } };
    const p = await previewCampaignCalendar(draft, user);
    expect(p.calendar.valid).toBe(true);
    const c = await saveCampaignCalendar(draft, user, { publish: true, fingerprint: p.fingerprint });
    expect(c.status).toBe('SCHEDULED');
    expect(await columns(c.id)).toEqual({ eventId: 'trk-forum', eventPhase: 'PRE', eventName: 'Great Lakes Advisor Forum' });
    const campaigns = RESOURCES.find((r) => r.path === 'campaigns')!;
    expect(await campaigns.one(c.id)).toMatchObject({ eventId: 'trk-forum', eventPhase: 'PRE', eventName: 'Great Lakes Advisor Forum' });
    const [listed] = await campaigns.find({ where: {}, orderBy: [{ updatedAt: 'asc' }], take: 10 });
    expect(listed).toMatchObject({ id: c.id, eventId: 'trk-forum', eventPhase: 'PRE' });
  });

  it('a campaign with no event answer saves as before', async () => {
    const c = await saveCampaignCalendar(d, user, {});
    expect(await columns(c.id)).toEqual({ eventId: null, eventPhase: null, eventName: null });
  });

  it('refuses an event id it cannot read, in both draft checks', () => {
    for (const schema of [CampaignDraftSchema, CampaignDraftSaveSchema]) {
      expect(schema.safeParse({ ...d, event: { phase: 'PRE', id: 'trk forum' } }).success).toBe(false);
      expect(schema.safeParse({ ...d, event: { phase: 'LATER' } }).success).toBe(false);
      expect(schema.safeParse({ ...d, event: { phase: 'PRE', id: 'trk-forum', name: 'Forum' } }).data?.event).toEqual({ phase: 'PRE', id: 'trk-forum', name: 'Forum' });
    }
  });
});
