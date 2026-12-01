import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type CampaignAudience } from '@prisma/client';
import { prisma, type Tx } from './db';
import type { SessionUser } from './auth/current-user';
import { canAddFromAnyPod, canApproveCampaign, canEditCampaign, ROLE_LABELS, ROLES_NEEDING_POD, whyNotCreateCampaign, whyNotEditCampaign } from './auth/rbac';
import { campaignAudienceIssues, type AudienceIssueKind } from './campaign-audience';
import { cachedPersonName } from './person-cache';
import { cleanRichText } from './rich-text';
import { CampaignDraftSaveSchema, CampaignDraftSchema, calendarDays, campaignEventColumns,dateRangeLabel, outreachIsAutomatic, shortDateLabel, spacingInWords, suggestCampaignCalendar, type CalendarSuggestion, type CampaignDraft, type CampaignCalendar, type PlanIssue, type PlannerPerson } from './campaign-planner';
import { fitCampaign, isFit, type CampaignFit, type FitPace, type FitProblem } from './campaign-fit';
import { outreachRecipe } from './campaign-starter';
import { logAudit, userActor } from './audit';
import { todayIn } from './dates';
import { workspaceTimezone } from './workspace';
import { lockAccounts } from './account-lock';
import { nonReplierCandidates } from './campaigns-query';
import { defaultTwentySchema } from './twenty/twenty-schema';
import { coldAudienceIssues, coldClaims, coldAudienceWarnings, coldOwnerKey, coldPlannerRows, draftChannels, notifyColdPublished, type ColdPlanNotes } from './sandbox/campaigns';

export type PublishedCalendar = CampaignCalendar & {
  sequenceIds: Record<string, string>;
  /** A cold campaign: who was left out when it was published, and why (B047), with its claims and warnings. */
  cold?: ColdPlanNotes & { leftOut: { id: string; name: string; reason: string }[] };
};
/** Someone selected who is not in the plan: the audience check's reason, the follow-up rule, or a fit the planner could not make. */
export type LeftOut = { id: string; name: string; company: string | null; kind: AudienceIssueKind | 'followup' | 'dates' | 'fo'; reason: string; ownerId?: string };
export type CampaignPlan = {
  /** The draft the calendar was built from: planned people, fitted paces, pinned owners. */
  draft: CampaignDraft;
  calendar: CampaignCalendar;
  fingerprint: string;
  paces: FitPace[];
  leftOut: LeftOut[];
  /** Selected FOs the plan leaves off, and why. */
  droppedFos: { id: string; name: string; reason: string }[];
  limits: Record<string, number>;
  suggestions: CalendarSuggestion[];
  /** For a plan that cannot be made: whether People (audience, dates) or Outreach has to change. */
  stage: 'people' | 'outreach' | null;
  /** A cold campaign's plan: who each FO claims at launch, and what to know first (PLAN 4.4). */
  cold?: ColdPlanNotes;
};

/** "Alyssa", "Alyssa and Avani", "Alyssa, Avani and Rahul". */
export const nameList = (names: string[]) => names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

export { spacingInWords } from './campaign-planner';

/** What a built outreach sends, in words ("2 steps, one a week"), grouped by the FOs who send the same. */
export function outreachInWords(draft: Pick<CampaignDraft, 'flows' | 'fos'>, fos: { id: string; name: string }[]) {
  const words = (flow: CampaignDraft['flows'][number]) => {
    const n = flow.steps.length, gap = n > 1 ? flow.steps[1].day - flow.steps[0].day : 0;
    const even = flow.steps.every((s, i) => i === 0 || s.day - flow.steps[i - 1].day === gap);
    return { steps: n === 1 ? '1 step' : `${n} steps`, spacing: n > 1 && even ? spacingInWords(gap) : '' };
  };
  const byFo = draft.fos.map(f => ({ name: fos.find(x => x.id === f.id)?.name ?? 'FO', ...words(draft.flows.find(x => x.id === `fo-${f.id}`) ?? draft.flows[0]) }));
  const text = (f: { steps: string; spacing: string }) => f.spacing ? `${f.steps}, ${f.spacing}` : f.steps;
  return [...new Set(byFo.map(text))].map(t => { const same = byFo.filter(f => text(f) === t); return { names: same.map(f => f.name), text: t, steps: same[0].steps, spacing: same[0].spacing }; });
}

