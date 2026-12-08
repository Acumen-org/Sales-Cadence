'use client';

import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { Modal } from '@/components/modal';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Notice } from '@/components/ui';
import { CadenceLoader } from '@/components/cadence-loader';
import { checkImportRowAction, confirmContactImportAction, contactImportAction, discardContactImportAction, importOwnerChoicesAction } from '@/lib/actions/contact-import';
import { firmKey, splitCounts, splitOwners } from '@/lib/contact-import/split';
import { IMPORT_MAX_BYTES, makesContact, mayEdit, mayInclude, verdictWords, type ImportResult, type ImportRow, type ImportView, type OwnerChoices, type OwnerMethod, type OwnerPlan } from '@/lib/contact-import/types';
import { COLD_OUTREACH_BASE } from '@/lib/cold-outreach-paths';

/**
 * Import contacts with Cadence AI (owner, 8 Dec 2026): one window, four steps, and nothing reaches Cold
 * outreach until the last. 1 File: a spreadsheet, PDF, Word file, picture, or pasted text, read by the
 * model. 2 People: everyone read, with Cadence's verdict on each, to correct, tick and untick; at most
 * 500 at once. 3 Owners: the importer, or FOs of a pod shared out by a rule; the window cannot go on
 * without owners. 4 Confirm: what will happen, then Add. The window cannot be clicked or escaped away;
 * the only way out before the end is Discard, which adds nothing.
 */

