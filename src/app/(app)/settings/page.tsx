import { Suspense } from 'react';
import { PageFrame } from '@/components/page-frame';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { formatInstant, formatLocalDate } from '@/lib/dates';
import { workspaceTimezone } from '@/lib/workspace';
import { requireUser } from '@/lib/auth/current-user';
import { isAdmin } from '@/lib/auth/rbac';
import { prisma } from '@/lib/db';
import { env } from '@/lib/env';
import { renderBellEmail } from '@/lib/bell-email/template';
import { AuditCrmButton, EmailSettingsForm, MeetingsSettingsForm, SendTestEmailButton } from '@/components/settings/meetings-email-settings';
import { lastMeetingsCrmAudit } from '@/lib/meetings/crm-audit';
import { getSettings, getTwentySchema } from '@/lib/settings';
import { getTwentyClient } from '@/lib/twenty';
import { recentEvents } from '@/lib/engine/ingest';
import { Badge, Card, KeyValue, PersonName, Surface, ViewHeader, Empty, Count } from '@/components/ui';
import { UsersPanel } from '@/components/settings/users-panel';
import { h00ksConfigured, h00ksStatus } from '@/lib/calls/h00ks';
import { leaverHasWork, leaverWork } from '@/lib/outreach/ownership';
import { BlockedAccountsPanel } from '@/components/settings/blocked-accounts-panel';
import { NonProspectRulesForm } from '@/components/settings/non-prospect-rules-form';
import { listBlockedAccounts } from '@/lib/blocked-accounts';
import { liveReadHealth } from '@/lib/twenty/live-read';
import { AdminTools } from '@/components/settings/admin-tools';
import { ReviewButton } from '@/components/settings/review-button';
import { SyncNowButton } from '@/components/settings/sync-now-button';
import type { ContinuousSyncState } from '@/lib/continuous-sync';
import { DiscardWriteButton, RetryWriteButton } from '@/components/settings/retry-write-button';
import { MatchingForm, RulesForm, SyncForm, TwentyConnectionForm } from '@/components/settings/settings-forms';
import { ASSISTANT_NAME, ASSISTANT_SETTINGS_TAB } from '@/lib/workspace';
import { AiTab } from '@/components/settings/ai-tab';
import { describeEventResult } from '@/lib/event-results';
import { microsoftRedirectUri, signInMethods } from '@/lib/auth/microsoft';
import { SignInForm } from '@/components/settings/sign-in-form';
import { missingMeetingTags } from '@/lib/meetings/crm';
import { meetingsNotFromCadence } from '@/lib/meetings/crm-check';
import { sharePointPlayerStatus } from '@/lib/meetings/sharepoint-player';
import { teamsTranscriptStatus } from '@/lib/meetings/teams-transcript';
import { teamsAttendanceCounts, teamsAttendanceStatus } from '@/lib/meetings/teams-attendance';
import { libraryConfig, libraryCounts } from '@/lib/meetings/library';
import { MeetingLibraryForm } from '@/components/settings/meeting-library-form';
import { graphMailState } from '@/lib/mail/graph-mail';
import { getTwilioReader, twilioStatus } from '@/lib/calls/twilio';
import { importStatus } from '@/lib/calls/import';
import { toE164 } from '@/lib/sandbox/normalize';
import { CallerNumberRow, CallingSettingsForm, ImportNowButton } from '@/components/settings/sandbox-settings';
import { ColdOutreachSettings } from '@/components/settings/cold-outreach-settings';
import { loadColdOutreachSettings } from '@/lib/sandbox/cold-settings';
import { COLD_OUTREACH_SETTINGS_TAB, settingsRoute } from '@/lib/settings-tabs';
import { ApiKeysPanel } from '@/components/settings/api-keys-panel';
import { LinkedInTab } from '@/components/settings/linkedin-tab';
import { SettingsNav } from '@/components/settings/settings-nav';
import { OnThisPage } from '@/components/settings/on-this-page';
import { SalesPortalTab } from '@/components/settings/sales-portal-tab';
import { BaserowMeetingsCard } from '@/components/settings/baserow-meetings-card';
import { DEFAULT_EXPIRY_DAYS, MAX_EXPIRY_DAYS, SCOPES } from '@/lib/public-api/keys';

/**
 * Settings pages, grouped by what an admin is looking for (owner, 2 Dec 2026). Keys stay as they were
 * (links and bookmarks hold them); the labels say what a user calls each one, and `about` is the one
 * line under the page's title.
 */