const json = (data: unknown) => JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue;
export const calendarFingerprint = (draft: CampaignDraft, calendar: CampaignCalendar) => createHash('sha256').update(JSON.stringify({ draft, calendar })).digest('hex');

/**
 * Plans a campaign from what its owner asked for. People who cannot be reached are left out with
 * their reason instead of failing the whole plan; paces (and an unedited outreach) are fitted by
 * `fitCampaign`. Only a plan the planner cannot make at all comes back invalid, with its issues and
 * suggestions verified the same way.
 */
export async function planCampaign(input: unknown, user: SessionUser, campaignId: string | undefined, options: { reshapeOutreach: boolean; forPublish?: boolean; /** The caller checked who may change this campaign's people. */ authorized?: boolean; /** A new campaign's people: CRM people or cold contacts. A saved one keeps its own. */ audience?: CampaignAudience }, db: Tx = prisma): Promise<CampaignPlan> {
  const intent = CampaignDraftSchema.parse(input);
  if (intent.productInterest.some(p => !(defaultTwentySchema.personValues.productInterest as readonly string[]).includes(p))) throw new Error('One of the products on this campaign is no longer in the CRM. Choose a product from the list.');
  const pod = await db.pod.findUnique({ where: { id: intent.podId } });
  const refused = options.authorized ? null : whyNotCreateCampaign(user, pod);
  if (refused) throw new Error(refused);
  if (!pod || pod.archived) throw new Error(podUnavailable(pod));
  const fos = await db.user.findMany({ where: { id: { in: intent.fos.map(f => f.id) }, active: true, role: { in: ROLES_NEEDING_POD }, pods: { some: { podId: pod.id } } }, select: { id: true, name: true, twentyMemberId: true }, orderBy: { id: 'asc' } });
  const gone = intent.fos.filter(f => !fos.some(x => x.id === f.id));
  const goneUsers = gone.length ? new Map((await db.user.findMany({ where: { id: { in: gone.map(f => f.id) } }, select: { id: true, name: true, active: true, role: true } })).map(u => [u.id, u])) : new Map<string, { id: string; name: string; active: boolean; role: (typeof ROLES_NEEDING_POD)[number] | 'ADMIN' | 'BIZ_OPS' }>();
  const goneWhy = (id: string) => { const u = goneUsers.get(id); return !u ? 'they are no longer on the team' : !u.active ? 'they no longer have access to Cadence' : !ROLES_NEEDING_POD.includes(u.role) ? `they are now ${ROLE_LABELS[u.role]} and do not run outreach` : `they are no longer in ${pod.name}`; };
  const team = { ...intent, fos: intent.fos.filter(f => fos.some(x => x.id === f.id)) };
  if (!team.fos.length) throw new Error(`None of the FOs you picked can run this campaign: ${gone.map(f => `${goneUsers.get(f.id)?.name ?? 'a former FO'} (${goneWhy(f.id)})`).join('; ')}. Choose at least one FO from ${pod.name}.`);

  const existing = campaignId ? await db.campaign.findUnique({ where: { id: campaignId }, select: { followupSourceId: true, followupWaitDays: true, followupSourceRun: true, audience: true } }) : null;
  // A cold campaign plans cold contacts: the cold audience check, and owners matched by their Cadence user (W7).
  const cold = (existing?.audience ?? options.audience ?? 'CRM') === 'SANDBOX';
  const planFos = cold ? fos.map(f => ({ ...f, twentyMemberId: coldOwnerKey(f.id) })) : fos;
  const issues = cold
    ? await coldAudienceIssues(intent.personIds, { podId: pod.id, podName: pod.name, foIds: fos.map(f => f.id), campaignId, anyPod: canAddFromAnyPod(user), actor: user }, db)
    : await campaignAudienceIssues(intent.personIds, { podId: pod.id, podOwnerValue: pod.podOwnerValue, podName: pod.name, ownerMemberIds: fos.flatMap(f => f.twentyMemberId ? [f.twentyMemberId] : []), campaignId, checkOwners: true, anyPod: canAddFromAnyPod(user) }, db);
  const leftOut: LeftOut[] = [...issues];
  const excluded = new Set(issues.map(i => i.id));
  if (existing?.followupSourceId) {
    const eligible = new Set((await nonReplierCandidates(existing.followupSourceId, existing.followupWaitDays, new Date(), existing.followupSourceRun ?? undefined)).map(e => e.personId));
    for (const id of intent.personIds) if (!excluded.has(id) && !eligible.has(id)) { excluded.add(id); leftOut.push({ id, name: '', company: null, kind: 'followup', reason: 'No longer due this follow-up' }); }
  }
  const reachable = intent.personIds.filter(id => !excluded.has(id));
  const lookup = [...reachable, ...leftOut.filter(l => !l.name).map(l => l.id)];
  const rows: Array<PlannerPerson & { company: string | null }> = cold ? await coldPlannerRows(lookup, db)
    : (await db.personCache.findMany({ where: { id: { in: lookup } }, orderBy: { id: 'asc' } })).map(p => ({ id: p.id, name: cachedPersonName(p), company: p.companyName, ownerMemberId: p.ownerMemberId, tags: p.tags, contactType: p.contactType, tier: p.tier }));
  const byId = new Map(rows.map(p => [p.id, p]));
  for (const l of leftOut) if (!l.name) { const r = byId.get(l.id); l.name = r ? r.name : 'Unknown contact'; l.company = r?.company ?? null; }
  const target = { ...team, personIds: reachable.filter(id => byId.has(id)) };
  const people: PlannerPerson[] = target.personIds.map(id => { const p = byId.get(id)!; return { id: p.id, name: p.name, ownerMemberId: p.ownerMemberId, tags: p.tags, contactType: p.contactType, tier: p.tier }; });
  const describe = (id: string, kind: LeftOut['kind'], reason: string): LeftOut => { const p = byId.get(id); return { id, name: p ? p.name : 'Unknown contact', company: p?.company ?? null, kind, reason }; };

  const result = people.length ? fitCampaign(target, people, planFos, { reshapeOutreach: options.reshapeOutreach }) : null;
  const fit = isFit(result) ? result : null;
  const endLabel = shortDateLabel(intent.endDate, true, intent.startDate.slice(0, 4) !== intent.endDate.slice(0, 4));
  const days = calendarDays(intent.startDate, intent.endDate);
  const keepsAll = (r: ReturnType<typeof fitCampaign>): r is CampaignFit => isFit(r) && r.overflow.length === 0 && r.droppedFos.every(d => d.personIds.length === 0);
  const fitted = (d: CampaignDraft, reshape: boolean) => { const r = fitCampaign({ ...d, personIds: target.personIds }, people, planFos, { reshapeOutreach: reshape, allowTrim: false }); return keepsAll(r) ? r : null; };
  const verified = (d: CampaignDraft, reshape: boolean) => fitted(d, reshape)?.calendar ?? null;
  /** Verified ways to take everyone reachable, as the request Apply makes: the studio's own outreach, spacing, then dates. */
  const alternatives = (): CalendarSuggestion[] => {
    const out: CalendarSuggestion[] = [];
    if (!options.reshapeOutreach) {
      const auto: CampaignDraft = { ...team, flows: [{ id: 'default', name: 'Default', steps: outreachRecipe(1) }], assignments: {}, outreachEdited: false };
      const built = fitted(auto, true);
      if (built) {
        const groups = outreachInWords(built.draft, planFos), fits = `${target.personIds.length === 1 ? 'The 1 person fits' : `All ${target.personIds.length} people fit`} by ${endLabel}.`;
        // One group: what it sends. Several on one spacing: say the spacing once, then who sends how many.
        const sends = (g: typeof groups[number], what: string) => `${nameList(g.names)} ${g.names.length > 1 ? 'send' : 'sends'} ${what}`;
        const oneSpacing = groups[0].spacing && groups.every(g => g.spacing === groups[0].spacing);
        const detail = groups.length === 1 ? `It sends ${groups[0].text}. ${fits}`
          : oneSpacing ? `${groups[0].spacing.replace(/^one /, 'One step ')}. ${fits} ${groups.map(g => sends(g, g.steps)).join('; ')}.`
          : `${fits} ${groups.map(g => sends(g, g.text)).join('; ')}.`;
        out.push({ label: 'Let the studio set the outreach', detail, draft: auto, calendar: built.calendar, studio: true });
      }
    }
    const rest = suggestCampaignCalendar(team, people, planFos, { paces: false, outreach: !options.reshapeOutreach, verify: d => verified(d, options.reshapeOutreach) });
    return [...out, ...rest].slice(0, 3).map(x => ({ ...x, draft: { ...x.draft, personIds: intent.personIds, outreachEdited: x.draft.outreachEdited ?? intent.outreachEdited } }));
  };
  const droppedFos = gone.map(f => ({ id: f.id, name: goneUsers.get(f.id)?.name ?? 'Former FO', reason: goneWhy(f.id) }));
  if (fit) {
    // The same shape whichever way it was reached (a built outreach or the edited one it became),
    // so the fingerprint a review shows is the one publishing recomputes.
    fit.draft = CampaignDraftSchema.parse(fit.draft);
    for (const id of fit.overflow) leftOut.push(describe(id, 'dates', `No room by ${endLabel}, even at 500 new people a day`));
    for (const fo of fit.droppedFos) {
      droppedFos.push({ id: fo.id, name: fo.name, reason: fo.reason === 'unfit' ? `their people don't fit by ${endLabel}` : 'none of the people you picked are theirs' });
      for (const id of fo.personIds) leftOut.push(describe(id, 'fo', `Owned by ${fo.name}, whose people don't fit by ${endLabel}`));
    }
    const trimmed = fit.overflow.length > 0 || fit.droppedFos.some(f => f.personIds.length > 0);
    const suggestions = fit.overflow.length && !options.forPublish ? alternatives() : [];
    // Another step is offered while one more, at the tightest spacing, still takes everyone.
    const limits = options.forPublish ? {} : Object.fromEntries(fit.draft.flows.map((flow, i) => {
      const n = flow.steps.length;
      if (trimmed || n >= Math.min(60, days.length)) return [flow.id, n];
      if (i >= 5) return [flow.id, n + 1];
      const last = flow.steps.at(-1)!;
      const longer = fit.draft.flows.map(f => f.id === flow.id ? { ...f, steps: [...f.steps, { ...structuredClone(last), id: `${last.id}-next`, day: last.day + 1 }] } : f);
      return [flow.id, keepsAll(fitCampaign({ ...team, flows: longer, assignments: fit.draft.assignments, personIds: target.personIds }, people, planFos, { reshapeOutreach: false, allowTrim: false })) ? n + 1 : n];
    }));
    const coldNotes = cold ? { claims: coldClaims(fit.calendar), warnings: await coldAudienceWarnings(fit.draft.personIds, draftChannels(fit.draft.flows), db) } : undefined;
    return { draft: fit.draft, calendar: fit.calendar, fingerprint: calendarFingerprint(fit.draft, fit.calendar), paces: fit.paces, leftOut, droppedFos, limits, suggestions, stage: null, ...(coldNotes ? { cold: coldNotes } : {}) };
  }
  // No plan: say exactly what stands in the way, each reason once with everyone it applies to.
  const problems: FitProblem[] = result && !isFit(result) ? result.problems : [];
  const by = (reason: FitProblem['reason']) => problems.filter(p => p.reason === reason);
  const planIssues: PlanIssue[] = [];
  let stage: CampaignPlan['stage'] = 'people';
  const range = dateRangeLabel(intent.startDate, intent.endDate);
  if (!people.length) planIssues.push({ title: 'None of the people you picked can be in this campaign.', detail: 'Each one is listed with the reason in People.', kind: 'people' });
  else if (!days.length) planIssues.push({ title: intent.startDate === intent.endDate ? `${range} is not a working day.` : `There are no working days from ${range}.`, detail: 'Outreach goes out Monday to Friday only.', kind: 'people' });
  else if (problems.length) {
    stage = 'outreach';
    const window = by('window'), many = by('many'), search = by('search');
    const who = (list: FitProblem[]) => list.length < team.fos.length ? ` This affects ${nameList(list.map(p => p.name))}.` : '';
    if (window.length) planIssues.push({ title: `The steps run past ${endLabel}.`, detail: `Even starting on the first day, the last step would go out too late.${who(window)}`, kind: 'window' });
    if (many.length) planIssues.push({ title: `${nameList(many.map(p => p.name))} would need more than 500 new people a day.`, detail: 'Choose a later end date, or remove steps.', kind: 'many' });
    if (search.length) planIssues.push({ title: `${nameList(search.map(p => p.name))}'s steps can't be arranged in these dates.`, detail: 'Cadence could not arrange them so that each FO works at most two steps a day. Change the waits between steps, or choose a later end date.', kind: 'search' });
  } else planIssues.push({ title: `These people can't be planned from ${range}.`, detail: 'Pick other people, or choose other dates.', kind: 'people' });
  const suggestions = stage === 'outreach' && !options.forPublish ? alternatives() : [];
  const calendar: CampaignCalendar = { version: 1, days, batches: [], people, fos: planFos, issues: planIssues, valid: false, exhausted: false };
  return { draft: target, calendar, fingerprint: calendarFingerprint(target, calendar), paces: [], leftOut, droppedFos, limits: Object.fromEntries(intent.flows.map(f => [f.id, Math.min(60, days.length)])), suggestions, stage };
}