type Stage = 'file' | 'reading' | 'people' | 'owners' | 'confirm' | 'adding' | 'done';
const STEPS: { stage: Stage[]; label: string }[] = [
  { stage: ['file', 'reading'], label: 'File' },
  { stage: ['people'], label: 'People' },
  { stage: ['owners'], label: 'Owners' },
  { stage: ['confirm', 'adding', 'done'], label: 'Confirm' },
];
const PAGE = 100;
const ACCEPT = '.csv,.tsv,.txt,.xlsx,.xlsm,.pdf,.docx,.json,.vcf,.html,.htm,.eml,.rtf,.md,.png,.jpg,.jpeg,.webp,.gif,text/csv,text/plain,application/pdf,image/*';
const EDITABLE: { key: keyof ImportRow; label: string }[] = [
  { key: 'firstName', label: 'First name' }, { key: 'lastName', label: 'Last name' }, { key: 'jobTitle', label: 'Job title' }, { key: 'companyName', label: 'Firm' },
  { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' }, { key: 'linkedinUrl', label: 'LinkedIn' }, { key: 'city', label: 'City' }, { key: 'state', label: 'State' },
];

export function ImportContactsButton({ available, cap, campaign, className = 'btn-secondary btn-sm' }: {
  /** A model is connected (Settings > Cadence AI). Without one the window says so and nothing more. */
  available: boolean;
  /** How many one import adds, at most (Settings > Cold outreach). */
  cap: number;
  /** From a cold campaign: its pod, and what to do with the contacts added. */
  campaign?: { podId: string; onAdded: (result: ImportResult) => void };
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={className} onClick={() => setOpen(true)}>Import a file</button>
    {open ? <ImportWindow available={available} cap={cap} campaign={campaign} onClose={() => setOpen(false)} /> : null}
  </>;
}

function ImportWindow({ available, cap, campaign, onClose }: { available: boolean; cap: number; campaign?: { podId: string; onAdded: (result: ImportResult) => void }; onClose: () => void }) {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>('file');
  const [id, setId] = useState<string | null>(null);
  const [view, setView] = useState<ImportView | null>(null);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [pending, start] = useTransition();
  const [choices, setChoices] = useState<OwnerChoices | null>(null);
  const [plan, setPlan] = useState<PlanState>({ mode: 'me', podId: campaign?.podId ?? '', foIds: [], method: 'even', numbers: {}, keepFirms: true });
  const [result, setResult] = useState<ImportResult | null>(null);
  const forCampaign = Boolean(campaign);
  // The studio hands a new object each render; the latest is used once the contacts are in.
  const campaignRef = useRef(campaign);
  campaignRef.current = campaign;

  // While the model reads: ask every 1.5 s how it is going.
  useEffect(() => {
    if (stage !== 'reading' || !id) return;
    let live = true;
    const tick = async () => {
      const v = await contactImportAction(id).catch(() => null);
      if (!live) return;
      if (!v) { setError('The import is no longer here. Try again.'); setStage('file'); return; }
      setView(v);
      if (v.status === 'READY') { setRows(v.rows); setStage('people'); return; }
      if (v.status === 'FAILED') { setError(v.error ?? 'Cadence AI could not read this file.'); setStage('file'); setId(null); return; }
      timer = setTimeout(tick, 1500);
    };
    let timer = setTimeout(tick, 800);
    return () => { live = false; clearTimeout(timer); };
  }, [stage, id]);

  // While the contacts are added after Confirm: the same, until they are in, or it says why not.
  useEffect(() => {
    if (stage !== 'adding' || !id) return;
    let live = true;
    const tick = async () => {
      const v = await contactImportAction(id).catch(() => null);
      if (!live) return;
      if (v) setView(v);
      if (v?.status === 'APPLIED' && v.result) { setResult(v.result); setStage('done'); campaignRef.current?.onAdded(v.result); router.refresh(); return; }
      if (v?.status === 'READY') { setError(v.error ?? 'Cadence could not finish adding these contacts. Check Cold outreach, then confirm again.'); setStage('confirm'); router.refresh(); return; }
      timer = setTimeout(tick, 1500);
    };
    let timer = setTimeout(tick, 600);
    return () => { live = false; clearTimeout(timer); };
  }, [stage, id, router]);

  const ticked = rows.filter((r) => r.include);
  const newOnes = ticked.filter((r) => makesContact(r.verdict));
  const joining = ticked.filter((r) => r.verdict.kind === 'in_cold');

  const loadChoices = () => start(async () => {
    if (!id) return;
    const c = await importOwnerChoicesAction(id);
    if ('error' in c) { setError(c.error); return; }
    setChoices(c);
    const firstPod = c.fixedPodId ?? c.pods[0]?.id ?? '';
    setPlan((p) => ({ ...p, mode: c.meRefusal ? 'share' : p.mode, podId: p.podId && c.pods.some((x) => x.id === p.podId) ? p.podId : firstPod }));
    setStage('owners');
  });

  const confirm = () => start(async () => {
    if (!id) return;
    setError(null);
    const r = await confirmContactImportAction(id, { rows: rows.map((x) => ({ key: x.key, include: x.include, ...Object.fromEntries(EDITABLE.map((f) => [f.key, x[f.key]])) })), plan: planOf(plan) }).catch(() => ({ ok: false as const, error: 'The confirm did not reach Cadence. Check your connection and try again.' }));
    if (!r.ok) { setError(r.error); return; }
    setView((v) => (v ? { ...v, progress: { step: 'Adding', done: 0, total: ticked.length } } : v));
    setStage('adding');
  });

  const close = () => {
    if (stage === 'adding') return; // the contacts are going in: the window stays until they are
    if (stage === 'done' || (!id && stage === 'file') || !available) { onClose(); return; }
    setLeaving(true);
  };
  const discard = () => start(async () => { if (id) await discardContactImportAction(id).catch(() => null); setLeaving(false); onClose(); });

  return <Modal label="Import contacts" onClose={close} closeOnBackdrop={false} className="import-window">
    <div className="flex max-h-[calc(100dvh-6vh-26px)] flex-col">
      <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-ink-900">Import contacts{forCampaign ? ' into this campaign' : ''}</h2>
          <p className="text-[12.5px] text-ink-600">Cadence AI reads the file. Nothing is added until you confirm.</p>
        </div>
        <ol className="flex items-center gap-3 text-[13px]" aria-label="Steps">
          {STEPS.map((s, i) => { const here = s.stage.includes(stage); const done = STEPS.findIndex((x) => x.stage.includes(stage)) > i; return <li key={s.label} aria-current={here ? 'step' : undefined} className={clsx(here ? 'font-semibold text-ink-900' : done ? 'text-ink-700' : 'text-ink-400')}>{i + 1} {s.label}</li>; })}
        </ol>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {!available ? <Notice tone="warn">Cadence AI is not connected to a model yet, so files cannot be read. An admin connects one in Settings &gt; Cadence AI. Meanwhile, add people with Add contact.</Notice>
          : stage === 'file' ? <FileStep cap={cap} error={error} busy={pending} onSent={(newId) => { setError(null); setId(newId); setView(null); setStage('reading'); }} campaignPodId={campaign?.podId ?? null} setError={setError} />
          : stage === 'reading' ? <Reading view={view} />
          : stage === 'people' ? <PeopleStep cap={cap} importId={id!} view={view} rows={rows} setRows={setRows} forCampaign={forCampaign} />
          : stage === 'owners' && choices ? <OwnersStep choices={choices} plan={plan} setPlan={setPlan} rows={newOnes} />
          : stage === 'confirm' ? <ConfirmStep rows={rows} newOnes={newOnes} joining={joining} plan={plan} choices={choices} forCampaign={forCampaign} />
          : stage === 'adding' ? <Adding view={view} />
          : stage === 'done' && result ? <DoneStep result={result} forCampaign={forCampaign} />
          : null}
        {error && stage !== 'file' ? <p role="alert" className="mt-3 text-[13px] text-red-700">{error}</p> : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3">
        <span>{stage !== 'done' && stage !== 'adding' && id && available ? <button type="button" className="btn-ghost btn-sm" disabled={pending} onClick={() => setLeaving(true)}>Discard import</button> : null}</span>
        <span className="flex flex-wrap items-center gap-2">
          {!available ? <button type="button" className="btn-secondary" onClick={onClose}>Close</button> : null}
          {available && stage === 'file' && !id ? <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button> : null}
          {stage === 'people' ? <PeopleNext cap={cap} ticked={ticked.length} newOnes={newOnes.length} busy={pending} onNext={() => { setError(null); if (newOnes.length) loadChoices(); else setStage('confirm'); }} /> : null}
          {stage === 'owners' ? <>
            <button type="button" className="btn-secondary" onClick={() => setStage('people')}>Back</button>
            <OwnersNext plan={plan} choices={choices} count={newOnes.length} onNext={() => { setError(null); setStage('confirm'); }} />
          </> : null}
          {stage === 'confirm' ? <>
            <button type="button" className="btn-secondary" disabled={pending} onClick={() => setStage(newOnes.length ? 'owners' : 'people')}>Back</button>
            <button type="button" className="btn-primary" disabled={pending} onClick={confirm}>{pending ? 'Adding' : addLabel(newOnes.length, joining.length, forCampaign)}</button>
          </> : null}
          {stage === 'done' ? <>
            {!forCampaign ? <Link href={COLD_OUTREACH_BASE} className="btn-secondary" onClick={onClose}>Open Cold outreach</Link> : null}
            <button type="button" className="btn-primary" onClick={onClose}>Close</button>
          </> : null}
        </span>
      </div>
    </div>
    {leaving ? <ConfirmDialog title="Discard this import?" effects={['Nothing has been added to Cold outreach.', 'What Cadence AI read from the file is thrown away.']} confirmLabel="Discard" cancelLabel="Keep going" pending={pending} onCancel={() => setLeaving(false)} onConfirm={discard} /> : null}
  </Modal>;
}

const addLabel = (n: number, joining: number, forCampaign: boolean) => forCampaign
  ? `Add ${n + joining} to the campaign`
  : `Add ${n} contact${n === 1 ? '' : 's'}`;

type PlanState = { mode: 'me' | 'share'; podId: string; foIds: string[]; method: OwnerMethod; numbers: Record<string, number>; keepFirms: boolean };
const planOf = (p: PlanState): OwnerPlan => (p.mode === 'me' ? { mode: 'me', podId: p.podId } : { mode: 'share', podId: p.podId, foIds: p.foIds, method: p.method, numbers: p.method === 'numbers' ? p.numbers : undefined, keepFirms: p.keepFirms });

// ---------------------------------------------------------------------------
// 1 File
// ---------------------------------------------------------------------------

function FileStep({ cap, error, busy, onSent, campaignPodId, setError }: { cap: number; error: string | null; busy: boolean; onSent: (id: string) => void; campaignPodId: string | null; setError: (e: string | null) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pick = (f: File | null) => { setError(null); if (f && f.size > IMPORT_MAX_BYTES) { setError(`That file is ${(f.size / 1024 / 1024).toFixed(1)} MB. Files up to ${IMPORT_MAX_BYTES / 1024 / 1024} MB can be imported.`); return; } setFile(f); if (f) setText(''); };
  const send = async () => {
    setSending(true); setError(null);
    const fd = new FormData();
    if (file) fd.set('file', file); else fd.set('text', text);
    if (campaignPodId) fd.set('campaignPodId', campaignPodId);
    try {
      const res = await fetch('/api/cold-outreach/import', { method: 'POST', body: fd });
      const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!res.ok || !body.id) { setError(body.error ?? 'The file could not be sent. Try again.'); return; }
      onSent(body.id);
    } catch { setError('The file could not be sent. Check your connection and try again.'); } finally { setSending(false); }
  };
  return <div className="space-y-4">
    <div
      className={clsx('flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed px-6 py-10 text-center', over ? 'border-ink-900' : 'border-line')}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files?.[0] ?? null); }}
    >
      <p className="text-[14px] font-semibold text-ink-900">{file ? file.name : 'Drop a file here'}</p>
      <p className="text-[12.5px] text-ink-600">{file ? `${(file.size / 1024).toFixed(0)} KB` : 'A spreadsheet (CSV, Excel), a PDF, a Word file, a web page or email, or a photo or screenshot of a list or business card. Any layout.'}</p>
      <input ref={input} type="file" accept={ACCEPT} className="sr-only" aria-label="Choose a file" onChange={(e) => pick(e.target.files?.[0] ?? null)} />
      <button type="button" className="btn-secondary btn-sm" onClick={() => input.current?.click()}>{file ? 'Choose another file' : 'Choose a file'}</button>
    </div>
    <label className="block text-xs text-ink-500">Or paste the text: a list, email signatures, notes
      <textarea rows={5} value={text} disabled={Boolean(file)} onChange={(e) => { setText(e.target.value); setError(null); }} placeholder={'Jane Doe, Managing Partner, Rivera Wealth Partners, jane@rivera-wealth.com, (312) 555-0100'} className="mt-1 w-full" />
    </label>
    {error ? <Notice tone="error"><span role="alert">{error}</span></Notice> : null}
    <div className="flex justify-end"><button type="button" className="btn-primary" disabled={busy || sending || (!file && !text.trim())} onClick={() => { void send(); }}>{sending ? 'Sending' : 'Read with Cadence AI'}</button></div>
    <p className="text-[12px] text-ink-500">At most {cap} people are added at once. Cadence checks every person against Cold outreach, the CRM and the suppression list before anything is added.</p>
  </div>;
}