const GROUPS = [
  { label: 'Team', items: [
    { key: 'users', label: 'Team & pods', about: 'Who uses Cadence, what each person may do, and the pods they work in.' },
    { key: 'signin', label: 'Sign-in', about: 'Microsoft sign-in, and what Cadence may read in Microsoft 365.' },
  ] },
  { label: 'CRM', items: [
    { key: 'twenty', label: 'CRM', about: 'The connection to the CRM, and how current Cadence\'s copy of it is.' },
    { key: 'sync', label: 'Sync out', about: 'What Cadence writes back to the CRM.' },
    { key: 'rules', label: 'Rules and matching', about: 'Daily caps, working days, call outcomes, skip reasons, and how CRM notes are read.' },
    { key: 'blocked', label: 'Blocked accounts', about: 'Companies nobody may be enrolled from.' },
    { key: 'activity', label: 'Activity log', about: 'What has come in from the CRM, what has gone out, and what is still waiting.' },
  ] },
  { label: 'Outreach', items: [
    { key: 'calling', label: 'Calling', about: 'Twilio, each rep\'s number, and what counts as a connect.' },
    { key: 'meetings', label: 'Meetings and email', about: 'The meetings target, the recordings library, and the emails Cadence sends.' },
    { key: COLD_OUTREACH_SETTINGS_TAB, label: 'Cold outreach', about: 'Bellwether, moves to the CRM, retention and the suppression list.' },
    { key: 'linkedin', label: 'LinkedIn', about: 'The LinkedIn Console, the firm\'s accounts and their limits.' },
    { key: 'sales-portal', label: 'Sales Portal', about: 'Events and results sent to the Sales Portal.' },
  ] },
  { label: 'Integrations', items: [
    { key: 'api', label: 'API keys', about: 'Keys other systems use to read Cadence.' },
    { key: ASSISTANT_SETTINGS_TAB, label: ASSISTANT_NAME, about: 'The model that reads imported contact files, and later meetings and drafts.' },
  ] },
];
const TABS = GROUPS.flatMap((g) => g.items);

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const user = await requireUser();
  const admin = isAdmin(user);
  // B215: anyone else reads Settings > Cold outreach, told who can change it; the old `sandbox` key redirects.
  // An address with no tab opens the CRM page, as it always has.
  const route = settingsRoute((await searchParams).tab, admin, ['twenty', ...TABS.map((t) => t.key).filter((k) => k !== 'twenty')]);
  if ('redirect' in route) redirect(route.redirect);
  const { tab } = route;
  const loading = <Surface><p className="text-[13px] text-ink-500">Loading…</p></Surface>;
  if (!admin) {
    return (
      <PageFrame className="space-y-3 px-6 pb-8 pt-2">
        <Surface flush><ViewHeader title="Cold outreach settings" /></Surface>
        <Suspense fallback={loading}><ColdOutreachTab admin={false} timezone={user.timezone} /></Suspense>
      </PageFrame>
    );
  }
  const settings = await getSettings();
  const e = env();
  const reviewCount = await prisma.activityEvent.count({ where: { needsReview: true } });

  const page = TABS.find((x) => x.key === tab) ?? TABS[0];

  return (
    <PageFrame className="grid items-start gap-5 px-6 pb-8 pt-2 lg:grid-cols-[212px_minmax(0,1fr)]">
      <SettingsNav current={tab} groups={GROUPS.map((g) => ({ label: g.label, items: g.items.map((x) => ({ key: x.key, label: x.label, count: x.key === 'activity' && reviewCount ? reviewCount : undefined })) }))} />
      <div className="min-w-0 space-y-3">
      <header className="space-y-2 px-1 pb-1 pt-1">
        <h2 className="text-[20px] font-semibold tracking-[-0.02em] text-ink-900">{page.label}</h2>
        <p className="text-[13.5px] text-ink-600">{page.about}</p>
        <OnThisPage containerId="settings-sections" />
      </header>
      <div id="settings-sections" className="space-y-3">

      {/* The CRM tab asks the CRM itself how it is; the page opens first and the answer follows. */}
      {tab === 'twenty' ? <Suspense fallback={loading}><TwentyTab mode={e.TWENTY_MODE} dryRun={e.CADENCE_DRY_RUN} hasEnvKey={Boolean(e.TWENTY_API_KEY)} /></Suspense> : null}
      {tab === 'rules' ? (
        <div className="space-y-3">
          <RulesForm rules={settings.rules} />
          <MatchingForm matching={settings.matching} />
        </div>
      ) : null}
      {tab === 'sync' ? <SyncForm sync={settings.sync} /> : null}
      {tab === 'users' ? <UsersTab selfId={user.id} /> : null}
      {tab === 'signin' ? <SignInTab /> : null}
      {tab === 'calling' ? <CallingTab timezone={user.timezone} /> : null}
      {tab === 'meetings' ? <MeetingsEmailTab timezone={user.timezone} /> : null}
      {/* Cold outreach asks the CRM for its options, so it follows the page in the same way. */}
      {tab === COLD_OUTREACH_SETTINGS_TAB ? <Suspense fallback={loading}><ColdOutreachTab admin timezone={user.timezone} /></Suspense> : null}
      {tab === 'linkedin' ? <Suspense fallback={loading}><LinkedInTab timezone={user.timezone} /></Suspense> : null}
      {tab === 'sales-portal' ? <SalesPortalTab /> : null}
      {tab === 'blocked' ? <BlockedTab timezone={user.timezone} /> : null}
      {tab === ASSISTANT_SETTINGS_TAB ? <AiTab /> : null}
      {tab === 'api' ? <ApiKeysTab timezone={user.timezone} /> : null}
      {tab === 'activity' ? <ActivityTab /> : null}
      </div>
      </div>
    </PageFrame>
  );
}


/** Read API keys (Notes/public-api-2026-11-08/CONTRACT.md): each with its last 25 requests. */
async function ApiKeysTab({ timezone }: { timezone: string }) {
  const now = new Date();
  const keys = await prisma.apiKey.findMany({ orderBy: [{ revokedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }], include: { requests: { orderBy: { createdAt: 'desc' }, take: 25 } } });
  return (
    <ApiKeysPanel
      scopes={SCOPES}
      defaultDays={DEFAULT_EXPIRY_DAYS}
      maxDays={MAX_EXPIRY_DAYS}
      appUrl={env().APP_URL}
      rows={keys.map((k) => ({
        id: k.id,
        name: k.name,
        scopes: k.scopes,
        allowedIps: k.allowedIps,
        state: k.revokedAt ? 'revoked' : k.expiresAt && k.expiresAt <= now ? 'expired' : 'live',
        expires: k.revokedAt ? `Revoked ${formatInstant(k.revokedAt, timezone)}${k.revokedByName ? ` by ${k.revokedByName}` : ''}` : k.expiresAt ? formatInstant(k.expiresAt, timezone) : 'Never',
        createdBy: k.createdByName ?? '',
        created: formatInstant(k.createdAt, timezone),
        lastUsed: k.lastUsedAt ? formatInstant(k.lastUsedAt, timezone) : 'Never',
        lastUsedIp: k.lastUsedIp,
        requests: k.requests.map((r) => ({ at: formatInstant(r.createdAt, timezone), path: r.path, status: r.status, rows: r.rows, ms: r.ms })),
      }))}
    />
  );
}

async function BlockedTab({ timezone }: { timezone: string }) {
  const [rows, { rules }] = await Promise.all([listBlockedAccounts(), getSettings()]);
  const exceptions = rules.neverProspectExceptions.length ? await prisma.companyCache.findMany({ where: { id: { in: rules.neverProspectExceptions } }, select: { id: true, name: true } }) : [];
  return (
    <div className="space-y-3">
    <NonProspectRulesForm rules={rules} exceptions={exceptions} />
    <BlockedAccountsPanel
      rows={rows.map((row) => ({
        companyId: row.companyId,
        name: row.name,
        domain: row.domain,
        reason: row.reason,
        byName: row.blockedBy?.name ?? null,
        at: formatInstant(row.createdAt, timezone),
      }))}
    />
    </div>
  );
}

async function UsersTab({ selfId }: { selfId: string }) {
  const [users, pods, peopleByPod] = await Promise.all([
    prisma.user.findMany({ include: { pods: true, enrollments: { where: { status: { in: ['ACTIVE', 'PAUSED'] } }, select: { podId: true } }, _count: { select: { enrollments: { where: { status: { in: ['ACTIVE', 'PAUSED'] } } } } } }, orderBy: [{ role: 'asc' }, { name: 'asc' }] }),
    prisma.pod.findMany({ include: { _count: { select: { users: { where: { user: { active: true } } } } } }, orderBy: { name: 'asc' } }),
    prisma.personCache.groupBy({ by: ['podOwner'], where: { deletedAt: null }, _count: { _all: true } }),
  ]);
  const peopleCount = new Map(peopleByPod.map((r) => [r.podOwner, r._count._all]));
  const { microsoft } = await signInMethods();
  // N089: what each active member holds, for the Remove access dialog.
  const holds = await leaverWork(users.filter((u) => u.active).map((u) => u.id));
  // With h00ks, a leaver's number is released there, so Remove access does not ask about it.
  const h00ks = h00ksConfigured();
  const holdsOf = (id: string) => {
    const w = holds.get(id);
    const held = w && h00ks ? { ...w, callerNumber: null } : w;
    return held && leaverHasWork(held) ? held : null;
  };
  return (
    <UsersPanel
      selfId={selfId}
      passwords={!microsoft}
      users={users.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        roleAssigned: u.roleAssigned,
        active: u.active,
        openWork: u._count.enrollments,
        openPodIds: [...new Set(u.enrollments.flatMap((e) => e.podId ? [e.podId] : []))],
        podIds: u.pods.map((p) => p.podId),
        work: holdsOf(u.id),
        callerNumber: h00ks ? null : u.callerNumber,
        coldContacts: holds.get(u.id)?.contacts ?? 0,
      }))}
      pods={pods.map((p) => ({
        id: p.id,
        name: p.name,
        podOwnerValue: p.podOwnerValue,
        userCount: p._count.users,
        peopleCount: peopleCount.get(p.podOwnerValue) ?? 0,
        archived: p.archived,
      }))}
    />
  );
}

