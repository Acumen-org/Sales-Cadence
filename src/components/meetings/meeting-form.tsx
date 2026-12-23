'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { optionLabel } from '@/lib/twenty/labels';
import { PRODUCTS } from '@/lib/workspace';
import { createMeetingAction, inspectMeetingLinkAction, linkAttendanceAction, linkTranscriptAction, peopleFromTranscriptAction, updateMeetingAction, type LinkSuggestion, type ProspectOption, type TeamOption } from '@/lib/actions/meetings';
import { extractRecordingUrl, parseMeetingLink, recordingLinkProblem } from '@/lib/meetings/providers';
import { ActionForm } from '@/components/action-form';
import { IconCheck, IconClose, IconExternal } from '@/components/icons';
import { EmbedGuide } from './embed-guide';
import { MeetingPeople, type PeopleValue } from './meeting-people';

export type MeetingFormValues = {
  id?: string;
  title: string;
  sourceUrl: string;
  /** The meeting was not recorded, or was held in person: no link is asked for. */
  notRecorded?: boolean;
  /** The player the saved link plays through, when Cadence found one. */
  embedUrl?: string | null;
  mediaUrl?: string | null;
  /** The FO who booked it, credited with it. */
  bookedById: string;
  /** The meeting's day, YYYY-MM-DD. */
  occurredAt: string;
  products?: string[];
  team: TeamOption[];
  prospects: ProspectOption[];
  transcript: string;
  /** S18: the fingerprint of the transcript the form opened on (src/lib/meetings/transcript-key.ts). */
  transcriptKey?: string;
  /** Who was on the meeting when the form opened (attendeesKey in src/lib/meetings/attendees.ts). */
  attendeesKey?: string;
};

type Filled = { title?: string; occurredAt?: string; transcript?: string; /** Who Teams' attendance list added to the form. */ people?: { userIds: string[]; personIds: string[] } };
/** Who Teams' attendance list named for the link url, as the form showed them. */
type Shown = { url: string; userIds: string[]; personIds: string[] };
/** Who the form names from our side (Booked by and the team), as one key: Teams looks for the call among their meetings. */
const namedOf = (p: PeopleValue) => [p.bookedById, ...p.team.map((t) => t.userId).sort()].join(',');

/** Where a link that cannot play here opens. */
const OPENS_IN: Record<string, string> = { TEAMS: 'Teams', ZOOM: 'Zoom', GOOGLE_MEET: 'Google Meet', SHAREPOINT: 'SharePoint', DRIVE: 'Google Drive' };

const looksLikeUrl = (v: string) => /^https?:\/\/[^\s/]+\.[^\s/]+\S*$/i.test(v.trim());

/** The recording as it will play: the player itself when Cadence can frame it. */
function Preview({ embedUrl, mediaUrl, title }: { embedUrl: string | null; mediaUrl: string | null; title: string }) {
  return (
    <div className="aspect-video w-[300px] shrink-0 overflow-hidden rounded-lg bg-ink-900">
      {mediaUrl
        ? <video src={mediaUrl} controls preload="metadata" className="h-full w-full" aria-label={`Preview of ${title || 'the recording'}`} />
        : embedUrl ? <iframe src={embedUrl} title={`Preview of ${title || 'the recording'}`} allow="autoplay; fullscreen; encrypted-media" allowFullScreen className="h-full w-full border-0" /> : null}
    </div>
  );
}

/**
 * Add or edit a meeting (owner, 29 October 2026: "super easy to do, and it does not look like a lot
 * of work"). Paste the recording and it is read at once: whether it plays here (shown by playing it),
 * the title and the day from the file or the page, and a Teams recording's transcript from
 * Microsoft, whose speakers fill in who was there where they are known. Then three things only a
 * person knows: who booked it, who was on the call from our side, and which prospects, each with
 * which meeting with us this is. Products last. Everything filled in stays editable.
 *
 * The form has no transcript box (owner, 2 December 2026). A transcript the link brings is carried
 * in a hidden field and saved with the meeting; an edit sends the stored one back untouched. Pasting
 * one by hand is the "Add a transcript" card on the meeting's own page.
 */