/**
 * While Cadence AI works (owner, 8 Dec 2026: "show the cadence logo with text that Cadence AI is reading it"):
 * Cadence's own mark, drawing itself, with what is happening and how far it has got.
 */
function AiAtWork({ title, detail, done, total }: { title: string; detail: string; done: number | null; total: number | null }) {
  return <div className="flex flex-col items-center gap-3 py-6 text-center" role="status" aria-live="polite">
    <CadenceLoader label={null} className="!min-h-0" />
    <p className="text-[15px] font-semibold text-ink-900">{title}</p>
    <p className="max-w-md text-[12.5px] text-ink-600">{detail}</p>
    {done !== null && total && total > 1 ? <>
      <div className="h-1.5 w-64 overflow-hidden rounded-full bg-line"><div className="h-full bg-ink-900 transition-all" style={{ width: `${Math.round((Math.min(done, total) / total) * 100)}%` }} /></div>
      <p className="text-[12px] tabular-nums text-ink-600">{Math.min(done, total)} of {total}</p>
    </> : null}
  </div>;
}

function Reading({ view }: { view: ImportView | null }) {
  const p = view?.progress;
  const step = p?.step && p.step !== 'Waiting to be read' ? p.step : null;
  return <AiAtWork
    title={`Cadence AI is reading ${view?.fileName ?? 'your file'}`}
    detail={`${step ? `${step}. ` : ''}A long file can take a few minutes. Keep this window open; nothing is added until you confirm.`}
    done={p && p.total > 1 ? p.done : null}
    total={p?.total ?? null}
  />;
}

