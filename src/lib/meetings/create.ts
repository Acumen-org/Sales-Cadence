import { z } from 'zod';
import type { Meeting, Prisma, Role } from '@prisma/client';
import { prisma } from '../db';
import { PRODUCTS } from '../workspace';
import { ROLES_NEEDING_POD, toActor } from '../auth/rbac';
import { logAudit, userActor, type AuditActor } from '../audit';
import { afterResponse } from '../engine/sync-out';
import { externalPeopleWhere } from '../internal-organizations';
import { inspectLink } from './resolve-media';
import { AttendeesChanged, holdAttendees, resolveAttendees, type AttendeeSelection } from './attendees';
import { renumberProspects } from './numbering';
import { meetingCompany } from './account';
import { fetchMeetingTranscript } from './teams-transcript';
import { addTeamsAttendees } from './teams-attendance';
import { pushMeetingToCrm, removeMeetingFromCrm } from './crm';
import { extractRecordingUrl, parseMeetingLink, recordingLinkProblem } from './providers';
import { sharePointPlayer, needsPlayer } from './sharepoint-player';
import { libraryFieldsFor } from './library';
import { approvalForSave, askForApproval, declinedTwin, settleApprovalAsks } from './approval';
import { detectTranscriptFormat } from './transcript';
import { meetingDayInstant, parseMeetingDay } from './day';

/*
 * The one place a meeting is made (owner, 2 Dec 2026): the meeting form (actions/meetings.ts) and the
 * Baserow import (src/lib/baserow) both save through `createMeeting`, so the approval of a meeting
 * with no recording, its prospects' numbers, the CRM write, the library copy and the audit entry are
 * the same whoever adds it. What differs is only who added it: a signed-in user, or a system actor.
 */

export const MeetingSchema = z.object({
  title: z.string().trim().min(1).max(200),
  // A pasted embed code is reduced to its src before validation, so Share > Embed works as pasted.
  sourceUrl: z.preprocess((v) => (typeof v === 'string' && v.trim() ? extractRecordingUrl(v) : ''), z.string().trim().max(8192).refine((url) => url === '' || /^https?:\/\/\S+$/i.test(url), 'Use an http or https recording link, or leave it blank.')),
  bookedById: z.string().trim().min(1, 'Choose who booked the meeting.'),
  occurredAt: z.string().trim().min(1),
  // A meeting can be about more than one product, so unknown values are dropped rather than
  // rejected: the list is ours, and a stale form should not lose the rest of the edit. At least
  // one is required (owner, 29 October 2026).
  products: z.array(z.string()).default([]).transform((v) => PRODUCTS.filter((p) => v.includes(p))).refine((v) => v.length > 0, 'Choose the products the meeting was about.'),
  transcript: z.string().max(2_000_000).optional().nullable(),
  notRecorded: z.boolean(),
}).transform((d) => (d.notRecorded ? { ...d, sourceUrl: '' } : d))
  // The recording is mandatory (owner, 17 November 2026), unless the meeting was not recorded or was in person.
  .refine((d) => d.notRecorded || d.sourceUrl !== '', { message: 'Paste the recording link, or tick "Not recorded or in person".', path: ['sourceUrl'] })
  .refine((d) => d.notRecorded || !parseMeetingLink(d.sourceUrl).isJoinLink, { message: 'That is a link to join the meeting, not its recording. Paste the recording link from OneDrive.', path: ['sourceUrl'] });

export type MeetingFields = z.infer<typeof MeetingSchema>;

export type MeetingAttendeeInput = Awaited<ReturnType<typeof resolveAttendees>>[number] & { prospect: boolean };

/**
 * Who was there: the team on the call and the prospects, both required. Anyone else already on the
 * meeting (a guest typed in before the form had these two lists, or a name an import could not match
 * to a user) stays, by name.
 */