export function MeetingForm({ fos, initial, mode }: { fos: { id: string; name: string }[]; initial: MeetingFormValues; mode: 'create' | 'edit' }) {
  const router = useRouter();
  const [url, setUrl] = useState(initial.sourceUrl);
  const [notRecorded, setNotRecorded] = useState(Boolean(initial.notRecorded));
  const [title, setTitle] = useState(initial.title);
  const [occurredAt, setOccurredAt] = useState(initial.occurredAt);
  const [people, setPeople] = useState<PeopleValue>({ bookedById: initial.bookedById, team: initial.team, prospects: initial.prospects });
  const [products, setProducts] = useState<string[]>(initial.products ?? []);
  const [transcript, setTranscript] = useState(initial.transcript);
  const [suggestion, setSuggestion] = useState<LinkSuggestion | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState<string | null>(null);
  const [filledNote, setFilledNote] = useState<string[]>([]);
  const [fetchingTranscript, setFetchingTranscript] = useState(false);
  const [fetchingPeople, setFetchingPeople] = useState(false);
  // What Teams' attendance list said, when it filled nothing or left people for the save.
  const [teamsNote, setTeamsNote] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  // Teams has not found the call yet for this link, asked with these people named: asked again once others are.
  const [retry, setRetry] = useState<{ url: string; named: string } | null>(null);
  const peopleAsk = useRef(0);
  // What the last link put in the form, so a later link can take back exactly that and nothing typed.
  const filled = useRef<Filled>({});
  const lastRead = useRef(initial.sourceUrl.trim());
  const latest = useRef(0);
  const [reading, start] = useTransition();
  // Kept current for the async steps below, which outlive the render that started them.
  const state = useRef({ title, occurredAt, transcript, people });
  state.current = { title, occurredAt, transcript, people };

  const parsed = url.trim() && !notRecorded ? parseMeetingLink(url) : null;
  const invalid = Boolean(parsed?.note?.includes('does not look like a URL'));
  const saved = Boolean(initial.sourceUrl && url.trim() === initial.sourceUrl);
  // Only a meeting recording (owner, 18 Dec 2026). A link the meeting was saved with before stays as it is;
  // a link a new meeting starts with (a person's recording from the CRM) is asked like any other.
  const keptLink = mode === 'edit' && saved;
  const linkProblem = parsed && !invalid && !keptLink ? recordingLinkProblem(url) : null;
  const embedUrl = suggestion?.embedUrl ?? parsed?.embedUrl ?? (saved ? initial.embedUrl ?? null : null);
  const mediaUrl = suggestion?.mediaUrl ?? parsed?.mediaUrl ?? (saved ? initial.mediaUrl ?? null : null);
  const plays = Boolean(embedUrl || mediaUrl);
  const sharePointWithoutPlayer = Boolean(parsed && parsed.provider === 'SHAREPOINT' && !plays && !reading);

  /** Fill the form from what speakers a transcript names: added to the lists, never removing anyone. */
  const addSpeakers = async (text: string) => {
    const found = await peopleFromTranscriptAction(text).catch(() => null);
    if (!found?.ok || (!found.team.length && !found.prospects.length)) return [];
    const { team, prospects } = state.current.people;
    const newTeam = found.team.filter((t) => !team.some((x) => x.userId === t.userId));
    const newProspects = found.prospects.filter((p) => !prospects.some((x) => x.personId === p.personId));
    if (newTeam.length || newProspects.length) setPeople((p) => ({ ...p, team: [...p.team, ...newTeam.filter((t) => !p.team.some((x) => x.userId === t.userId))], prospects: [...p.prospects, ...newProspects.filter((n) => !p.prospects.some((x) => x.personId === n.personId))] }));
    return [...newTeam, ...newProspects].map((x) => x.name);
  };

  /** Takes out of Who was there whoever a link's attendance list put in, and nobody else. */
  const takeBack = (was: Filled['people']) => {
    if (!was || (!was.userIds.length && !was.personIds.length)) return;
    setPeople((p) => ({ ...p, team: p.team.filter((t) => !was.userIds.includes(t.userId)), prospects: p.prospects.filter((x) => !was.personIds.includes(x.personId)) }));
  };

  /**
   * Who was there from the call's Teams attendance list (owner, 23 Dec 2026): our team and the prospects
   * go into the form at once, never removing anyone; guests are added when the meeting is saved. Says
   * what happened either way. A call not found yet is asked again once Booked by or the team changes:
   * one of them may have organized it.
   */
  const addAttendance = async (target: string, ticket: number) => {
    const mine = ++peopleAsk.current;
    const asked = namedOf(state.current.people);
    setRetry(null);
    setTeamsNote(null);
    setFetchingPeople(true);
    const a = await linkAttendanceAction(target, state.current.people.bookedById || null, state.current.people.team.map((x) => x.userId)).catch(() => null);
    // A new link, or a later ask for this one, answers instead.
    if (ticket !== latest.current || mine !== peopleAsk.current) return;
    setFetchingPeople(false);
    if (!a) { setRetry({ url: target, named: asked }); setTeamsNote('Cadence could not ask Teams who was there. It asks again after you save.'); return; }
    if (!a.ok) { if (a.again) setRetry({ url: target, named: asked }); setTeamsNote(a.why); return; }
    const { team, prospects } = state.current.people;
    const newTeam = a.team.filter((t) => !team.some((x) => x.userId === t.userId));
    const newProspects = a.prospects.filter((p) => !prospects.some((x) => x.personId === p.personId));
    if (newTeam.length || newProspects.length) setPeople((p) => ({ ...p, team: [...p.team, ...newTeam.filter((t) => !p.team.some((x) => x.userId === t.userId))], prospects: [...p.prospects, ...newProspects.filter((n) => !p.prospects.some((x) => x.personId === n.personId))] }));
    filled.current = { ...filled.current, people: { userIds: newTeam.map((t) => t.userId), personIds: newProspects.map((p) => p.personId) } };
    setShown({ url: target, userIds: a.team.map((t) => t.userId), personIds: a.prospects.map((p) => p.personId) });
    if (newTeam.length || newProspects.length) setFilledNote((n) => [...n, ...[...newTeam, ...newProspects].map((x) => x.name)]);
    setTeamsNote(a.others.length ? `Also on the call, added when you save: ${a.others.join(', ')}.` : !a.team.length && !a.prospects.length ? 'Teams lists nobody Cadence can add for this call.' : null);
  };

  const read = (link: string) => {
    const target = link.trim();
    if (!target || !looksLikeUrl(target)) return;
    // A link Cadence does not take is not read: the form says why under the box.
    if (recordingLinkProblem(target) && !(mode === 'edit' && target === initial.sourceUrl.trim())) { lastRead.current = target; setSuggestion(null); setFilledNote([]); return; }
    lastRead.current = target;
    const ticket = ++latest.current;
    setError(null);
    setExisting(null);
    start(async () => {
      const r = await inspectMeetingLinkAction(target, initial.id ?? null).catch(() => null);
      if (ticket !== latest.current) return;
      if (!r) { setError('The link could not be read. Check it and paste it again.'); return; }
      if (!r.ok) { setError(r.error); return; }
      const now = state.current;
      // What the previous link filled and nobody changed since goes back first.
      const was = filled.current;
      if (was.title !== undefined && now.title === was.title) setTitle(initial.title);
      if (was.occurredAt !== undefined && now.occurredAt === was.occurredAt) setOccurredAt(initial.occurredAt);
      if (was.transcript !== undefined && now.transcript === was.transcript) setTranscript(initial.transcript);
      takeBack(was.people);
      setShown(null);
      setTeamsNote(null);
      setRetry(null);
      setFetchingPeople(false);
      filled.current = {};
      if (r.data.existingMeetingId) { setExisting(r.data.existingMeetingId); setSuggestion(null); setFilledNote([]); return; }
      setSuggestion(r.data);
      const put: Filled = {};
      const note: string[] = [];
      const titleNow = was.title !== undefined && now.title === was.title ? initial.title : now.title;
      if (r.data.title && !titleNow.trim()) { setTitle(put.title = r.data.title); note.push('title'); }
      if (r.data.date) { setOccurredAt(put.occurredAt = r.data.date); note.push('date'); }
      const transcriptNow = was.transcript !== undefined && now.transcript === was.transcript ? initial.transcript : now.transcript;
      if (r.data.transcript && !transcriptNow.trim()) { setTranscript(put.transcript = r.data.transcript); note.push('transcript'); }
      filled.current = put;
      setFilledNote(note);
      // Asked beside the transcript: both look for the same call in Teams.
      const people = r.data.attendanceFromTeams ? addAttendance(target, ticket) : null;
      if (put.transcript) { const names = await addSpeakers(put.transcript); if (names.length && ticket === latest.current) setFilledNote((n) => [...n, ...names]); }
      if (r.data.transcriptFromTeams && !transcriptNow.trim()) {
        setFetchingTranscript(true);
        const t = await linkTranscriptAction(target, state.current.people.team.map((x) => x.userId)).catch(() => null);
        if (ticket !== latest.current) return;
        setFetchingTranscript(false);
        if (t?.ok && t.transcript && !state.current.transcript.trim()) {
          setTranscript(t.transcript);
          filled.current = { ...filled.current, transcript: t.transcript };
          setFilledNote((n) => [...n, 'transcript']);
          const names = await addSpeakers(t.transcript);
          if (names.length && ticket === latest.current) setFilledNote((n) => [...n, ...names]);
        }
      }
      await people;
    });
  };

  // Typing or editing the link reads it once it settles; pasting reads it straight away.
  useEffect(() => {
    const target = url.trim();
    if (!target || target === lastRead.current || !looksLikeUrl(target)) return;
    const timer = window.setTimeout(() => read(target), 700);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  // Booked by or the team changed after Teams did not find the call: asked again with them, once the picking settles.
  const named = namedOf(people);
  useEffect(() => {
    if (!retry || retry.named === named || retry.url !== url.trim() || retry.url !== lastRead.current) return;
    const timer = window.setTimeout(() => { void addAttendance(retry.url, latest.current); }, 800);
    return () => window.clearTimeout(timer);
  }, [named, retry, url]);

  const pasted = (text: string) => {
    const next = extractRecordingUrl(text);
    setUrl(next);
    if (looksLikeUrl(next)) read(next);
  };
  const clearLink = () => { setUrl(''); setSuggestion(null); setError(null); setExisting(null); setFilledNote([]); takeBack(filled.current.people); filled.current = { ...filled.current, people: undefined }; setShown(null); setTeamsNote(null); setRetry(null); setFetchingPeople(false); setFetchingTranscript(false); lastRead.current = ''; latest.current++; };

  const missing = [
    !notRecorded && !url.trim() && 'recording link',
    !title.trim() && 'title',
    !occurredAt && 'date',
    !people.bookedById && 'booked by',
    !people.team.length && 'our team on the call',
    !people.prospects.length && 'prospects',
    !products.length && 'products',
  ].filter(Boolean) as string[];

  return (
    <ActionForm
      action={mode === 'create' ? createMeetingAction : updateMeetingAction}
      className="divide-y divide-line"
      onSuccess={(r) => {
        if (r.redirectTo) router.push(r.redirectTo);
        else router.refresh();
      }}
    >
      {initial.id ? <input type="hidden" name="meetingId" value={initial.id} /> : null}

      <section className="space-y-3 pb-6">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center"><h2 id="recording-heading" className="text-[14px] font-medium text-ink-900">Recording</h2><span className="ml-0.5 text-[12px] leading-4 text-red-600" aria-hidden>*</span></div>
          <label className="ml-auto flex cursor-pointer items-center gap-2 text-[13px] font-normal text-ink-700">
            <input type="checkbox" name="notRecorded" checked={notRecorded} onChange={(e) => { setNotRecorded(e.target.checked); setError(null); setExisting(null); }} className="h-4 w-4 rounded" />
            Not recorded or in person
          </label>
        </div>
        <div className={clsx('relative', notRecorded && 'opacity-50')}>
          <input
            id="meeting-link"
            name="sourceUrl"
            aria-label="Recording link"
            aria-required={!notRecorded}
            disabled={notRecorded}
            value={url}
            onChange={(e) => setUrl(extractRecordingUrl(e.target.value))}
            onPaste={(e) => { e.preventDefault(); pasted(e.clipboardData.getData('text')); }}
            onBlur={() => { if (url.trim() !== lastRead.current) read(url); }}
            placeholder={notRecorded ? 'No recording for this meeting' : 'Paste the recording link: Teams (SharePoint or OneDrive), Zoom cloud or Google Drive'}
            className="!h-11 !pr-10 !text-[14px] disabled:cursor-not-allowed disabled:bg-canvas"
            autoFocus={mode === 'create' && !initial.sourceUrl}
          />
          {url && !notRecorded ? <button type="button" aria-label="Clear the link" onClick={clearLink} className="absolute right-2 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-md text-ink-400 hover:bg-canvas hover:text-ink-700"><IconClose size={14} /></button> : null}
        </div>

        {error ? <p role="alert" className="text-[13px] text-red-700">{error}</p> : null}
        {invalid ? <p role="alert" className="text-[13px] text-red-700">{parsed?.note}</p> : null}
        {linkProblem ? <p role="alert" className="text-[13px] text-red-700">{linkProblem}</p> : null}

        {existing ? (
          <div role="status" className="flex items-center gap-3 rounded-xl border border-line bg-white px-4 py-3 text-[13px] text-ink-900">
            <span className="flex-1">This meeting is already in Cadence.</span>
            <Link href={`/meetings/${existing}`} className="btn-secondary btn-sm">Open it</Link>
          </div>
        ) : parsed && !invalid && !linkProblem ? (
          <div className={clsx('flex items-center gap-5 rounded-xl border p-3', plays ? 'border-line bg-white' : 'border-line bg-canvas/50')} aria-live="polite" aria-busy={reading}>
            {reading && !plays ? (
              <div className="aspect-video w-[300px] shrink-0 animate-pulse rounded-lg bg-ink-100" />
            ) : plays ? (
              <Preview embedUrl={embedUrl} mediaUrl={mediaUrl} title={title} />
            ) : (
              <div className="grid aspect-video w-[300px] shrink-0 place-items-center rounded-lg border border-dashed border-ink-200 bg-white text-ink-400"><IconExternal size={22} /></div>
            )}
            <div className="min-w-0 flex-1 space-y-2">
              {reading && !plays ? (
                <div className="text-[15px] text-ink-600">Reading the link…</div>
              ) : plays ? (
                <div className="flex items-center gap-2 text-[15px] font-medium text-ink-900"><IconCheck size={16} className="text-brand-700" />Plays in Cadence</div>
              ) : (
                <div className="flex items-center gap-2 text-[15px] font-medium text-ink-800">{parsed.isJoinLink ? 'Meeting link, no recording' : `Opens in ${OPENS_IN[parsed.provider] ?? 'a new tab'}`}{sharePointWithoutPlayer ? <EmbedGuide /> : null}</div>
              )}
              <div className="text-[13px] text-ink-500">{parsed.label}</div>
              {sharePointWithoutPlayer ? <div className="text-[13px] text-ink-600">Paste its embed code to play it here</div> : null}
              {filledNote.length ? <div className="text-[13px] text-ink-600">Filled in: {filledNote.join(', ')}</div> : null}
              {fetchingTranscript ? <div className="text-[13px] text-ink-600">Finding the transcript in Teams…</div> : null}
              {fetchingPeople ? <div className="text-[13px] text-ink-600">Finding who was there in Teams…</div> : null}
              {teamsNote ? <div className="text-[13px] text-ink-700">{teamsNote}</div> : null}
            </div>
          </div>
        ) : null}
      </section>

      <section className="grid gap-4 py-6 md:grid-cols-[1fr_200px]">
        <div className="space-y-1.5">
          <div className="flex items-center"><label htmlFor="meeting-title">Title</label><span className="ml-0.5 text-[12px] leading-4 text-red-600" aria-hidden>*</span></div>
          <input id="meeting-title" name="title" required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Meeting title" />
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center"><label htmlFor="meeting-date">Date</label><span className="ml-0.5 text-[12px] leading-4 text-red-600" aria-hidden>*</span></div>
          <input id="meeting-date" name="occurredAt" type="date" required value={occurredAt} onChange={(e) => setOccurredAt(e.target.value)} />
        </div>
      </section>

      <section className="space-y-4 py-6">
        <h2 id="people-heading" className="text-[14px] font-medium text-ink-900">Who was there</h2>
        <MeetingPeople fos={fos} value={people} onChange={setPeople} day={occurredAt} meetingId={initial.id ?? null} />
      </section>

      <section className="space-y-3 py-6">
        <div className="flex items-center"><h2 id="products-heading" className="text-[14px] font-medium text-ink-900">Products</h2><span className="ml-0.5 text-[12px] leading-4 text-red-600" aria-hidden>*</span></div>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby="products-heading">
          {PRODUCTS.map((product) => {
            const on = products.includes(product);
            return (
              <label key={product} className={clsx('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-[13px] transition', on ? 'border-ink-900 bg-white text-ink-900' : 'border-line bg-white text-ink-700 hover:border-ink-300')}>
                <input type="checkbox" name="products" value={product} checked={on} onChange={() => setProducts((list) => (on ? list.filter((p) => p !== product) : PRODUCTS.filter((p) => p === product || list.includes(p))))} className="sr-only" />
                <span className={clsx('grid h-4 w-4 place-items-center rounded border', on ? 'border-brand-600 bg-brand-600 text-white' : 'border-ink-300')}>{on ? <IconCheck size={10} /> : null}</span>
                {optionLabel(product)}
              </label>
            );
          })}
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-3 pt-6">
        {/* No transcript box here: what the link brought, or the stored one as it was, goes with the save. */}
        <input type="hidden" name="transcript" value={transcript} />
        {initial.transcriptKey ? <input type="hidden" name="transcriptKey" value={initial.transcriptKey} /> : null}
        {initial.attendeesKey ? <input type="hidden" name="attendeesKey" value={initial.attendeesKey} /> : null}
        {/* Who Teams named for this link and was taken off here: not added back after the save. */}
        {shown && shown.url === url.trim() ? <input type="hidden" name="teamsSkipUsersJson" value={JSON.stringify(shown.userIds.filter((id) => !people.team.some((t) => t.userId === id)))} /> : null}
        {shown && shown.url === url.trim() ? <input type="hidden" name="teamsSkipPeopleJson" value={JSON.stringify(shown.personIds.filter((id) => !people.prospects.some((p) => p.personId === id)))} /> : null}
        <button type="submit" className="btn-primary" disabled={(mode === 'create' && Boolean(existing)) || missing.length > 0 || invalid || Boolean(linkProblem)}>
          {mode === 'create' ? 'Add meeting' : 'Save changes'}
        </button>
        <Link href={initial.id ? `/meetings/${initial.id}` : '/meetings'} className="btn-secondary">
          Cancel
        </Link>
        {missing.length ? <span className="text-[13px] text-ink-500">Still needed: {missing.join(', ')}</span> : null}
      </div>
    </ActionForm>
  );
}