function Adding({ view }: { view: ImportView | null }) {
  const p = view?.progress;
  const checking = p?.step === 'Checking each person again';
  return <AiAtWork
    title={checking ? 'Cadence is checking each person once more' : 'Cadence is adding the contacts'}
    detail="Keep this window open; a few hundred contacts take a minute or two."
    done={p ? p.done : null}
    total={p?.total ?? null}
  />;
}
// ---------------------------------------------------------------------------
// 2 People
// ---------------------------------------------------------------------------

function PeopleStep({ cap, importId, view, rows, setRows, forCampaign }: { cap: number; importId: string; view: ImportView | null; rows: ImportRow[]; setRows: (fn: (rows: ImportRow[]) => ImportRow[]) => void; forCampaign: boolean }) {
  const [show, setShow] = useState<'all' | 'ticked' | 'out'>('all');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<string | null>(null);
  const counts = useMemo(() => {
    const by = (k: string) => rows.filter((r) => r.verdict.kind === k).length;
    const refusedBy = (why: string) => rows.filter((r) => r.verdict.kind === 'refused' && r.verdict.why === why).length;
    return { all: rows.length, ticked: rows.filter((r) => r.include).length, new: by('new'), here: by('in_cold'), maybe: by('maybe_same'), crm: refusedBy('crm'), dnc: refusedBy('dnc'), other: refusedBy('ours') + refusedBy('blocked'), invalid: by('invalid'), repeat: by('repeat') };
  }, [rows]);
  const shown = rows.filter((r) => show === 'all' || (show === 'ticked' ? r.include : !r.include));
  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  const slice = shown.slice((page - 1) * PAGE, page * PAGE);
  const setInclude = (key: string, on: boolean) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, include: on } : r)));
  const tickable = (r: ImportRow) => mayInclude(r.verdict, forCampaign);
  const over = counts.ticked - cap;

  if (!rows.length) return <div className="space-y-3">{(view?.notes ?? []).map((n) => <Notice key={n}>{n}</Notice>)}<Notice tone="warn">Cadence AI found nobody to add in {view?.fileName ?? 'this file'}. Try another file, or paste the text.</Notice></div>;

  return <div className="space-y-3">
    <p className="text-[13px] text-ink-700">
      Read <span className="font-semibold text-ink-900">{counts.all}</span> {counts.all === 1 ? 'person' : 'people'} from {view?.fileName ?? 'the file'}: <span className="font-semibold text-ink-900">{counts.new}</span> new
      {counts.here ? <> · {counts.here} already in Cold outreach{forCampaign ? ' (they join the campaign as they are)' : ''}</> : null}
      {counts.maybe ? <> · {counts.maybe} with the same name at the firm</> : null}
      {counts.crm ? <> · <span className="font-semibold text-ink-900">{counts.crm}</span> in the CRM</> : null}
      {counts.dnc ? <> · <span className="font-semibold text-red-700">{counts.dnc}</span> Do not contact</> : null}
      {counts.other ? <> · {counts.other} ours or blocked</> : null}
      {counts.invalid ? <> · {counts.invalid} need a name</> : null}
      {counts.repeat ? <> · {counts.repeat} repeated</> : null}
    </p>
    {(view?.notes ?? []).map((n) => <p key={n} className="text-[12.5px] text-ink-600">{n}</p>)}
    {over > 0 ? <Notice tone="warn"><div className="flex flex-wrap items-center justify-between gap-2"><span>At most {cap} people are added at once, and {counts.ticked} are ticked. Untick {over}, or split the file.</span><button type="button" className="btn-secondary btn-sm" onClick={() => { let n = 0; setRows((rs) => rs.map((r) => (r.include ? (++n <= cap ? r : { ...r, include: false }) : r))); }}>Keep the first {cap}</button></div></Notice> : null}
    <div className="flex flex-wrap items-center gap-3 text-[13px]">
      {(['all', 'ticked', 'out'] as const).map((k) => <button key={k} type="button" aria-pressed={show === k} className={clsx(show === k ? 'font-semibold text-ink-900 underline underline-offset-4' : 'text-ink-600 hover:text-ink-900')} onClick={() => { setShow(k); setPage(1); }}>{k === 'all' ? `All ${counts.all}` : k === 'ticked' ? `Ticked ${counts.ticked}` : `Left out ${counts.all - counts.ticked}`}</button>)}
    </div>
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="table table-tight w-full">
        <thead><tr><th className="w-8"><span className="sr-only">Add</span></th><th>Name</th><th>Title and firm</th><th>Email</th><th>Phone</th><th>Cadence says</th><th className="w-16"><span className="sr-only">Edit</span></th></tr></thead>
        <tbody>{slice.map((r) => editing === r.key
          ? <EditRow key={r.key} importId={importId} row={r} onDone={(next) => { if (next) setRows((rs) => rs.map((x) => (x.key === r.key ? { ...next, include: mayInclude(next.verdict, forCampaign) && (x.include || next.verdict.kind === 'new') } : x))); setEditing(null); }} />
          : <tr key={r.key} className={clsx(!r.include && 'text-ink-500')}>
            <td>{r.verdict.kind === 'refused' ? <span className="text-[12px] font-semibold text-ink-500" title={verdictWords(r.verdict, rows)}>No</span> : <input type="checkbox" aria-label={`Add ${r.firstName} ${r.lastName}`.trim()} checked={r.include} disabled={!tickable(r)} title={tickable(r) ? undefined : verdictWords(r.verdict, rows)} onChange={(e) => setInclude(r.key, e.target.checked)} />}</td>
            <td className="text-[13px]"><span className={clsx('font-medium', r.include ? 'text-ink-900' : 'text-ink-600')}>{`${r.firstName} ${r.lastName}`.trim() || 'No name'}</span><span className="block text-[11.5px] text-ink-500">{r.from}</span></td>
            <td className="text-[13px]">{[r.jobTitle, r.companyName].filter(Boolean).join(' · ') || <span className="text-ink-400">None</span>}</td>
            <td className="max-w-[220px] truncate text-[13px]" title={r.email}>{r.email || <span className="text-ink-400">None</span>}</td>
            <td className="whitespace-nowrap text-[13px]">{r.phone || (r.companyPhone ? <span title="The firm's main line">{r.companyPhone} (firm)</span> : <span className="text-ink-400">None</span>)}</td>
            <td className="text-[13px]"><span className={clsx('font-semibold', r.verdict.kind === 'refused' && r.verdict.why === 'dnc' ? 'text-red-700' : 'text-ink-900')}>{verdictWords(r.verdict, rows)}</span>{r.warnings.map((w) => <span key={w} className="block text-[11.5px] font-normal text-ink-600">{w}</span>)}</td>
            <td>{mayEdit(r.verdict) ? <button type="button" className="btn-ghost btn-sm" onClick={() => setEditing(r.key)}>Edit</button> : null}</td>
          </tr>)}</tbody>
      </table>
    </div>
    {pages > 1 ? <div className="flex items-center justify-between text-[13px] text-ink-600"><span>Page {page} of {pages}</span><span className="flex gap-2"><button type="button" className="btn-secondary btn-sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button><button type="button" className="btn-secondary btn-sm" disabled={page === pages} onClick={() => setPage(page + 1)}>Next</button></span></div> : null}
  </div>;
}