export async function meetingPeople(chosen: { teamIds: string[]; prospectIds: string[] }, hostUserId: string | null, keep: AttendeeSelection[] = []): Promise<{ attendees: MeetingAttendeeInput[]; prospectIds: string[] } | { error: string }> {
  // Each person once: the counts below compare what was chosen with what the database holds.
  const teamIds = [...new Set(chosen.teamIds)];
  const prospectIds = [...new Set(chosen.prospectIds)];
  if (!teamIds.length) return { error: 'Choose who from the team was on the call.' };
  if (!prospectIds.length) return { error: 'Choose the prospects the meeting was with.' };
  const [users, people, outside] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: teamIds }, active: true }, select: { id: true } }),
    prisma.personCache.findMany({ where: { id: { in: prospectIds }, deletedAt: null }, select: { id: true } }),
    // S13: a prospect is someone outside the team, as the picker offers them, not any CRM record.
    externalPeopleWhere({ keepBlocked: true }).then(async (notTeam) => prisma.personCache.count({ where: { AND: [{ id: { in: prospectIds }, deletedAt: null }, notTeam] } })),
  ]);
  if (users.length !== teamIds.length) return { error: 'Someone chosen from the team no longer has access to Cadence. Remove them and try again.' };
  if (people.length !== prospectIds.length) return { error: 'A prospect chosen is no longer in the CRM. Remove them and try again.' };
  if (outside !== prospectIds.length) return { error: 'A prospect chosen is on our team or at one of our own companies. Choose the people the meeting was with.' };
  let resolved: Awaited<ReturnType<typeof resolveAttendees>>;
  try {
    resolved = await resolveAttendees([
      ...teamIds.map((userId) => ({ userId, name: null, email: null })),
      ...prospectIds.map((personId) => ({ personId, name: null, email: null })),
      ...keep,
    ], hostUserId);
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Unable to resolve who was there.' };
  }
  const attendees = resolved.map((a) => ({ ...a, prospect: Boolean(a.personId && !a.userId && prospectIds.includes(a.personId)) }));
  const prospects = attendees.filter((a) => a.prospect).map((a) => a.personId!);
  if (!prospects.length) return { error: 'Everyone chosen as a prospect is on our team. Choose the people the meeting was with.' };
  return { attendees, prospectIds: prospects };
}

/**
 * After a meeting's prospects, date or existence change: number again everyone it touched, and
 * write to Twenty this meeting and every other one whose numbers moved. A SharePoint recording
 * without a transcript gets its Teams transcript first, so Twenty hears about that too. `by` is the
 * user saving it; the transcript is asked for them, the booker and the team on the call (S01).
 * Then whoever Teams' attendance list names and the meeting lacks is added, once per recording link
 * (teams-attendance.ts, owner 15 Dec 2026).
 */
export async function afterMeetingChange(meetingId: string | null, personIds: Iterable<string>, fetchTranscript = false, by: { id: string; name?: string | null } | null = null) {
  const changed = await renumberProspects(personIds);
  await afterResponse(async () => {
    if (meetingId && fetchTranscript) await fetchMeetingTranscript(meetingId, by).catch(() => false);
    for (const id of new Set([...(meetingId ? [meetingId] : []), ...changed])) await pushMeetingToCrm(id);
    if (meetingId) await addTeamsAttendees(meetingId, by, { onlyIfNotDone: true }).catch(() => null);
  });
}

/** Who the form filled in from this recording's Teams list and was taken off, kept with the link it was read for. */
export function attendanceSkip(sourceUrl: string, skip: { userIds: string[]; personIds: string[] } | undefined): { teamsAttendanceSkip?: Prisma.InputJsonValue } {
  if (!sourceUrl.trim() || !skip || (!skip.userIds.length && !skip.personIds.length)) return {};
  return { teamsAttendanceSkip: { url: sourceUrl.trim(), userIds: skip.userIds, personIds: skip.personIds } };
}

/** Who adds the meeting: someone signed in, or a system (an import), which has no user. */
export type MeetingAuthor =
  | { user: { id: string; name?: string | null; email?: string | null; role: Role; podIds: string[] } }
  | { system: AuditActor; /** Kept in the audit entry with the rest, e.g. the row it came from. */ details?: Record<string, Prisma.InputJsonValue> };

export type CreateMeetingResult = { ok: true; meeting: Meeting; /** What to tell whoever saved it about the approval, or ''. */ asked: string } | { ok: false; error: string };

/**
 * Save a new meeting. `d` has been through MeetingSchema. A user's meeting is theirs (`createdById`);
 * a system's has no creator, is never approved by being added, and its transcript is asked for its
 * booker and its team on the call, like every meeting's. `withMeeting` runs in the same transaction
 * as the save, so what it writes is saved with the meeting or not at all.
 */
