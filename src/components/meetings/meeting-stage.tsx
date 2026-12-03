'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import type { MeetingProvider } from '@prisma/client';
import { activeCueIndex, formatCueTime, parseTranscript, type TranscriptCue, type TranscriptFormat } from '@/lib/meetings/transcript';
import { IconExternal, IconSearch } from '@/components/icons';

type Props = {
  title: string;
  provider: MeetingProvider;
  sourceUrl: string;
  embedUrl: string | null;
  mediaUrl: string | null;
  providerLabel: string;
  providerNote: string | null;
  isJoinLink: boolean;
  transcript: string | null;
  transcriptFormat: string | null;
};

/** A source that fails is loaded again once; one that fails again this soon after is given up on. */
const RELOAD_AGAIN_MS = 5 * 60_000;

/** The source for its nth load. Cadence's own route is asked afresh; another site's address is left as it is (it may be signed). */
const sourceFor = (mediaUrl: string, reloads: number) => (reloads && mediaUrl.startsWith('/') ? `${mediaUrl}${mediaUrl.includes('?') ? '&' : '?'}again=${reloads}` : mediaUrl);

/**
 * The recording surface: a native player for media files, an iframe for providers that allow
 * framing (SharePoint/OneDrive for Teams, Google Drive for Meet), and a link-out card otherwise.
 * The transcript sits underneath and, when we own the player, clicking a line seeks to it.
 *
 * A recording in the company library comes with both: the file through Cadence's own route, so the
 * transcript follows it, and SharePoint's frame for when the file will not play (2 December 2026).
 */