export async function previewCampaignCalendar(input: unknown, user: SessionUser, campaignId?: string, audience?: CampaignAudience) {
  return planCampaign(input, user, campaignId, { reshapeOutreach: outreachIsAutomatic(CampaignDraftSchema.parse(input), campaignId), audience });
}

export async function prepareCampaignStudio(input: unknown, user: SessionUser, campaignId?: string, fit = false, audience?: CampaignAudience) {
  const draft = CampaignDraftSchema.parse(input);
  if (draft.startDate < todayIn(workspaceTimezone())) throw new Error(`The start date, ${shortDateLabel(draft.startDate)}, is in the past. Choose today or a later date.`);
  if (!draft.personIds.length) throw new Error(audience === 'SANDBOX' ? 'Select the contacts for this campaign.' : 'Select the people for this campaign.');
  return planCampaign(draft, user, campaignId, { reshapeOutreach: fit, audience });
}

/** B045: a campaign's audience is set when it is made; the studio never turns one kind into the other. */
const AUDIENCE_FIXED = (audience: CampaignAudience) => audience === 'SANDBOX'
  ? 'This is a cold campaign, so its people stay cold contacts. Start a CRM campaign from Campaigns for CRM people.'
  : 'This is a CRM campaign, so its people stay CRM people. Start a cold campaign from Cold outreach for cold contacts.';