/** How the team signs in: Microsoft once an admin saves the app here (or the server sets it). */
async function SignInTab() {
  const e = env();
  const [{ signIn }, methods] = await Promise.all([getSettings(), signInMethods()]);
  const fromServer = Boolean(e.MICROSOFT_CLIENT_ID || e.MICROSOFT_TENANT_ID || e.MICROSOFT_CLIENT_SECRET);
  const passwords = !methods.password ? `Off since ${formatInstant(new Date(signIn.passwordRetiredAt!), workspaceTimezone())}` : methods.microsoft && !signIn.passwordRetiredAt ? 'On until the first Microsoft sign-in' : 'On';
  const [recordings, transcripts, attendance, attendanceCounts] = methods.microsoft ? await Promise.all([sharePointPlayerStatus(), teamsTranscriptStatus(), teamsAttendanceStatus(), teamsAttendanceCounts()]) : [null, null, null, null];
  const mail = await graphMailState();
  const tz = workspaceTimezone();
  const read = mail.mailboxes.filter((m) => m.folders.some((f) => f.state !== 'not_started')).length;
  return (
    <div className="space-y-3">
      <Card title="Microsoft sign-in">
        <div className="p-4">
          <KeyValue items={[
            { k: 'Microsoft', v: methods.microsoft ? <Badge tone="green">On</Badge> : <Badge>Off</Badge> },
            { k: 'Passwords', v: passwords },
            { k: 'Redirect URI', v: <code className="text-[12px]">{microsoftRedirectUri()}</code> },
            ...(recordings ? [{ k: 'SharePoint recordings', v: recordings.plays ? <Badge tone="green">Play in Cadence</Badge> : <span className="flex flex-wrap items-center gap-2"><Badge>Open in SharePoint</Badge><span className="text-[12.5px] text-ink-600">{recordings.why}</span></span> }] : []),
            ...(transcripts ? [{ k: 'Teams transcripts', v: transcripts.fetches ? <Badge tone="green">Fetched automatically</Badge> : <span className="flex flex-wrap items-center gap-2"><Badge>Pasted by hand</Badge><span className="text-[12.5px] text-ink-600">{transcripts.why}</span></span> }] : []),
            ...(attendance ? [{ k: 'Teams attendance', v: <span className="flex flex-wrap items-center gap-2">{attendance.fills ? <Badge tone="green">Who was there filled in automatically</Badge> : <Badge>Chosen by hand</Badge>}<span className="text-[12.5px] text-ink-600">{attendance.fills ? attendance.note : attendance.why}</span>{attendanceCounts ? <span className="text-[12.5px] text-ink-500">Last 30 days: {attendanceCounts.filled} filled from Teams · {attendanceCounts.waiting} waiting · {attendanceCounts.tickets} open {attendanceCounts.tickets === 1 ? 'ticket' : 'tickets'}</span> : null}</span> }] : []),
            // N088: why tracking is off; N015: amber when any mailbox fails, never a green "Read" over errors.
            { k: 'Sales mailboxes (Mail.Read)', v: mail.why ? <span className="flex flex-wrap items-center gap-2"><Badge>Off</Badge><span className="text-[12.5px] text-ink-600">{mail.why} Email steps close only when a rep clicks Done.</span></span>
              : mail.refusal ? <span className="flex flex-wrap items-center gap-2"><Badge tone="amber">Refused</Badge><span className="text-[12.5px] text-ink-600">{mail.refusal}</span></span>
              : mail.failing ? <span className="flex flex-wrap items-center gap-2"><Badge tone="amber">{`${mail.failing} failing`}</Badge><span className="text-[12.5px] text-ink-600">{read} of {mail.mailboxes.length} mailboxes read{mail.lastRunAt ? ` · last run ${formatInstant(mail.lastRunAt, tz)}` : ''}. See Mail tracking below.</span></span>
              : mail.lastRunAt ? <span className="flex flex-wrap items-center gap-2"><Badge tone="green">Read</Badge><span className="text-[12.5px] text-ink-600">{read} of {mail.mailboxes.length} mailboxes · {formatInstant(mail.lastRunAt, tz)}</span></span>
              : <Badge>Waiting for the first run</Badge> },
            ...(fromServer ? [{ k: 'Set by', v: 'The server' }] : []),
          ]} />
        </div>
        {fromServer ? null : <SignInForm clientId={signIn.microsoftClientId} tenantId={signIn.microsoftTenantId} hasSecret={Boolean(signIn.microsoftClientSecret)} />}
      </Card>
      {mail.enabled ? <MailTrackingCard mail={mail} tz={tz} /> : null}
    </div>
  );
}

/**
 * The Meeting Recordings library (src/lib/meetings/library.ts): every OneDrive or SharePoint recording
 * added to Cadence is copied there, where everyone in the company can watch it and it does not expire.
 */
async function MeetingLibraryCard({ tz }: { tz: string }) {
  const [config, counts] = await Promise.all([libraryConfig(), libraryCounts()]);
  const check = config?.check;
  return (
    <Card title="Meeting Recordings library">
      <div className="space-y-3 p-4">
        <p className="text-[13px] text-ink-600">Every Teams recording added to Cadence is copied into this SharePoint library, where everyone in the company can watch it and Teams does not delete it. The pasted link stays on the meeting.</p>
        <KeyValue items={[
          { k: 'Library', v: config ? <span className="font-mono text-[12.5px]">{config.siteUrl}</span> : <Badge>Not set</Badge> },
          ...(check ? [{ k: 'Check', v: check.ok ? <span className="flex flex-wrap items-center gap-2"><Badge tone="green">Cadence can copy recordings here</Badge><span className="text-[12.5px] text-ink-500">{formatInstant(new Date(check.at), tz)}</span></span> : <span className="flex flex-wrap items-center gap-2"><Badge tone="amber">Cannot copy</Badge><span className="text-[12.5px] text-ink-600">{check.why}</span></span> }] : []),
          { k: 'Recordings', v: `${counts.done} in the library · ${counts.waiting} waiting · ${counts.failed.length}${counts.failed.length === 20 ? '+' : ''} not copied` },
          // The daily clean-up of spare copies (a recording that landed twice): when it last ran, and what it took out.
          ...(counts.spare ? [{ k: 'Duplicates', v: <span className="flex flex-wrap items-center gap-2"><span className="text-[13px] font-semibold text-ink-900">{counts.spare.removed ? `${counts.spare.removed} spare ${counts.spare.removed === 1 ? 'copy' : 'copies'} removed` : 'None found'}</span><span className="text-[12.5px] text-ink-500">{formatInstant(new Date(counts.spare.at), tz)}</span></span> }] : []),
        ]} />
        {counts.spare?.names.length ? (
          <ul className="space-y-1 text-[12.5px] text-ink-700" aria-label="Spare copies removed">
            {counts.spare.names.map((n) => <li key={n}>{n}</li>)}
          </ul>
        ) : null}
        {counts.failed.length ? (
          <ul className="space-y-1 text-[12.5px]">
            {counts.failed.map((f) => <li key={f.id}><Link href={`/meetings/${f.id}`} className="text-brand-700 hover:underline">{f.title}</Link><span className="text-ink-600">: {f.error ?? 'no reason given'}</span></li>)}
          </ul>
        ) : null}
      </div>
      <MeetingLibraryForm siteUrl={config?.siteUrl ?? ''} ready={Boolean(check?.ok)} />
    </Card>
  );
}