export function MeetingStage(p: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [open, setOpen] = useState(true);
  const [q, setQ] = useState('');
  const [active, setActive] = useState<number | null>(null);
  const [follow, setFollow] = useState(true);
  const listRef = useRef<HTMLOListElement | null>(null);
  // Keep the spoken line in view while the recording plays; a reader who scrolls away turns it off.
  useEffect(() => {
    if (!follow || active === null) return;
    listRef.current?.querySelector<HTMLElement>(`[data-cue="${active}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [active, follow]);
  // A recording link that no longer resolves left a black rectangle and a spinner that never
  // finished, with nothing to click. Losing the media falls back to the provider's frame where
  // there is one, and otherwise to a panel that at least offers the source.
  const [mediaFailed, setMediaFailed] = useState(false);
  // The library's download address lapses after about an hour, and a first load can fail: the
  // source is loaded again, once, and picks up where it stood. Where it stood is read from the
  // player when it fails, never kept in state while it plays.
  const [reloads, setReloads] = useState(0);
  const reloadedAt = useRef(0);
  const resume = useRef<{ time: number; playing: boolean } | null>(null);
  const heard = useRef(-1);
  const mediaError = () => {
    // Once for each load, however its failure is noticed.
    if (heard.current === reloads) return;
    heard.current = reloads;
    const v = videoRef.current;
    const now = Date.now();
    if (now - reloadedAt.current < RELOAD_AGAIN_MS) {
      resume.current = null;
      setActive(null);
      setMediaFailed(true);
      return;
    }
    reloadedAt.current = now;
    resume.current = v ? { time: v.currentTime, playing: !v.paused && !v.ended } : null;
    setReloads((n) => n + 1);
  };
  // A source that failed before this page woke up in the browser fired its error unheard; the
  // player still holds it.
  useEffect(() => {
    if (videoRef.current?.error) mediaError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { cues, format } = useMemo(() => {
    if (!p.transcript) return { cues: [] as TranscriptCue[], format: null as string | null };
    const parsed = parseTranscript(p.transcript, (p.transcriptFormat as TranscriptFormat | null) ?? undefined);
    return { cues: parsed.cues, format: parsed.format };
  }, [p.transcript, p.transcriptFormat]);

  // Each line with its place in the whole transcript, worked out once and not per line on every render.
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const rows = cues.map((c, cueIndex) => ({ c, cueIndex }));
    if (!needle) return rows;
    return rows.filter(({ c }) => c.text.toLowerCase().includes(needle) || (c.speaker ?? '').toLowerCase().includes(needle));
  }, [cues, q]);

  // A transcript pasted as plain text carries no times: it can be read and searched, but it cannot
  // follow the recording (every line would "start" at zero, and the last one would light up).
  const timed = useMemo(() => cues.some((c) => c.start > 0 || c.end !== null), [cues]);
  const canSeek = Boolean(p.mediaUrl) && !mediaFailed && timed;

  const seek = (seconds: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = seconds;
    void v.play().catch(() => {});
  };

  return (
    <div className="space-y-3">
      {!p.sourceUrl && !p.mediaUrl ? null : mediaFailed && !p.embedUrl ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-white px-4 py-3">
          <span className="text-[13px] font-medium text-ink-900">Recording unavailable</span>
          <a href={p.sourceUrl} target="_blank" rel="noreferrer" className="btn-secondary btn-sm ml-auto"><IconExternal size={13} />Open the source</a>
        </div>
      ) : (
      <div className="overflow-hidden rounded-xl border border-line bg-ink-900">
        {p.mediaUrl && !mediaFailed ? (
          <video
            key={reloads}
            ref={videoRef}
            src={sourceFor(p.mediaUrl, reloads)}
            controls
            preload="metadata"
            onError={mediaError}
            onLoadedMetadata={(e) => {
              const was = resume.current;
              resume.current = null;
              if (!was) return;
              if (was.time > 0) e.currentTarget.currentTime = was.time;
              if (was.playing) void e.currentTarget.play().catch(() => {});
            }}
            className="aspect-video w-full bg-black"
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime;
              const i = timed ? activeCueIndex(cues, t) : null;
              if (i !== active) setActive(i);
            }}
          />
        ) : p.embedUrl ? (
          <iframe
            src={p.embedUrl}
            title={p.title}
            className="aspect-video w-full border-0 bg-black"
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : (
          <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 bg-ink-900 px-6 text-center">
            <span className="text-[13px] font-medium text-white/90">{p.isJoinLink ? 'This is a join link, not a recording' : `${p.providerLabel} cannot be played inside Cadence`}</span>
            {p.providerNote ? <span className="max-w-md text-[12.5px] leading-relaxed text-white/60">{p.providerNote}</span> : null}
            <a href={p.sourceUrl} target="_blank" rel="noreferrer" className="btn-primary btn-sm">
              <IconExternal size={14} /> Open in {p.providerLabel}
            </a>
          </div>
        )}
      </div>
      )}
      {p.embedUrl ? (
        <div className="flex items-center justify-between gap-3 px-1">
          <span className="text-[12px] text-ink-500">{p.providerLabel}</span>
          <a href={p.sourceUrl} target="_blank" rel="noreferrer" className="btn-secondary btn-sm" title={p.providerNote ?? undefined}><IconExternal size={13} /> Open in {p.providerLabel}</a>
        </div>
      ) : null}

      <div className="surface overflow-hidden">
        <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left">
          <span className="text-[13px] font-medium text-ink-900">
            Transcript
            {cues.length ? <span className="ml-2 font-normal text-ink-600"><span className="font-medium text-ink-900">{cues.length}</span> segments{format ? ` · ${format.toUpperCase()}` : ''}</span> : null}
          </span>
          <span className="flex items-center gap-3 text-[12px] text-ink-500">{canSeek && cues.length ? <span role="button" tabIndex={0} aria-pressed={follow} onClick={(e) => { e.stopPropagation(); setFollow((v) => !v); }} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setFollow((v) => !v); } }} className={clsx('text-[12px] font-medium underline-offset-2 hover:underline', follow ? 'text-ink-900' : 'text-ink-500')}>{follow ? 'Following playback' : 'Follow playback'}</span> : null}{open ? 'Hide' : 'Show'}</span>
        </button>

        {open ? (
          cues.length === 0 ? (
            <p className="border-t border-line px-4 py-6 text-center text-[13px] text-ink-400">No transcript yet</p>
          ) : (
            <div className="border-t border-line">
              <div className="relative border-b border-line px-3 py-2">
                <IconSearch size={14} className="pointer-events-none absolute left-6 top-1/2 -translate-y-1/2 text-ink-400" />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the transcript" aria-label="Search the transcript" className="!pl-8 !py-1.5 !text-[12.5px]" />
              </div>
              <ol ref={listRef} className="max-h-[420px] divide-y divide-line overflow-y-auto scroll-thin">
                {filtered.map(({ c, cueIndex }, i) => {
                  const isActive = active !== null && cueIndex === active;
                  return (
                    <li key={`${c.start}-${i}`} data-cue={cueIndex} className={clsx('flex gap-3 px-4 py-2.5 text-[13px]', isActive && 'bg-brand-50/70')}>
                      {c.end !== null || c.start > 0 ? (
                        canSeek ? (
                          <button type="button" onClick={() => seek(c.start)} className="shrink-0 font-mono text-[11.5px] text-brand-700 hover:underline" title="Jump to this moment">
                            {formatCueTime(c.start)}
                          </button>
                        ) : (
                          <span className="shrink-0 font-mono text-[11.5px] text-ink-500">{formatCueTime(c.start)}</span>
                        )
                      ) : null}
                      <span className="min-w-0">
                        {c.speaker ? <span className="mr-1.5 font-medium text-ink-900">{c.speaker}:</span> : null}
                        <span className="text-ink-700">{c.text}</span>
                      </span>
                    </li>
                  );
                })}
                {filtered.length === 0 ? <li className="px-4 py-6 text-center text-[13px] text-ink-400">Nothing matches “{q}”.</li> : null}
              </ol>
              {!timed ? (
                <p className="border-t border-line px-4 py-2 text-[11.5px] text-ink-600">This transcript has no times, so it cannot follow the recording. One fetched from Teams, or pasted from the meeting's .vtt file, does.</p>
              ) : !canSeek ? (
                <p className="border-t border-line px-4 py-2 text-[11.5px] text-ink-600">Timestamps are for reference. Seeking needs a recording that plays here.</p>
              ) : null}
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}