function EditRow({ importId, row, onDone }: { importId: string; row: ImportRow; onDone: (row: ImportRow | null) => void }) {
  const [draft, setDraft] = useState(row);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return <tr><td colSpan={7} className="bg-canvas">
    <div className="grid grid-cols-2 gap-2 p-2 sm:grid-cols-3 lg:grid-cols-5">
      {EDITABLE.map((f) => <label key={f.key} className="block text-[11.5px] text-ink-500">{f.label}<input value={String(draft[f.key] ?? '')} onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })} className="mt-0.5 w-full !py-1 text-[13px]" /></label>)}
    </div>
    {error ? <p role="alert" className="px-2 text-[12.5px] text-red-700">{error}</p> : null}
    <div className="flex justify-end gap-2 p-2">
      <button type="button" className="btn-ghost btn-sm" onClick={() => onDone(null)}>Cancel</button>
      <button type="button" className="btn-secondary btn-sm" disabled={pending} onClick={() => start(async () => {
        const r = await checkImportRowAction(importId, { key: row.key, ...Object.fromEntries(EDITABLE.map((f) => [f.key, draft[f.key]])) });
        if ('error' in r) { setError(r.error); return; }
        onDone(r);
      })}>{pending ? 'Checking' : 'Save and check'}</button>
    </div>
  </td></tr>;
}