const FOLDER_WORDS = { sentitems: 'Sent items', inbox: 'Inbox' } as const;

/**
 * Outlook tracking, mailbox by mailbox (N015, N088): each folder's state, its last good read and
 * its last error, amber when one fails; and how many emails went to people who must not be
 * contacted (N016).
 */
function MailTrackingCard({ mail, tz }: { mail: Awaited<ReturnType<typeof graphMailState>>; tz: string }) {
  const folderWords = (f: Awaited<ReturnType<typeof graphMailState>>['mailboxes'][number]['folders'][number], signedIn: boolean) => {
    if (f.state === 'not_started') return <span className="text-ink-500">{signedIn ? 'Not read yet' : 'Not signed in with Microsoft yet: not read'}</span>;
    const good = f.lastSuccessAt ? `last read ${formatInstant(f.lastSuccessAt, tz)}` : 'never read';
    if (f.state === 'failing') return <span className="flex flex-wrap items-center gap-1.5"><Badge tone="amber">Failing</Badge><span className="text-ink-600">since {formatInstant(f.errorAt, tz)} · {good}</span><span className="block w-full break-words text-[12px] text-ink-900">{f.error}</span></span>;
    return <span className="flex flex-wrap items-center gap-1.5">{f.state === 'in_step' ? <Badge tone="green">Up to date</Badge> : <Badge tone="blue">Catching up</Badge>}<span className="text-ink-600">{good}</span>{f.resetAt ? <span className="block w-full text-[12px] text-ink-500">The sync link expired on {formatInstant(f.resetAt, tz)}; it was read again from the last good read.</span> : null}</span>;
  };
  return <Card title="Mail tracking" flush>
    <p className="border-b border-line px-4 py-3 text-[13px] text-ink-600">
      Cadence reads each sales mailbox&apos;s sent items and inbox from the day tracking started: who an email went to, its subject and time, never the message. An email to a cold contact closes its step; a reply stops the campaign.
      {' '}{mail.emailsToDoNotContact ? <span className="font-medium text-red-700">{mail.emailsToDoNotContact === 1 ? '1 email' : `${mail.emailsToDoNotContact} emails`} went to people who must not be contacted in the last 30 days; the rep and their pod leaders were told.</span> : 'No email went to anyone who must not be contacted in the last 30 days.'}
    </p>
    {mail.mailboxes.length ? <table className="w-full text-[13px]">
      <thead><tr className="border-b border-line text-left text-ink-500"><th className="px-4 py-2 font-normal">Mailbox</th><th className="px-4 py-2 font-normal">{FOLDER_WORDS.sentitems}</th><th className="px-4 py-2 font-normal">{FOLDER_WORDS.inbox}</th></tr></thead>
      <tbody className="divide-y divide-line">{mail.mailboxes.map((m) => <tr key={m.userId} className={m.failing ? 'bg-white' : undefined}>
        <td className="px-4 py-2 align-top"><span className="text-ink-900">{m.name}</span><span className="block text-[12px] text-ink-500">{m.email}</span></td>
        {m.folders.map((f) => <td key={f.folder} className="px-4 py-2 align-top">{folderWords(f, m.signedIn)}</td>)}
      </tr>)}</tbody>
    </table> : <p className="px-4 py-3 text-[13px] text-ink-500">No sales reps yet.</p>}
  </Card>;
}