export async function createMeeting(
  d: MeetingFields,
  chosen: { teamIds: string[]; prospectIds: string[]; guests?: AttendeeSelection[] },
  by: MeetingAuthor,
  opts: { numberCheckIds?: string[]; withMeeting?: (tx: Prisma.TransactionClient, meeting: Meeting) => Promise<void>; /** Who the form filled in from Teams and was taken off (teams-attendance.ts). */ teamsSkip?: { userIds: string[]; personIds: string[] } } = {},
): Promise<CreateMeetingResult> {
  const user = 'user' in by ? by.user : null;
  if (!(await prisma.user.findFirst({ where: { id: d.bookedById, active: true, role: { in: ROLES_NEEDING_POD } }, select: { id: true } }))) return { ok: false, error: 'Choose who booked the meeting.' };
  const day = parseMeetingDay(d.occurredAt);
  if (!day) return { ok: false, error: 'Pick a valid date.' };
  const occurredAt = meetingDayInstant(day);
  // Only a meeting recording (owner, 18 Dec 2026), from whoever adds it, the form or an import.
  const linkProblem = d.sourceUrl ? recordingLinkProblem(d.sourceUrl) : null;
  if (linkProblem) return { ok: false, error: linkProblem };
  // No link is a meeting without a recording; a SharePoint, OneDrive or Drive link often hands out
  // the file itself when asked, and then the recording plays natively and the transcript follows it.
  // A SharePoint sharing link that does not plays through SharePoint's own player, from Graph.
  const link = d.sourceUrl ? parseMeetingLink(d.sourceUrl) : null;
  const [resolved, player] = await Promise.all([
    link && !link.mediaUrl && !link.isJoinLink ? inspectLink(d.sourceUrl) : null,
    link && !link.embedUrl ? sharePointPlayer(d.sourceUrl) : null,
  ]);
  const mediaUrl = link?.mediaUrl ?? resolved?.mediaUrl ?? null;
  if (link && link.provider === 'OTHER' && link.note?.includes('does not look like a URL')) return { ok: false, error: link.note };

  const people = await meetingPeople(chosen, user?.id ?? null, chosen.guests ?? []);
  if ('error' in people) return { ok: false, error: people.error };
  const { attendees, prospectIds } = people;
  // No account to pick: the meeting is with the company its prospects work at.
  const company = await meetingCompany(prospectIds);
  const transcript = d.transcript?.trim() || resolved?.transcript || null;
  // A declined meeting does not come back as a new one (owner, 20 Nov 2026).
  const declined = await declinedTwin(prospectIds, occurredAt, null);
  if (declined) return { ok: false, error: declined };
  // No recording link: it waits for the booker's Sales Leader, unless whoever adds it may approve it.
  const approval = await approvalForSave({ sourceUrl: d.sourceUrl, bookedById: d.bookedById }, null, user ? toActor(user) : null);

  // S21: the meeting, its number checks and its audit entry are saved together or not at all, so a
  // failed audit write never reports an error for a meeting that was saved (and a retry never duplicates it).
  const checks = user ? opts.numberCheckIds ?? [] : [];
  const meeting = await prisma.$transaction(async (tx) => {
    const created = await tx.meeting.create({
      data: {
        title: d.title,
        bookedById: d.bookedById,
        provider: link?.provider ?? 'OTHER',
        sourceUrl: d.sourceUrl.trim(),
        embedUrl: link?.embedUrl ?? player?.embedUrl ?? null,
        mediaUrl,
        notRecorded: d.notRecorded,
        ...libraryFieldsFor(d.sourceUrl),
        occurredAt,
        companyId: company.id,
        companyName: company.name,
        products: d.products,
        transcript,
        transcriptFormat: transcript ? detectTranscriptFormat(transcript) : null,
        createdById: user?.id ?? null,
        ...approval.data,
        ...attendanceSkip(d.sourceUrl, opts.teamsSkip),
        attendees: { create: attendees },
      },
    });
    // A number someone doubted while adding it is checked against this meeting.
    if (user && checks.length) await tx.meetingNumberTicket.updateMany({ where: { id: { in: checks }, raisedById: user.id, meetingId: null }, data: { meetingId: created.id } });
    const actor = 'user' in by ? userActor(by.user) : by.system;
    await logAudit({ entityType: 'meeting', entityId: created.id, action: 'created', actor, details: { title: created.title, provider: created.provider, attendees: attendees.length, prospects: prospectIds.length, ...('system' in by ? by.details ?? {} : {}) } }, tx);
    if (opts.withMeeting) await opts.withMeeting(tx, created);
    return created;
  });
  // Numbered, then written to Twenty with the meetings whose numbers it moved.
  await afterMeetingChange(meeting.id, prospectIds, !transcript && needsPlayer(meeting.sourceUrl), user);
  const asked = approval.ask ? await askForApproval(meeting.id, 'user' in by ? by.user : { label: by.system.label ?? 'Cadence' }) : '';
  return { ok: true, meeting, asked };
}