function PeopleNext({ cap, ticked, newOnes, busy, onNext }: { cap: number; ticked: number; newOnes: number; busy: boolean; onNext: () => void }) {
  const why = !ticked ? 'Tick at least one person.' : ticked > cap ? `At most ${cap} at once.` : null;
  return <>
    {why ? <span className="text-[12px] text-ink-500">{why}</span> : null}
    <button type="button" className="btn-primary" disabled={busy || Boolean(why)} onClick={onNext}>{newOnes ? 'Next: owners' : 'Next: confirm'}</button>
  </>;
}

// ---------------------------------------------------------------------------
// 3 Owners
// ---------------------------------------------------------------------------

function OwnersStep({ choices, plan, setPlan, rows }: { choices: OwnerChoices; plan: PlanState; setPlan: (fn: (p: PlanState) => PlanState) => void; rows: ImportRow[] }) {
  const pod = choices.pods.find((p) => p.id === plan.podId) ?? null;
  const fos = pod?.fos ?? [];
  const chosen = fos.filter((f) => plan.foIds.includes(f.id));
  const preview = plan.mode === 'share' && chosen.length ? splitCounts(splitOwners(rows.map((r) => ({ key: r.key, firm: firmKey(r) })), chosen, plan.method, { numbers: plan.numbers, keepFirms: plan.keepFirms }), chosen) : [];
  const numbersTotal = chosen.reduce((n, f) => n + (plan.numbers[f.id] ?? 0), 0);
  const set = (part: Partial<PlanState>) => setPlan((p) => ({ ...p, ...part }));
  const spreadRest = () => { const base = Math.floor(rows.length / Math.max(1, chosen.length)); let extra = rows.length - base * chosen.length; set({ numbers: Object.fromEntries(chosen.map((f) => [f.id, base + (extra-- > 0 ? 1 : 0)])) }); };

  return <div className="space-y-4">
    <p className="text-[13px] text-ink-700">Who owns the <span className="font-semibold text-ink-900">{rows.length}</span> new contact{rows.length === 1 ? '' : 's'}? Every new contact needs an owner before the import can be added.</p>
    {choices.pods.length > 1 && !choices.fixedPodId ? <label className="block text-xs text-ink-500">Pod<select value={plan.podId} onChange={(e) => set({ podId: e.target.value, foIds: [], numbers: {} })} className="mt-1 !w-auto">{choices.pods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label> : pod ? <p className="text-[13px] text-ink-700">Pod: <span className="font-semibold text-ink-900">{pod.name}</span>{choices.fixedPodId ? ' (the campaign\'s)' : ''}</p> : <Notice tone="warn">There is no pod you can add contacts to.</Notice>}
    <fieldset className="space-y-2">
      <legend className="sr-only">Owner</legend>
      <label className={clsx('flex items-start gap-2 text-[13px]', choices.meRefusal ? 'text-ink-500' : 'text-ink-800')}><input type="radio" name="ownerMode" className="mt-0.5" checked={plan.mode === 'me'} disabled={Boolean(choices.meRefusal)} onChange={() => set({ mode: 'me' })} /><span><span className="font-semibold">Me</span>: I own them all.{choices.meRefusal ? <span className="block text-[12px]">{choices.meRefusal}</span> : null}</span></label>
      <label className="flex items-start gap-2 text-[13px] text-ink-800"><input type="radio" name="ownerMode" className="mt-0.5" checked={plan.mode === 'share'} onChange={() => set({ mode: 'share' })} /><span><span className="font-semibold">Share them</span> with FOs of {pod?.name ?? 'the pod'}, by a rule.</span></label>
    </fieldset>
    {plan.mode === 'share' && pod ? <div className="space-y-3 rounded-xl border border-line p-3">
      <fieldset>
        <legend className="mb-1 text-xs text-ink-500">FOs</legend>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          {fos.length ? fos.map((f) => <label key={f.id} className="flex items-center gap-1.5 text-[13px] text-ink-800"><input type="checkbox" checked={plan.foIds.includes(f.id)} onChange={(e) => set({ foIds: e.target.checked ? [...plan.foIds, f.id] : plan.foIds.filter((x) => x !== f.id) })} />{f.name}<span className="text-[12px] text-ink-500">owns {f.load}</span></label>) : <span className="text-[13px] text-ink-500">No FOs work in {pod.name}.</span>}
          {fos.length > 1 ? <button type="button" className="btn-ghost btn-sm" onClick={() => set({ foIds: plan.foIds.length === fos.length ? [] : fos.map((f) => f.id) })}>{plan.foIds.length === fos.length ? 'Clear' : 'All of them'}</button> : null}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-1 text-xs text-ink-500">How to share them</legend>
        <div className="space-y-1">
          {([['even', 'Evenly', 'The same number each, give or take one.'], ['lightest', 'Fewest contacts first', 'Whoever owns fewest now gets more, so everyone ends up close.'], ['numbers', 'Numbers I set', 'Type how many each FO gets.']] as const).map(([k, label, hint]) => <label key={k} className="flex items-start gap-2 text-[13px] text-ink-800"><input type="radio" name="method" className="mt-0.5" checked={plan.method === k} onChange={() => set({ method: k })} /><span><span className="font-semibold">{label}</span>: {hint}</span></label>)}
        </div>
      </fieldset>
      {plan.method === 'numbers' && chosen.length ? <div className="space-y-1.5">
        {chosen.map((f) => <label key={f.id} className="flex items-center justify-between gap-3 text-[13px] text-ink-800 sm:w-80">{f.name}<input type="number" min={0} max={rows.length} value={plan.numbers[f.id] ?? ''} onChange={(e) => set({ numbers: { ...plan.numbers, [f.id]: Math.max(0, Math.floor(Number(e.target.value) || 0)) } })} className="!w-24" /></label>)}
        <p className={clsx('text-[12.5px]', numbersTotal === rows.length ? 'text-ink-600' : 'font-semibold text-ink-900')}>{numbersTotal} of {rows.length}{numbersTotal !== rows.length ? ` · ${numbersTotal < rows.length ? `${rows.length - numbersTotal} left` : `${numbersTotal - rows.length} too many`}` : ''} <button type="button" className="ml-2 text-brand-700 hover:underline" onClick={spreadRest}>Share evenly</button></p>
      </div> : null}
      <label className="flex items-center gap-2 text-[13px] text-ink-800"><input type="checkbox" checked={plan.keepFirms} onChange={(e) => set({ keepFirms: e.target.checked })} />Keep people from the same firm with one FO</label>
      {preview.length ? <table className="table table-tight sm:w-96"><thead><tr><th>FO</th><th className="text-right">Gets</th><th className="text-right">Then owns</th></tr></thead><tbody>{preview.map((p) => <tr key={p.id}><td className="text-[13px]">{p.name}</td><td className="text-right text-[13px] font-semibold tabular-nums">{p.count}</td><td className="text-right text-[13px] tabular-nums">{(fos.find((f) => f.id === p.id)?.load ?? 0) + p.count}</td></tr>)}</tbody></table> : null}
    </div> : null}
  </div>;
}

function ownersProblem(plan: PlanState, choices: OwnerChoices | null, count: number): string | null {
  if (!choices || !plan.podId) return 'Choose a pod.';
  if (plan.mode === 'me') return choices.meRefusal;
  if (!plan.foIds.length) return 'Choose at least one FO.';
  if (plan.method === 'numbers') { const total = plan.foIds.reduce((n, id) => n + (plan.numbers[id] ?? 0), 0); if (total !== count) return `The numbers must add up to ${count}.`; }
  return null;
}

function OwnersNext({ plan, choices, count, onNext }: { plan: PlanState; choices: OwnerChoices | null; count: number; onNext: () => void }) {
  const why = ownersProblem(plan, choices, count);
  return <>{why ? <span className="text-[12px] text-ink-500">{why}</span> : null}<button type="button" className="btn-primary" disabled={Boolean(why)} onClick={onNext}>Next: confirm</button></>;
}

// ---------------------------------------------------------------------------
// 4 Confirm
// ---------------------------------------------------------------------------

function ConfirmStep({ rows, newOnes, joining, plan, choices, forCampaign }: { rows: ImportRow[]; newOnes: ImportRow[]; joining: ImportRow[]; plan: PlanState; choices: OwnerChoices | null; forCampaign: boolean }) {
  const pod = choices?.pods.find((p) => p.id === plan.podId);
  const chosen = pod?.fos.filter((f) => plan.foIds.includes(f.id)) ?? [];
  const counts = plan.mode === 'share' && chosen.length ? splitCounts(splitOwners(newOnes.map((r) => ({ key: r.key, firm: firmKey(r) })), chosen, plan.method, { numbers: plan.numbers, keepFirms: plan.keepFirms }), chosen).filter((c) => c.count) : [];
  const left = rows.filter((r) => !r.include);
  return <div className="space-y-3 text-[13px] text-ink-800">
    <p className="text-[14px] font-semibold text-ink-900">When you add:</p>
    <ul className="list-disc space-y-1 pl-5">
      {newOnes.length ? <li><span className="font-semibold">{newOnes.length}</span> new contact{newOnes.length === 1 ? '' : 's'} go into Cold outreach{pod ? `, in ${pod.name}` : ''}, owned by {plan.mode === 'me' ? 'you' : counts.map((c) => `${c.name} (${c.count})`).join(', ')}.</li> : null}
      {forCampaign && joining.length ? <li><span className="font-semibold">{joining.length}</span> already in Cold outreach join the campaign as they are, with their owners.</li> : null}
      {forCampaign ? <li>All of them are added to this campaign&apos;s contacts, and their owners to the FOs who run it.</li> : null}
      {left.length ? <li><span className="font-semibold">{left.length}</span> {left.length === 1 ? 'person is' : 'people are'} left out, as ticked.</li> : null}
      <li>Each new contact&apos;s history says it was imported from this file, and by you.</li>
    </ul>
    <p className="text-[12.5px] text-ink-600">Cadence checks each person once more as it adds them; anyone added elsewhere meanwhile is left out and named.</p>
  </div>;
}

function DoneStep({ result, forCampaign }: { result: ImportResult; forCampaign: boolean }) {
  return <div className="space-y-3 text-[13px] text-ink-800" role="status">
    <p className="text-[14px] font-semibold text-ink-900">{result.added ? `Added ${result.added} contact${result.added === 1 ? '' : 's'}` : 'No new contacts were added'}{forCampaign && result.alreadyHere ? `, and ${result.alreadyHere} already here joined the campaign` : ''}.</p>
    {result.byOwner.length ? <p>{result.byOwner.map((o) => `${o.name} ${o.count}`).join(' · ')}</p> : null}
    {forCampaign ? <p>They are in this campaign&apos;s contacts now.</p> : null}
    {result.leftOut.length ? <div><p className="font-semibold text-ink-900">Left out ({result.leftOut.length})</p><ul className="mt-1 list-disc space-y-0.5 pl-5">{result.leftOut.slice(0, 50).map((l, i) => <li key={i}>{l.name}: {l.reason}</li>)}</ul>{result.leftOut.length > 50 ? <p className="text-ink-600">and {result.leftOut.length - 50} more</p> : null}</div> : null}
  </div>;
}