async function TwentyTab({ mode, dryRun, hasEnvKey }: { mode: string; dryRun: boolean; hasEnvKey: boolean }) {
  let ping: string;
  let ok = true;
  let counts: { people?: number; companies?: number; members?: number } = {};
  let meetings: Awaited<ReturnType<Awaited<ReturnType<typeof getTwentyClient>>['meetingSchema']>> | undefined;
  try {
    const client = await getTwentyClient();
    const [result, companies, meetingSchema] = await Promise.all([client.ping(), client.countRecords('company'), client.meetingSchema().catch(() => undefined)]);
    ping = result.detail;
    counts = { people: result.people, companies: companies ?? undefined, members: result.members };
    meetings = meetingSchema;
  } catch (err) {
    ok = false;
    ping = err instanceof Error ? err.message : String(err);
  }
  // What Cadence found of the Meetings object, field by field, so a missing one is plain to see.
  const meetingParts = meetings ? ([
    ['Meeting date', meetings.fields.date], ['Booked by', meetings.fields.bookedBy], ['Products', meetings.fields.products], ['Team on the call', meetings.fields.team],
    ['Account', meetings.fields.companyId], ['Recording', meetings.fields.recording], ['In Cadence', meetings.fields.cadenceLink], ['Cadence ID', meetings.fields.cadenceId],
    ['Meeting Number', meetings.fields.meetingNumber], ['First Meeting', meetings.fields.firstMeeting], ['Meeting contacts', meetings.contact],
  ] as const) : [];
  const meetingsMissing = meetingParts.filter(([, found]) => !found).map(([name]) => name);
  // Names the CRM has no tag for and Cadence could not add one: an admin adds them in the CRM.
  const missingTags = meetings ? await missingMeetingTags() : [];
  // Records someone added in the CRM itself: Cadence neither numbers nor changes them.
  const notFromCadence = meetings ? await meetingsNotFromCadence() : { count: 0, items: [] };
  const [settings, schema, lastReconcile, continuous, cachedPeople, cachedCompanies, webhooks24h] = await Promise.all([
    getSettings(),
    getTwentySchema(),
    prisma.setting.findUnique({ where: { key: 'lastReconcile' } }),
    prisma.setting.findUnique({ where: { key: 'continuousSync' } }),
    prisma.personCache.count({ where: { deletedAt: null } }),
    prisma.companyCache.count({ where: { deletedAt: null } }),
    prisma.activityEvent.count({ where: { source: 'WEBHOOK', receivedAt: { gte: new Date(Date.now() - 86_400_000) } } }),
  ]);
  const live = liveReadHealth();
  const last = lastReconcile?.value as { at?: string; stats?: { cacheFailed?: number; cacheError?: string | null; notes?: number; messages?: number; opportunities?: number; tasks?: number; people?: number } } | null;
  const sync = continuous?.value as ContinuousSyncState | null;
  const stageErrors = Object.entries(sync?.stageErrors ?? {});
  const peopleShort = counts.people !== undefined && cachedPeople < counts.people;
  const companiesShort = counts.companies !== undefined && cachedCompanies < counts.companies;
  const baseUrl = settings.twenty.baseUrl || env().TWENTY_API_URL || '';
  return (
    <div className="space-y-3">
      <Card title="Status" actions={<SyncNowButton className="btn-secondary btn-sm" />}>
        <div className="p-4">
          <KeyValue
            items={[
              { k: 'Mode', v: mode === 'mock' ? 'Demo workspace' : 'Live CRM (GraphQL)' },
              { k: 'Dry run', v: dryRun ? <span className="flex flex-wrap items-center gap-2"><Badge tone="amber">On</Badge><code className="text-[12px]">CADENCE_DRY_RUN=true</code></span> : <Badge tone="green">Off</Badge> },
              // Webhooks are the instant path; zero here means only the minute-by-minute pass is syncing.
              { k: 'Webhooks (24h)', v: webhooks24h ? <span className="flex items-center gap-2"><Badge tone="green">{webhooks24h}</Badge><span className="text-[12px] text-ink-500">inbound events</span></span> : <Badge tone="amber">None received</Badge> },
              { k: 'Live reads', v: live.pausedUntil ? <span className="flex flex-wrap items-center gap-2"><Badge tone="amber">Paused</Badge><span className="text-[12px] text-ink-500">until {formatInstant(live.pausedUntil, workspaceTimezone())} after {live.failuresLastHour} failures</span></span> : live.failuresLastHour ? <span className="flex items-center gap-2"><Badge tone="amber">{live.failuresLastHour}</Badge><span className="text-[12px] text-ink-500">failures in the last hour</span></span> : <Badge tone="green">Healthy</Badge> },
              {
                k: 'Continuous sync',
                v: sync?.lastError && !sync.lastSuccess
                  ? <span className="flex flex-wrap items-center gap-2"><Badge tone="red">Failing</Badge><span className="text-[12px] text-red-700">{sync.lastError}</span></span>
                  : sync?.lastError && sync.attemptedAt && sync.lastSuccess && sync.attemptedAt > sync.lastSuccess
                    ? <span className="flex flex-wrap items-center gap-2"><Badge tone="red">Failing</Badge><span className="text-[12px] text-red-700">{sync.lastError}</span><span className="text-[12px] text-ink-500">last good {formatInstant(new Date(sync.lastSuccess), workspaceTimezone())}</span></span>
                    : sync?.lastSuccess
                      ? <span className="flex flex-wrap items-center gap-2"><Badge tone={stageErrors.length ? 'amber' : 'green'}>{stageErrors.length ? 'Running with problems' : 'Healthy'}</Badge><span className="text-[12px] text-ink-500">last {formatInstant(new Date(sync.lastSuccess), workspaceTimezone())}</span></span>
                      : <Badge tone="gray">Not run yet</Badge>,
              },
              ...stageErrors.map(([stage, message]) => ({ k: `Stage ${stage}`, v: <span className="text-[12px] text-red-700">{message}</span> })),
              {
                k: 'Meetings in the CRM',
                v: meetings === undefined
                  ? <Badge tone="gray">Not checked</Badge>
                  : meetings === null
                    ? <span className="flex flex-wrap items-center gap-2"><Badge tone="amber">No Meetings object</Badge><span className="text-[12px] text-ink-500">meetings are written as notes</span></span>
                    : <span className="flex flex-wrap items-center gap-2"><Badge tone={meetingsMissing.length ? 'amber' : 'green'}>{meetingsMissing.length ? 'Connected, fields missing' : 'Connected'}</Badge>{meetingsMissing.length ? <span className="text-[12px] text-ink-500">missing: {meetingsMissing.join(', ')}</span> : null}{meetings.fields.date?.dateOnly ? <span className="text-[12px] text-ink-500">Meeting date holds the day only</span> : null}</span>,
              },
              ...(missingTags.length ? [{ k: 'Tags missing', v: <span className="text-[12px] text-red-700">{missingTags.map((t) => `${t.field}: ${t.name}`).join(' · ')}</span> }] : []),
              ...(notFromCadence.count ? [{ k: 'Meetings not from Cadence', v: <span className="flex flex-wrap items-center gap-2"><Badge tone="amber"><Count value={notFromCadence.count} /></Badge><span className="text-[12px] text-ink-500">{notFromCadence.items.map((m) => [m.name || 'Untitled', m.day ? formatLocalDate(m.day) : null].filter(Boolean).join(', ')).join(' · ')}{notFromCadence.count > notFromCadence.items.length ? ' …' : ''}</span></span> }] : []),
              { k: 'Full refresh', v: sync?.lastFullRefresh ? formatInstant(new Date(sync.lastFullRefresh), workspaceTimezone()) : <Badge tone="gray">Not yet</Badge> },
              {
                k: 'People',
                v: <span className="flex flex-wrap items-center gap-3"><span><Count value={cachedPeople} /> cached</span>{counts.people !== undefined ? <span><Count value={counts.people} /> in the CRM</span> : null}{peopleShort ? <Badge tone="red">{counts.people! - cachedPeople} missing</Badge> : null}</span>,
              },
              {
                k: 'Companies',
                v: <span className="flex flex-wrap items-center gap-3"><span><Count value={cachedCompanies} /> cached</span>{counts.companies !== undefined ? <span><Count value={counts.companies} /> in the CRM</span> : null}{companiesShort ? <Badge tone="red">{counts.companies! - cachedCompanies} missing</Badge> : null}</span>,
              },
              ...(sync?.needsReview ? [{ k: 'Needs review', v: <Link href="/settings?tab=activity" className="text-[12px] text-brand-700 hover:underline"><Count value={sync.needsReview} /> CRM events</Link> }] : []),
              ...(last?.stats?.cacheFailed ? [{ k: 'Could not cache', v: <span className="text-[12px] text-red-700">{last.stats.cacheFailed} record{last.stats.cacheFailed === 1 ? '' : 's'}: {last.stats.cacheError}</span> }] : []),
              { k: 'Connection', v: <Badge tone={ok ? 'green' : 'red'}>{ok ? 'Reachable' : 'Not connected'}</Badge> },
              { k: 'API key', v: settings.twenty.apiKey ? <Badge tone="green">Stored in settings</Badge> : hasEnvKey ? <Badge tone="green">From environment</Badge> : <Badge tone="amber">Not configured</Badge> },
              { k: 'Base URL', v: baseUrl ? <code className="text-[12px]">{baseUrl}</code> : null },
              { k: 'Workspace members', v: counts.members ?? null },
              ...(ok ? [] : [{ k: 'Last error', v: <span className="text-red-700">{ping}</span> }]),
              { k: 'Webhook URL', v: <code className="text-[12px]">{`${env().APP_URL.replace(/\/+$/, '')}/api/webhooks/twenty${env().CADENCE_WEBHOOK_TOKEN ? '?token=...' : ''}`}</code> },
              {
                k: 'Webhook auth',
                v: env().TWENTY_WEBHOOK_SECRET
                  ? <Badge tone="green">HMAC signature</Badge>
                  : env().CADENCE_WEBHOOK_TOKEN
                    ? <Badge tone="green">Shared token</Badge>
                    : <Badge tone="amber">Not configured</Badge>,
              },
              { k: 'Last reconcile', v: last?.at ? <span className="flex flex-wrap items-center gap-3"><span>{formatInstant(new Date(last.at), workspaceTimezone())}</span>{last.stats ? <span className="flex flex-wrap gap-3 text-[12px] text-ink-500"><span><Count value={last.stats.people ?? 0} /> {(last.stats.people ?? 0) === 1 ? 'person' : 'people'}</span><span><Count value={last.stats.notes ?? 0} /> {(last.stats.notes ?? 0) === 1 ? 'note' : 'notes'}</span><span><Count value={last.stats.messages ?? 0} /> {(last.stats.messages ?? 0) === 1 ? 'message' : 'messages'}</span><span><Count value={last.stats.opportunities ?? 0} /> {(last.stats.opportunities ?? 0) === 1 ? 'opportunity' : 'opportunities'}</span><span><Count value={last.stats.tasks ?? 0} /> {(last.stats.tasks ?? 0) === 1 ? 'task' : 'tasks'}</span></span> : null}</span> : null },
            ]}
          />
        </div>
      </Card>
      <TwentyConnectionForm twenty={settings.twenty} envBaseUrl={env().TWENTY_API_URL} defaultSchemaJson={JSON.stringify(schema, null, 2)} />
      <AdminTools defaultDays={settings.rules.reconcileLookbackDays} />
    </div>
  );
}