// ---------------------------------------------------------------------------
// The Baserow import's changes to a meeting it has already (owner, 9 Dec 2026)
// ---------------------------------------------------------------------------

/** What a later Baserow row brings to a meeting Cadence has: only what the meeting lacks is taken. */
export type MeetingAdditions = { sourceUrl: string; teamIds: string[]; prospectIds: string[]; products: string[] };
type SystemAuthor = { system: AuditActor; details?: Record<string, unknown> };

/** A product as people write it: PHH, Acubooth, Glynac. */
const productWord = (code: string) => (code.length <= 3 ? code : code[0] + code.slice(1).toLowerCase());

/** What of `add` the meeting does not have yet, in words for Settings and the ticket; [] for nothing. */
export function additionWords(add: MeetingAdditions, names: { team: Map<string, string> }): string[] {
  return [
    ...(add.sourceUrl ? ['the recording'] : []),
    ...(add.teamIds.length ? [`${add.teamIds.map((id) => names.team.get(id) ?? 'a colleague').join(', ')} to our team`] : []),
    ...(add.prospectIds.length ? [`${add.prospectIds.length} ${add.prospectIds.length === 1 ? 'prospect' : 'prospects'}`] : []),
    ...(add.products.length ? [`${add.products.length === 1 ? 'product' : 'products'} ${add.products.map(productWord).join(', ')}`] : []),
  ];
}

/**
 * Owner, 9 Dec 2026: "If there is extra info, then merge." A meeting gets what a second row for it
 * brings and it lacks: its recording (only when it has none), people on our team, prospects and
 * products. Nothing on it is replaced or taken off. Saved as the edit forms save, then numbered and
 * written to the CRM; a recording added to a meeting waiting for approval takes it out of approval,
 * as the booker's own "Add recording link" does.
 */