type SaveOptions = { id?: string; revision?: string; auto?: boolean; /** The studio's kind: CRM people or cold contacts. A saved campaign never changes kind (B045). */ audience?: CampaignAudience };

async function saveDraft(input: unknown, user: SessionUser, options: SaveOptions) {
  const d = CampaignDraftSaveSchema.parse(input);
  const pod = await prisma.pod.findUnique({ where: { id: d.podId } });
  const refused = whyNotCreateCampaign(user, pod);
  if (refused) throw new Error(refused);
  if (!pod || pod.archived) throw new Error(podUnavailable(pod));
  const id = options.id ?? randomUUID();
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`campaign:${id}`}))`;
    const existing = await tx.campaign.findUnique({ where: { id } });
    if (options.id && !existing) throw new Error(DELETED);
    if (existing) {
      if (!canEditCampaign(user, existing)) throw new Error(await editRefusal(tx, user, existing));
      if (options.audience && existing.audience !== options.audience) throw new Error(AUDIENCE_FIXED(existing.audience));
      if (!['DRAFT', 'SCHEDULED', 'PENDING_APPROVAL'].includes(existing.status) || await tx.enrollment.count({ where: { campaignId: id } })) throw new Error(STARTED);
      if (existing.updatedAt.toISOString() !== options.revision) throw new Error(CHANGED);
    }
    const sequenceIds = await saveFlows(tx, d.flows, existing?.plannerDraft);
    // A follow-up waiting for review already reserves its people, so it holds only those who can be in it.
    let personIds = d.personIds;
    if (existing?.followupSourceId) {
      const qualifying = new Set((await nonReplierCandidates(existing.followupSourceId, existing.followupWaitDays, new Date(), existing.followupSourceRun ?? undefined)).map(e => e.personId));
      const fos = await tx.user.findMany({ where: { id: { in: d.fos.map(f => f.id) }, active: true, pods: { some: { podId: pod.id } } }, select: { twentyMemberId: true } });
      const ownerMemberIds = fos.flatMap(f => f.twentyMemberId ? [f.twentyMemberId] : []);
      const blocked = new Set((await campaignAudienceIssues(d.personIds, { podId: pod.id, podOwnerValue: pod.podOwnerValue, podName: pod.name, ownerMemberIds, campaignId: id, checkOwners: ownerMemberIds.length > 0, anyPod: canAddFromAnyPod(user) }, tx)).map(i => i.id));
      personIds = d.personIds.filter(p => !blocked.has(p) && qualifying.has(p));
    }
    const data = {
      name: d.name, podId: d.podId, startDate: d.startDate, endDate: d.endDate, personIds,
      productInterest: d.productInterest, startsPerFoPerDay: d.defaultBatchSize || null, sequenceId: sequenceIds.default,
      plannerDraft: json({ ...d, sequenceIds }), publishedPlan: Prisma.DbNull,
      status: existing?.followupSourceId ? 'PENDING_APPROVAL' as const : 'DRAFT' as const, hardStopAtEnd: true, approvedAt: null, approvedById: null,
      ...campaignEventColumns(d.event),
    };
    const campaign = existing ? await tx.campaign.update({ where: { id }, data }) : await tx.campaign.create({ data: { id, ...data, createdById: user.id, audience: options.audience ?? 'CRM' } });
    await dropStaleFlows(tx, existing?.plannerDraft, sequenceIds);
    if (!options.auto || !existing) await logAudit({ entityType: 'campaign', entityId: id, action: 'draft_saved', actor: userActor(user), details: { people: d.personIds.length } }, tx);
    return campaign;
  }, { timeout: 60000 });
}

type SavedDraft = { sequenceIds?: Record<string, string> } | null;
async function saveFlows(tx: Tx, flows: CampaignDraft['flows'], previous: Prisma.JsonValue | null | undefined) {
  const oldIds = (previous as SavedDraft)?.sequenceIds ?? {};
  const sequenceIds: Record<string, string> = {};
  for (const flow of flows) {
    const steps = flow.steps.map(s => ({ ...s, actions: s.actions.map(a => ({ ...a, ...(a.bodyHtml ? { bodyHtml: cleanRichText(a.bodyHtml) } : {}) })) }));
    const data = { name: flow.id === 'default' ? 'Default' : flow.name || 'Custom outreach', campaignOwned: true, steps: json(steps) };
    const owned = oldIds[flow.id] ? await tx.sequence.findFirst({ where: { id: oldIds[flow.id], campaignOwned: true } }) : null;
    const sequence = owned ? await tx.sequence.update({ where: { id: owned.id }, data }) : await tx.sequence.create({ data });
    sequenceIds[flow.id] = sequence.id;
  }
  return sequenceIds;
}
async function dropStaleFlows(tx: Tx, previous: Prisma.JsonValue | null | undefined, sequenceIds: Record<string, string>) {
  const oldIds = (previous as SavedDraft)?.sequenceIds ?? {};
  await tx.sequence.deleteMany({ where: { id: { in: Object.values(oldIds).filter(id => !Object.values(sequenceIds).includes(id)) }, campaignOwned: true, campaigns: { none: {} }, enrollments: { none: {} } } });
}

export async function saveCampaignCalendar(input: unknown, user: SessionUser, options: SaveOptions & { publish?: boolean; fingerprint?: string }) {
  if (!options.publish) return saveDraft(input, user, options);
  const automatic = outreachIsAutomatic(CampaignDraftSchema.parse(input), options.id);
  const checked = await planCampaign(input, user, options.id, { reshapeOutreach: automatic, forPublish: true, audience: options.audience });
  const request = CampaignDraftSchema.parse(input);
  if (checked.draft.startDate < todayIn(workspaceTimezone())) throw new Error('The start date is in the past. Choose today or a later date.');
  const id = options.id ?? randomUUID();
  const saved = await prisma.$transaction(async tx => {
    const companies = await tx.personCache.findMany({ where: { id: { in: checked.draft.personIds } }, select: { companyId: true } });
    await lockAccounts(tx, companies.map(p => p.companyId));
    // All planner publications reserve membership atomically, even across different campaigns.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('campaign-planner-publication'))`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`campaign:${id}`}))`;
    const existing = await tx.campaign.findUnique({ where: { id } });
    if (options.id && !existing) throw new Error(DELETED);
    if (existing) {
      if (!canEditCampaign(user, existing)) throw new Error(await editRefusal(tx, user, existing));
      if (options.audience && existing.audience !== options.audience) throw new Error(AUDIENCE_FIXED(existing.audience));
      if (existing.followupSourceId && !canApproveCampaign(user, checked.draft.podId)) throw new Error(`This is a follow-up campaign, so only a Sales Leader or Pod Manager of ${(await tx.pod.findUnique({ where: { id: checked.draft.podId }, select: { name: true } }))?.name ?? 'its pod'}, or an admin, can publish it.`);
      if (!['DRAFT', 'SCHEDULED', 'PENDING_APPROVAL'].includes(existing.status) || await tx.enrollment.count({ where: { campaignId: id } })) throw new Error(STARTED);
      if (existing.updatedAt.toISOString() !== options.revision) throw new Error(CHANGED);
    }
    const fresh = await planCampaign(input, user, options.id, { reshapeOutreach: automatic, forPublish: true, audience: options.audience }, tx);
    const d = fresh.draft;
    if (!fresh.calendar.valid || fresh.fingerprint !== options.fingerprint) throw new Error('Not published: something changed after you opened Schedule. A contact was updated in the CRM, or another campaign took someone. Check what changed, then publish again.');
    const sequenceIds = await saveFlows(tx, d.flows, existing?.plannerDraft);
    const data = {
      name: d.name, podId: d.podId, startDate: d.startDate, endDate: d.endDate, personIds: d.personIds,
      productInterest: d.productInterest, startsPerFoPerDay: d.defaultBatchSize, sequenceId: sequenceIds.default,
      // The plan is what runs and what every page counts; the request is what the editor reopens,
      // so a later change of dates or team can bring back anyone this plan left out.
      plannerDraft: json({ ...d, sequenceIds, request }),
      // A cold plan keeps who was left out and why, and its notes, so the campaign page says so after the redirect (B047).
      publishedPlan: json({ ...fresh.calendar, sequenceIds, ...(fresh.cold ? { cold: { ...fresh.cold, leftOut: fresh.leftOut.map(l => ({ id: l.id, name: l.name, reason: l.reason })) } } : {}) }),
      status: 'SCHEDULED' as const, hardStopAtEnd: true, approvedAt: new Date(), approvedById: user.id,
      // The event is the request's: the planner fits people and paces, never which event this is for.
      ...campaignEventColumns(request.event),
    };
    const campaign = existing ? await tx.campaign.update({ where: { id }, data }) : await tx.campaign.create({ data: { id, ...data, createdById: user.id, audience: options.audience ?? 'CRM' } });
    await dropStaleFlows(tx, existing?.plannerDraft, sequenceIds);
    await logAudit({ entityType: 'campaign', entityId: id, action: 'calendar_published', actor: userActor(user), details: { people: d.personIds.length, batches: fresh.calendar.batches.length, leftOut: fresh.leftOut.length } }, tx);
    return campaign;
  }, { timeout: 60000 });
  // No approval for a cold campaign (owner, 5 Nov): publishing schedules it, and its pod's leaders are told (B046).
  if (saved.audience === 'SANDBOX') await notifyColdPublished(saved, user);
  return saved;
}

const DELETED = 'This campaign has been deleted.';
const STARTED = 'This campaign has already started, so its plan can no longer be changed.';
const CHANGED = 'Someone else changed this campaign while you had it open. Reload the page to see their changes, then make yours again.';
const podUnavailable = (pod: { name: string } | null) => pod ? `${pod.name} has been archived, so it cannot run campaigns. Choose another pod.` : 'This pod no longer exists. Choose another pod.';
async function editRefusal(tx: Tx, user: SessionUser, c: { podId: string; createdById: string | null }) {
  const [pod, creator] = await Promise.all([tx.pod.findUnique({ where: { id: c.podId }, select: { name: true } }), c.createdById ? tx.user.findUnique({ where: { id: c.createdById }, select: { name: true } }) : null]);
  return whyNotEditCampaign(user, c, pod?.name ?? 'its pod', creator?.name) ?? 'You cannot change this campaign.';
}

export type Replanned = { outcome: 'republished' | 'withdrawn'; plan: CampaignPlan | null; reason: string | null };

/**
 * A scheduled campaign whose people changed from People: planned again the way its owner planned
 * it, and published in place when the plan still holds, so nobody has to review it again just to
 * keep it starting. When it cannot hold - or a follow-up needs an approval the person making the
 * change cannot give - it goes back for review with the change kept in the request. The caller
 * has already checked that this person may change the campaign's people.
 */
export async function replanScheduledCampaign(id: string, change: (request: CampaignDraft) => CampaignDraft, user: SessionUser, reason: 'people_added' | 'people_removed'): Promise<Replanned> {
  const initial = await prisma.campaign.findUniqueOrThrow({ where: { id } });
  const firstLook = initial.plannerDraft as unknown as CampaignDraft & { request?: CampaignDraft };
  const companies = await prisma.personCache.findMany({ where: { id: { in: change(firstLook.request ?? firstLook).personIds } }, select: { companyId: true } });
  return prisma.$transaction(async tx => {
    await lockAccounts(tx, companies.map(p => p.companyId));
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('campaign-planner-publication'))`;
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`campaign:${id}`}))`;
    const existing = await tx.campaign.findUniqueOrThrow({ where: { id } });
    if (existing.status !== 'SCHEDULED' || await tx.enrollment.count({ where: { campaignId: id } })) throw new Error('This campaign has started. Refresh and try again.');
    const saved = existing.plannerDraft as unknown as CampaignDraft & { request?: CampaignDraft; sequenceIds?: Record<string, string> };
    const request = CampaignDraftSchema.parse(change(CampaignDraftSchema.parse(saved.request ?? saved)));
    const approvable = !existing.followupSourceId || canApproveCampaign(user, existing.podId);
    const plan = request.startDate >= todayIn(workspaceTimezone()) ? await planCampaign(request, user, id, { reshapeOutreach: outreachIsAutomatic(request, id), forPublish: true, authorized: true }, tx) : null;
    if (plan?.calendar.valid && approvable) {
      const d = plan.draft;
      const sequenceIds = await saveFlows(tx, d.flows, existing.plannerDraft);
      await tx.campaign.update({ where: { id }, data: { personIds: d.personIds, startsPerFoPerDay: d.defaultBatchSize, sequenceId: sequenceIds.default, plannerDraft: json({ ...d, sequenceIds, request }), publishedPlan: json({ ...plan.calendar, sequenceIds, ...(plan.cold ? { cold: { ...plan.cold, leftOut: plan.leftOut.map(l => ({ id: l.id, name: l.name, reason: l.reason })) } } : {}) }) } });
      await dropStaleFlows(tx, existing.plannerDraft, sequenceIds);
      await logAudit({ entityType: 'campaign', entityId: id, action: 'calendar_republished', actor: userActor(user), details: { reason, people: d.personIds.length, leftOut: plan.leftOut.length } }, tx);
      return { outcome: 'republished', plan, reason: null };
    }
    // Back for review, the change kept: the editor opens the request, and the draft it came from
    // says the same, so nothing still lists who was taken out.
    await tx.campaign.update({ where: { id }, data: { personIds: request.personIds, plannerDraft: json({ ...saved, ...change(saved), sequenceIds: saved.sequenceIds, request }), publishedPlan: Prisma.DbNull, approvedAt: null, approvedById: null, status: existing.followupSourceId ? 'PENDING_APPROVAL' : 'DRAFT' } });
    await logAudit({ entityType: 'campaign', entityId: id, action: reason, actor: userActor(user), details: { calendarNeedsReview: true } }, tx);
    // A whole sentence, because People shows it as the reason the campaign went back to draft.
    const why = !approvable ? `Follow-up campaigns need a Sales Leader or Pod Manager of ${(await tx.pod.findUnique({ where: { id: existing.podId }, select: { name: true } }))?.name ?? 'their pod'}, or an admin, to publish them again.` : plan ? plan.calendar.issues[0]?.title ?? 'Its people no longer fit its dates.' : `Its start date, ${shortDateLabel(request.startDate)}, has passed.`;
    return { outcome: 'withdrawn', plan, reason: why };
  }, { timeout: 60000 });
}