/** What an event was about, in words: a note's title or an email's subject, where it has one. */
function recordLabel(payload: unknown): string | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  const text = [p.title, p.subject, p.name].find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return text ? text.trim().slice(0, 160) : null;
}

async function ActivityTab() {
  const [events, writes, failed] = await Promise.all([
    recentEvents(100),
    prisma.twentyWrite.findMany({ where: { status: 'OK' }, orderBy: { createdAt: 'desc' }, take: 50 }),
    prisma.twentyWrite.findMany({ where: { status: { in: ['FAILED', 'RETRYING', 'GAVE_UP'] } }, orderBy: { createdAt: 'asc' }, take: 100 }),
  ]);
  return (
    <div className="space-y-3">
      <Card title={<span className="flex items-center gap-2">Waiting to reach the CRM {failed.length ? <Badge tone="red">{failed.length}</Badge> : <Badge tone="gray">0</Badge>}</span>} actions={failed.length ? <RetryWriteButton>Retry all now</RetryWriteButton> : undefined}>
        {failed.length === 0 ? (
          <div className="p-4 text-[13px] text-ink-500">Every note and mirrored task has reached the CRM.</div>
        ) : (
          <div className="max-h-[26rem] overflow-auto scroll-thin">
            <table className="table table-tight">
              <thead>
                <tr>
                  <th>Since</th>
                  <th>Operation</th>
                  <th>Object</th>
                  <th>Error</th>
                  <th className="num">Attempts</th>
                  <th>Next attempt</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {failed.map((w) => (
                  <tr key={w.id}>
                    <td className="whitespace-nowrap text-[12px]">{formatInstant(w.createdAt, workspaceTimezone())}</td>
                    <td className="text-[12px]">{w.operation}{w.status === 'RETRYING' ? <Badge tone="amber" className="ml-1.5">Retrying</Badge> : w.status === 'GAVE_UP' ? <Badge tone="red" className="ml-1.5">Gave up</Badge> : null}</td>
                    <td className="text-[12px]">{w.objectType}</td>
                    <td className="max-w-md text-[12px] text-red-700">{w.error}</td>
                    <td className="num text-[12px]">{w.attempts}</td>
                    <td className="whitespace-nowrap text-[12px]">{w.nextAttemptAt ? formatInstant(w.nextAttemptAt, workspaceTimezone()) : <Empty />}</td>
                    <td className="whitespace-nowrap text-right"><RetryWriteButton writeId={w.id} /> <DiscardWriteButton writeId={w.id} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Inbound events (webhooks and reconcile)">
        {events.length === 0 ? (
          <div className="p-4 text-[13px] text-ink-500">No events yet. Webhooks and reconcile runs appear here.</div>
        ) : (
          <div className="max-h-[26rem] overflow-auto scroll-thin">
            <table className="table table-tight">
              <thead>
                <tr>
                  <th>Received</th>
                  <th>Source</th>
                  <th>Event</th>
                  <th>Record</th>
                  <th>Result</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev) => (
                  <tr key={ev.id} className={ev.needsReview ? 'bg-white' : undefined}>
                    <td className="whitespace-nowrap text-[12px]">{formatInstant(ev.receivedAt, workspaceTimezone())}</td>
                    <td className="text-[12px]">{ev.source.toLowerCase()}</td>
                    <td className="text-[12px]">{ev.eventName}</td>
                    <td className="max-w-[28rem] text-[12px]">{recordLabel(ev.payload) ?? <span className="font-mono text-[11px]">{ev.externalId}</span>}</td>
                    <td className="text-[12px]">
                      {ev.result ? <span title={ev.result}>{describeEventResult(ev.result) ?? ev.result}</span> : <span className="text-ink-300">pending</span>}
                      {ev.reviewNote ? <div className="text-ink-900">{ev.reviewNote}</div> : null}
                    </td>
                    <td className="text-right">{ev.needsReview ? <ReviewButton eventId={ev.id} /> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Writes to the CRM (notes, mirrored tasks)">
        {writes.length === 0 ? (
          <div className="p-4 text-[13px] text-ink-500">Nothing written yet.</div>
        ) : (
          <div className="max-h-[26rem] overflow-auto scroll-thin">
            <table className="table table-tight">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Operation</th>
                  <th>Object</th>
                  <th>CRM id</th>
                  <th>Payload</th>
                </tr>
              </thead>
              <tbody>
                {writes.map((w) => (
                  <tr key={w.id}>
                    <td className="whitespace-nowrap text-[12px]">{formatInstant(w.createdAt, workspaceTimezone())}</td>
                    <td className="text-[12px]">
                      {w.operation}
                      {w.dryRun ? <span className="ml-1 rounded bg-white px-1 text-[10px] text-sky-700">dry run</span> : null}
                    </td>
                    <td className="text-[12px]">{w.objectType}</td>
                    <td className="font-mono text-[11px]">{w.twentyId}</td>
                    <td className="max-w-md truncate font-mono text-[11px] text-ink-700" title={JSON.stringify(w.payload)}>{JSON.stringify(w.payload)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

/**
 * Settings > Meetings and email (owner, 21 Nov 2026): the company's monthly meeting target, and the
 * bell by email: the sender mailbox, the hours, a test, the last emails, and a preview.
 */
async function MeetingsEmailTab({ timezone }: { timezone: string }) {
  const settings = await getSettings();
  const [recent, failed, sent24h, modes] = await Promise.all([
    prisma.notificationEmail.findMany({ orderBy: { createdAt: 'desc' }, take: 8, select: { id: true, kind: true, subject: true, status: true, error: true, createdAt: true, user: { select: { name: true } } } }),
    prisma.notificationEmail.count({ where: { status: 'FAILED', createdAt: { gte: new Date(Date.now() - 86_400_000) } } }),
    prisma.notificationEmail.count({ where: { status: 'SENT', createdAt: { gte: new Date(Date.now() - 86_400_000) } } }),
    prisma.user.groupBy({ by: ['emailNotifications'], where: { active: true }, _count: { _all: true } }),
  ]);
  const preview = renderBellEmail({ kind: 'digest', images: 'inline', firstName: 'Karson', appUrl: env().APP_URL, timezone, extras: { approvalsWaiting: 2, crmReplies: 1 }, items: [
    { kind: 'meeting_approval', name: 'Intro call with Acme', company: null, title: 'Alisa Senior added a meeting with no recording, booked by Karson Junior. Approve or decline it.', detail: null, href: '/meetings/approval', linkLabel: 'Open Approval', at: new Date() },
    { kind: 'meeting_kudos', name: 'Pricing walk-through', company: null, title: 'Leigh Leader cheered the meeting you booked', detail: null, href: '/meetings', linkLabel: 'Open the meeting', at: new Date() },
  ] });
  const count = (mode: string) => modes.find((m) => m.emailNotifications === mode)?._count._all ?? 0;
  const audit = await lastMeetingsCrmAudit();
  // The recordings library copies through the Microsoft app saved under Sign-in, so it shows once that is on.
  const { microsoft } = await signInMethods();
  const AUDIT_WORDS: Record<string, string> = { number_differs: 'Number differs', first_differs: 'First Meeting box differs', day_differs: 'Date differs', missing: 'Missing from the CRM', waiting_in_crm: 'Waiting for approval, but in the CRM', declined_in_crm: 'Declined or removed, but in the CRM', deleted_in_crm: 'Deleted in Cadence, but in the CRM', duplicate: 'Duplicate record' };
  return <div className="space-y-3">
    <Card title="Meeting target"><MeetingsSettingsForm m={settings.meetings} /></Card>
    {microsoft ? <MeetingLibraryCard tz={workspaceTimezone()} /> : null}
    <Card title="Meeting numbers in the CRM" actions={<AuditCrmButton />}>
      <div className="space-y-3 p-4 text-[13px]">
        <p className="text-[12.5px] text-ink-600">Reads every record in the CRM&apos;s Meetings object and compares it with Cadence: that each meeting that counts is there once, with the same number, First Meeting box and date, and that no meeting waiting for approval, declined or deleted is there. It only reads; the meetings check puts a difference right within ten minutes.</p>
        {audit ? <>
          <KeyValue items={[
            { k: 'Checked', v: formatInstant(new Date(audit.at), timezone) },
            { k: 'In the CRM', v: `${audit.records} records: ${audit.fromCadence} written by Cadence, ${audit.notFromCadence} added in the CRM by hand` },
            { k: 'Meetings that count', v: `${audit.counted} in Cadence; ${audit.matched} match the CRM exactly` },
            { k: 'Result', v: audit.problems.length ? <Badge tone="amber">{audit.problems.length} difference{audit.problems.length === 1 ? '' : 's'}</Badge> : <Badge tone="green">Every meeting matches</Badge> },
            ...(!audit.fields.meetingNumber ? [{ k: 'Note', v: 'The CRM has no Meeting Number field, so numbers could not be compared.' }] : []),
          ]} />
          {audit.problems.length ? <table className="table table-dense w-full table-fixed">
            <thead><tr><th>Meeting</th><th style={{ width: '13%' }}>Date</th><th style={{ width: '22%' }}>What</th><th style={{ width: '16%' }}>Cadence</th><th style={{ width: '16%' }}>CRM</th></tr></thead>
            <tbody>{audit.problems.slice(0, 100).map((p, i) => <tr key={i}>
              <td className="break-words">{p.meetingId && p.kind !== 'deleted_in_crm' ? <Link href={`/meetings/${p.meetingId}`} className="font-medium text-ink-900 hover:text-brand-700">{p.title}</Link> : <span className="font-medium text-ink-900">{p.title}</span>}{p.bookedBy ? <span className="block text-[12px] text-ink-500">{p.bookedBy}</span> : null}</td>
              <td className="text-[12.5px]">{p.day ? formatLocalDate(p.day, 'short') : <Empty />}</td>
              <td className="text-[12.5px]">{AUDIT_WORDS[p.kind] ?? p.kind}</td>
              <td className="text-[12.5px]">{p.cadence ?? <Empty />}</td>
              <td className="text-[12.5px]">{p.crm ?? <Empty />}</td>
            </tr>)}</tbody>
          </table> : null}
        </> : <p className="text-ink-500">Not checked yet.</p>}
      </div>
    </Card>
    <BaserowMeetingsCard timezone={timezone} />
    <Card title="Email from Cadence" actions={settings.email.senderMailbox ? <SendTestEmailButton /> : null}>
      <EmailSettingsForm s={settings.email} />
      <div className="border-t border-line p-4"><KeyValue items={[
        { k: 'Status', v: settings.email.enabled ? <Badge tone="green">On</Badge> : <Badge>Off</Badge> },
        { k: 'Last 24 hours', v: `${sent24h} sent${failed ? `, ${failed} failed` : ''}` },
        { k: 'People who chose', v: `${count('smart')} what needs them plus a summary, ${count('digest')} summary only, ${count('off')} no emails` },
      ]} /></div>
      {recent.length ? <div className="border-t border-line p-4"><h3 className="mb-2 text-[12px] font-medium text-ink-500">Latest emails</h3><ul className="space-y-1.5 text-[12.5px]">{recent.map((r) => <li key={r.id} className="flex flex-wrap items-baseline gap-x-2"><Badge tone={r.status === 'SENT' ? 'green' : 'red'}>{r.status === 'SENT' ? 'Sent' : 'Failed'}</Badge><span className="text-ink-900">{r.user.name}</span><span className="text-ink-600">{r.subject}</span><span className="text-ink-400">{formatInstant(r.createdAt, timezone)}</span>{r.error ? <span className="basis-full text-red-700">{r.error}</span> : null}</li>)}</ul></div> : null}
    </Card>
    <Card title="What a morning summary looks like">
      {/* Cadence's own sample, escaped by the template; drawn in place (a frame is refused by the page's policy). */}
      <div className="p-4"><div className="overflow-hidden rounded-lg border border-line" dangerouslySetInnerHTML={{ __html: preview.html.replace(/^[\s\S]*?<body[^>]*>/i, '').replace(/<\/body>[\s\S]*$/i, '') }} /></div>
    </Card>
  </div>;
}

async function CallingTab({ timezone }: { timezone: string }) {
  const settings = await getSettings();
  const status = twilioStatus();
  const [last, everyone, released] = await Promise.all([
    importStatus(),
    prisma.user.findMany({ select: { id: true, name: true, aliases: true, callerNumber: true, active: true, role: true }, orderBy: { name: 'asc' } }),
    prisma.auditLog.findMany({ where: { entityType: 'user', action: 'caller_number_released' }, orderBy: { createdAt: 'desc' }, take: 200, select: { entityId: true, details: true } }),
  ]);
  // B208: a calling number goes to someone who calls: not Biz Ops. N107: a removed rep's line says whose it was.
  const users = everyone.filter((u) => u.active && u.role !== 'BIZ_OPS');
  const formerOf = (number: string) => {
    const held = everyone.find((u) => !u.active && u.callerNumber === number);
    if (held) return `${held.name} (removed)`;
    const r = released.find((a) => (a.details as { number?: string } | null)?.number === number);
    const who = r ? everyone.find((u) => u.id === r.entityId) : null;
    return who && !who.active ? `${who.name} (removed)` : null;
  };
  let numbers: { phoneNumber: string; friendlyName: string }[] = [];
  let numbersError: string | null = null;
  try { numbers = status.configured ? (await getTwilioReader()?.listNumbers()) ?? [] : []; } catch (err) { numbersError = err instanceof Error ? err.message : String(err); }
  // Suggested from the number's friendly name: the rep whose name or tw_ handle it carries.
  const suggest = (friendly: string) => {
    const f = friendly.toLowerCase();
    return users.find((u) => u.aliases.some((a) => a && f.includes(a.toLowerCase().replace(/^tw_/, ''))) || f.includes(u.name.toLowerCase().split(' ')[0]))?.id ?? null;
  };
  return <div className="space-y-3">
    <Card title="Twilio" actions={status.configured ? <ImportNowButton /> : null}>
      <div className="p-4"><KeyValue items={[
        { k: 'Connection', v: status.configured ? <Badge tone="green">{status.fake ? 'Stand-in (tests)' : 'Read only'}</Badge> : <span className="flex flex-wrap items-center gap-2"><Badge>Off</Badge><span className="text-[12.5px] text-ink-600">Missing {status.missing.join(', ')}</span></span> },
        { k: 'Last import', v: last.lastRunAt ? formatInstant(new Date(last.lastRunAt), timezone) : <Empty /> },
        ...(last.lastError ? [{ k: 'Twilio said', v: <span className="text-red-700">{last.lastError}</span> }] : []),
      ]} /></div>
    </Card>
    {h00ksConfigured() ? <H00ksNumbers users={users} timezone={timezone} /> : <Card title="Numbers and reps">
      <div className="space-y-2 p-4 text-[13px]">
        {numbersError ? <p className="text-red-700">{numbersError}</p> : null}
        {numbers.map((n) => {
          const e164 = toE164(n.phoneNumber) ?? n.phoneNumber;
          const holder = users.find((u) => u.callerNumber === e164) ?? null;
          const suggested = holder ? null : users.find((u) => u.id === suggest(n.friendlyName)) ?? null;
          return <CallerNumberRow key={e164} number={e164} friendlyName={n.friendlyName} holder={holder ? { id: holder.id, name: holder.name } : null} suggestion={suggested ? { id: suggested.id, name: suggested.name } : null} users={users.map((u) => ({ id: u.id, name: u.name, number: u.callerNumber }))} former={holder ? null : formerOf(e164)} />;
        })}
        {!numbers.length && !numbersError ? <p className="text-ink-500">{status.configured ? 'No numbers on the account' : 'Connect Twilio to see its numbers'}</p> : null}
        {numbers.length ? (() => {
          // B167: the reps who still have no calling line, so none is missed.
          const without = users.filter((u) => u.role !== 'ADMIN' && !u.callerNumber);
          return without.length ? <p className="border-t border-line pt-2 text-[12.5px] text-ink-600">Reps without a calling line: {without.map((u) => u.name).join(', ')}.</p> : null;
        })() : null}
      </div>
    </Card>}
    <Card title="Connects and conversations"><CallingSettingsForm c={settings.calling} /></Card>
  </div>;
}

/** Settings > Calling with h00ks (owner, 12 Nov 2026): the numbers as h00ks assigns them, read only. */
async function H00ksNumbers({ users, timezone }: { users: { id: string; name: string; callerNumber: string | null; role: string }[]; timezone: string }) {
  const status = await h00ksStatus();
  const holders = users.filter((u) => u.callerNumber).sort((a, b) => a.name.localeCompare(b.name));
  const without = users.filter((u) => u.role !== 'ADMIN' && !u.callerNumber);
  return <Card title="Numbers and reps">
    <div className="space-y-3 p-4 text-[13px]">
      <p className="text-ink-600">Numbers are assigned in the h00ks dialpad admin. Cadence copies them every 2 minutes, matching people by email; a change counts from then, so earlier calls keep their rep.</p>
      <KeyValue items={[
        { k: 'Last copied', v: status.lastOkAt ? formatInstant(new Date(status.lastOkAt), timezone) : <Empty /> },
        ...(status.lastError ? [{ k: 'h00ks said', v: <span className="text-red-700">{status.lastError}</span> }] : []),
      ]} />
      {holders.length ? <table className="w-full"><tbody className="divide-y divide-line">{holders.map((u) => <tr key={u.id}><td className="py-1.5 pr-4 tabular-nums">{u.callerNumber}</td><td className="py-1.5 text-ink-700"><PersonName name={u.name} size={18} /></td></tr>)}</tbody></table> : <p className="text-ink-500">Nobody has a number yet.</p>}
      {status.unmatched.length ? <p className="border-t border-line pt-2 text-[12.5px] text-ink-900">h00ks gives a number to people with no Cadence user under that email: {status.unmatched.map((m) => `${m.name ?? m.email ?? 'someone'} (${m.email ?? 'no email'}, ${m.number})`).join('; ')}. Make the email the same in both to match them.</p> : null}
      {without.length ? <p className="border-t border-line pt-2 text-[12.5px] text-ink-600">Reps without a calling line: {without.map((u) => u.name).join(', ')}.</p> : null}
    </div>
  </Card>;
}

/** Settings > Cold outreach (PLAN 4.7): admins change it; anyone else reads it (B215). */
async function ColdOutreachTab({ admin, timezone }: { admin: boolean; timezone: string }) {
  const data = await loadColdOutreachSettings({ full: admin });
  return <ColdOutreachSettings data={data} canEdit={admin} timezone={timezone} />;
}