export async function addToMeeting(meetingId: string, wanted: MeetingAdditions, by: SystemAuthor): Promise<{ ok: true; added: MeetingAdditions } | { ok: false; error: string }> {
  const existing = await prisma.meeting.findUnique({ where: { id: meetingId }, include: { attendees: true } });
  if (!existing || existing.review === 'DISMISSED' || existing.approval === 'DECLINED') return { ok: false, error: 'The meeting it belongs to was deleted or declined in Cadence.' };
  const team = new Set(existing.attendees.flatMap((a) => (a.userId && !a.prospect ? [a.userId] : [])));
  const prospects = new Set(existing.attendees.flatMap((a) => (a.prospect && a.personId ? [a.personId] : [])));
  const added: MeetingAdditions = {
    sourceUrl: !existing.sourceUrl.trim() ? wanted.sourceUrl.trim() : '',
    teamIds: [...new Set(wanted.teamIds)].filter((id) => !team.has(id)),
    prospectIds: [...new Set(wanted.prospectIds)].filter((id) => !prospects.has(id)),
    products: [...new Set(wanted.products)].filter((p) => !existing.products.includes(p)),
  };
  const peopleChange = added.teamIds.length > 0 || added.prospectIds.length > 0;
  if (!added.sourceUrl && !peopleChange && !added.products.length) return { ok: true, added };

  const allProspects = [...prospects, ...added.prospectIds];
  let people: { attendees: MeetingAttendeeInput[]; prospectIds: string[] } | null = null;
  if (peopleChange) {
    const guests = existing.attendees.filter((a) => !a.userId && !a.prospect).map((a) => ({ name: a.name, email: a.email }));
    const found = await meetingPeople({ teamIds: [...team, ...added.teamIds], prospectIds: allProspects }, existing.createdById, guests);
    if ('error' in found) return { ok: false, error: found.error };
    people = found;
    const declined = added.prospectIds.length ? await declinedTwin(found.prospectIds, existing.occurredAt, meetingId) : null;
    if (declined) return { ok: false, error: declined };
  }
  const company = people ? await meetingCompany(people.prospectIds) : null;
  const url = added.sourceUrl;
  const link = url ? parseMeetingLink(url) : null;
  const [resolved, player] = await Promise.all([
    link && !link.mediaUrl && !link.isJoinLink ? inspectLink(url) : null,
    link && !link.embedUrl ? sharePointPlayer(url) : null,
  ]);
  const transcript = existing.transcript || resolved?.transcript || null;
  const leavesApproval = Boolean(url) && existing.approval === 'WAITING';
  const now = new Date();
  const saved = await prisma.$transaction(async (tx) => {
    // Only as it was read: a decision or an edit made a moment ago stands, and the next pass tries again.
    const held = await tx.meeting.updateMany({ where: { id: meetingId, approval: existing.approval, review: existing.review, sourceUrl: existing.sourceUrl }, data: { editedAt: now } });
    if (!held.count) return false;
    // Over Who was there as it was read only: people Teams added meanwhile are not deleted.
    if (people) await holdAttendees(tx, meetingId, existing.attendees);
    if (people) await tx.meetingAttendee.deleteMany({ where: { meetingId } });
    await tx.meeting.update({
      where: { id: meetingId },
      data: {
        ...(link ? {
          provider: link.provider, sourceUrl: url, embedUrl: link.embedUrl ?? player?.embedUrl ?? null, mediaUrl: link.mediaUrl ?? resolved?.mediaUrl ?? null, notRecorded: false,
          ...libraryFieldsFor(url, existing),
          ...(transcript !== existing.transcript ? { transcript, transcriptFormat: transcript ? detectTranscriptFormat(transcript) : null } : {}),
        } : {}),
        ...(leavesApproval ? { approval: null, approvalById: null, approvalAt: null } : {}),
        ...(added.products.length ? { products: [...existing.products, ...added.products] } : {}),
        ...(people && company ? { companyId: company.id, companyName: company.name, attendees: { create: people.attendees } } : {}),
      },
    });
    const changes: Record<string, { from: string; to: string }> = {};
    if (url) changes.sourceUrl = { from: existing.sourceUrl, to: url };
    if (added.products.length) changes.products = { from: existing.products.join(','), to: [...existing.products, ...added.products].join(',') };
    if (added.prospectIds.length) changes.prospects = { from: [...prospects].sort().join(','), to: [...allProspects].sort().join(',') };
    await logAudit({ entityType: 'meeting', entityId: meetingId, action: 'updated', actor: by.system, details: { changes, teamAdded: added.teamIds.length, transcriptChanged: transcript !== existing.transcript, ...(by.details ?? {}) } }, tx);
    return true;
  }).catch((error: unknown) => {
    if (error instanceof AttendeesChanged) return false;
    throw error;
  });
  if (!saved) return { ok: false, error: 'The meeting changed in Cadence while the row was read; it is read again at the next pass.' };
  if (leavesApproval) await settleApprovalAsks(meetingId, 'link_added', now);
  await afterMeetingChange(meetingId, allProspects, Boolean(url) && !transcript && needsPlayer(url));
  return { ok: true, added };
}

/**
 * Owner, 9 Dec 2026: "delete in baserow means delete in cadence too". The meeting made from a row
 * deleted in Baserow is deleted as the meeting page's Delete does it: from Cadence and the CRM, its
 * approval asks settled, its prospects' later meetings numbered again. False when it was gone already.
 */
export async function deleteMeetingBy(meetingId: string, by: SystemAuthor): Promise<boolean> {
  const existing = await prisma.meeting.findUnique({ where: { id: meetingId }, include: { attendees: { select: { personId: true, prospect: true } } } });
  if (!existing) return false;
  const gone = await prisma.meeting.deleteMany({ where: { id: meetingId } });
  if (!gone.count) return false;
  if (existing.approval === 'WAITING') await settleApprovalAsks(meetingId, 'deleted');
  await logAudit({ entityType: 'meeting', entityId: meetingId, action: 'deleted', actor: by.system, details: { title: existing.title, ...(by.details ?? {}) } });
  await removeMeetingFromCrm(existing);
  await afterMeetingChange(null, existing.attendees.flatMap((a) => (a.prospect && a.personId ? [a.personId] : [])));
  return true;
}
