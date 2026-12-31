# Decisions and assumptions

Current campaign behavior is documented in [the campaign calendar model](CAMPAIGN-MODEL-PROPOSAL.md). Sequence-library and capacity decisions below are historical and apply only to legacy campaigns.

Every assumption made while building Cadence, grouped by area. Each entry says what was decided, why, and where to change it.

## Stack and runtime

- **Next.js 15 App Router with server actions, one app for UI and API.** Chosen over Fastify + React so there is one process, one build and one image. Webhooks are route handlers under `src/app/api/webhooks`. The scheduler runs as a separate `worker` container from the same image (`src/worker/index.ts`) so long-running jobs never block requests.
- **Node 20 image, Node 22 tolerated locally.** `engines.node >= 20`. The Docker image is `node:20-bookworm-slim` (Debian, not Alpine) because Prisma's engines are most reliable there; `openssl` is installed explicitly.
- **Prisma 6, not 7/8.** Prisma 7+ removes the Rust engine defaults and requires a `prisma.config.ts` and driver adapters. Pinned to `^6` for stability; the deprecation warning about `package.json#prisma` is expected.
- **Tailwind 3.** Tailwind 4 changed to CSS-first configuration; v3 is what the team is used to and is LTS.
- **Vitest config is `vitest.config.mts`.** Vitest 3 resolves to an ESM-only Vite; a `.ts` config in a CommonJS project fails to load.
- **No icon library or UI kit.** A dozen inline SVG icons (`src/components/icons.tsx`) and Tailwind component classes. Fewer dependencies to break on upgrade.
- **The full `node_modules` ships in the image** (no Next standalone output) because the same image runs `prisma migrate deploy`, the seed (`tsx`) and the worker (`tsx`). Simpler than three images; the size cost is acceptable for an internal tool.

## Data and dates

- **Calendar dates are strings (`YYYY-MM-DD`) in the workspace timezone (Settings > Rules).** `Enrollment.startDate`, `Task.dueDate`, `Task.plannedDate`, `Task.snoozedTo`. Prisma `@db.Date` returns UTC-midnight `Date` objects that are easy to shift by a day accidentally. `Task.dueAt` is also stored (09:00 local on the due date) for ordering and for Twenty's `dueAt`.
- **One active enrollment per person is enforced twice:** in application logic (with a friendly conflict preview) and by a partial unique index `Enrollment_one_active_per_person` added by hand to the initial migration (Prisma cannot express partial indexes). `ACTIVE` and `PAUSED` both occupy the slot; `REPLIED`, `MEETING`, `COMPLETED`, `EXITED` free it.
- **`Enrollment.currentStep` starts at -1** (nothing generated yet) and equals the index of the latest step whose tasks exist.
- **`Enrollment.currentStepId` is the id of the most recently generated step.** The plan is edited in place, so an index is not a stable identity: resolving the next step by id means inserting or deleting a step elsewhere in the plan moves nobody.
- **Steps are JSON on `Sequence.steps`** validated by a zod schema (`src/lib/sequences/steps.ts`). There are no versions. What a task actually says is frozen on the task itself (`Task.actionSnapshot`), which is what makes editing the plan under a live task safe; a step that has open tasks against it is refused outright (`StepInUseError`) so nothing shifts under work already handed out.
- **Person cache (`PersonCache`) is the FK target for enrollments.** People are cached before enrollment (`ensurePeopleCached`), refreshed on webhook and nightly. `raw` keeps the last Twenty payload for debugging.
- **`Touch` table** records every observed or performed touch (email, call, LinkedIn, inbound reply) so "last 5 touches" and "stalled" reports are one indexed query instead of a Twenty round trip.
- **Settings are stored per section** (`twenty`, `matching`, `rules`, `sync`) as JSON rows in `Setting`, validated by zod with defaults in code. Missing rows mean defaults; invalid rows fall back to defaults with a warning.
- **The Twenty API key may live in Settings (plain text in Postgres) or in env.** Env is recommended; Settings exists so an admin can rotate a key without a redeploy. Restrict database access accordingly.

## Auth and roles

- **Email + password, bcrypt (10 rounds), database-backed sessions in an httpOnly cookie (`cadence_session`, 24 hours, or 30 days when "Keep me signed in" is ticked).** A sessions table allows revocation (deactivating a user deletes their sessions). No password reset by email: admins reset passwords in Settings > Users.
- **Middleware only checks cookie presence** (Edge runtime cannot use Prisma); the real lookup happens in the app layout.
- **Roles:** Admin (everything), Sales Leader (own pods, and approves re-enrolment campaigns), Senior FO (own pods), Junior FO (own tasks). Pod membership is `UserPod`; a Senior FO may belong to several pods. Junior FOs may snooze only to the next working day; Seniors and Admins can pick any date.
- **A user maps to at most one Twenty workspace member** (`User.twentyMemberId`, unique). `User.aliases` holds extra handles such as `tw_alisa` that appear in note titles produced by telephony tools.

- **People are pod-scoped, the same way Accounts and Meetings are.** A non-admin sees the people in their pods, the people they own in Twenty and the people they are working - in the directory, on the person record, in search and in the meeting attendee picker. Anything else answers "not found". Enrichment already drew this line; drawing it in one place (`src/lib/people-scope.ts`) means the pod boundary cannot be walked around through the directory.

## Twenty facts and mapping

- **All names in `src/lib/twenty/twenty-schema.ts`.** The defaults are the real Acumen workspace, taken from a full export of Alisa's pod (see "The real Twenty mapping" below). `pnpm verify:schema` reports mismatches; every custom field is optional and degrades to null.
- **Note bodies use `bodyV2` `{ markdown }`.** Older Twenty versions used `body`; change `note.body` / `task.body` in the mapping if introspection shows that.
- **Pods = `podOwner` select values.** A pod is created per value (Settings > Users and pods). Which FOs work a pod is Cadence configuration, not Twenty data.
- **Mock fixtures** (`src/lib/twenty/fixtures.ts`): 3 pods, 6 workspace members, 14 companies, 40 people (3 with `dnd = true`), notes in the exact formats `[Email] Outbound email: ...`, `[CALL] Outbound Call by tw_...`, `Call Notes [31-Aug-2026]`, four messages (two outbound, two inbound), one opportunity, three saved views.

## Seed

- **Core profile** creates the default sequence as version 1 exactly as specified and the admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` (password set only on first creation).
### The built-in fake CRM, and why it is still here

`TWENTY_MODE=mock` serves a fake Twenty from `src/lib/twenty/` so the suites and local
development have a CRM to talk to. It is compiled into the app, because the client factory has to
be able to construct it, and it is therefore refused at runtime unless `CADENCE_ALLOW_MOCK=1` is
set alongside it - a misconfigured deployment fails at the first CRM call rather than quietly
running a sales team against invented contacts.

It is not deleted, because the suites cannot run against a real Twenty. They complete tasks, skip
with bounce reasons and end sequences; against `graphql` each of those writes a `[Cadence]` note
onto a real prospect's record, creates and deletes mirrored Twenty Tasks, and flags real people as
bounced or opted out. They also need determinism ("Today shows two touches" has to be true every
day) and states a live CRM will not supply on demand: a step with open tasks, a paused campaign,
an address that bounced.

**The option, if the fake CRM in the bundle is not acceptable:** replace it with a stub Twenty
served over HTTP from `tests/`, and point `TWENTY_API_URL` at it during the suites. `src/` would
then contain only the GraphQL client and no invented data at all. It costs about a day: the stub
has to answer every query and mutation the client makes, including the metadata introspection the
client uses to trim its selections, and all 45 browser tests ride on it.

- **`core` is the only seed a deployment runs**: the default outbound sequence and one admin account from `ADMIN_EMAIL`/`ADMIN_PASSWORD`, which the seed refuses to create without a password rather than defaulting to a known one. No pods and no users beyond that: pods come from Twenty's `podOwner` options, contacts come from Twenty, and the rest of the team is added in Settings.
- **The `demo` profile is for local work and the test suites** and only runs in mock mode: pods Alisa/Leigh/Andrew, six accounts mapped to the mock workspace members (all `password123`), and the sample contacts. `pnpm db:reset` empties a workspace back to the `core` state without touching Twenty.
- **Seeding is idempotent** and safe to run on every start.

## Testing

- **Tests use a real Postgres, not mocks of Prisma.** When `TEST_DATABASE_URL` is unset, `tests/setup/global-setup.ts` boots an embedded Postgres (`embedded-postgres`, no Docker needed) on port 54329 and applies the migrations with `prisma migrate deploy`, so the migration files themselves are exercised.
- **Test files run sequentially** (`fileParallelism: false`) because they share one database; each file truncates tables in `beforeAll`.

## Enrollment engine (phase 2)

- **Steps are generated incrementally, one step ahead.** An enrollment gets its first step immediately. In `shift` mode the next step is generated when every task in the current step is resolved (done or skipped); in `hold` mode also when its planned date arrives, even if the current step is still open. This is what makes "already-generated tasks are untouched, later steps use the new version" well defined.
- **Shift is measured against the step's planned date**, using the local date the last task in the step was resolved. `Enrollment.shiftDays` accumulates; not-yet-generated steps are planned as `start + (day - 1) + shiftDays`, rolled to the next working day. Skipped tasks count as resolved.
- **Caps apply to future dates only.** When a step's planned date is today or later, the whole step (all its actions) moves to the first working day with room under the FO's cap. Overdue plans are left overdue and shown prominently, never rolled or dropped. Snoozed tasks count against their snoozed day.
- **If caps move the first step, the enrollment's start date moves with it**, so day offsets stay relative to the first real touch.
- **Working days and non-working start dates**: a start date on a weekend rolls to the next working day and the preview says so.
- **The next step is resolved by id, position as fallback.** It is the step following `Enrollment.currentStepId` in the plan as it stands now, so an edit made between two touches takes effect at the next touch and never retroactively.
- **A step holds several actions, and each is its own task**, sharing `stepId`. The task screen shows them as the modules of one touchpoint - a call and its follow-up email - and the step is done only when none of its modules is still pending.
- **Evidence is single-use.** `Task.evidenceId` (note:<id>, message:<id>) may complete at most one task and a resolved task is never resolved again, so one event can never advance a step twice.
- **Manual completions create a `Touch`** (`task:<id>`) so the timeline is complete; observed completions get their touch from the ingest pipeline keyed by the Twenty record id.
- **Skips require a reason; snoozes land on the next working day at or after the chosen date and must be in the future.** Junior FOs may only snooze to the next working day (enforced in the actions layer with `nextWorkingDaySnooze`).
- **Pause/resume**: resuming in shift mode adds the paused days to the clock and moves pending tasks to today or later; in hold mode dates stand.
- **Reassign** is allowed only to an active member of the enrollment's pod. Pending tasks move with the enrollment; mirrored Twenty tasks are deleted and recreated because Twenty's assignee is set at creation.
- **FO assignment**: `OWNER` maps the person's Twenty owner to the pod member with that workspace member id, else falls back to the least-loaded pod FO (the "round robin"); `ROUND_ROBIN` always uses least-loaded; `FIXED` is an explicit FO (used by row actions).
- **Daily ramp** (`dailyRampPerFo`) counts enrollments per FO per start date within the campaign and pushes extra people to later working days.
- **People outside the pod** (Twenty `podOwner` differs) are a warning in the preview, not a block: the Senior FO or Admin decided to include them. Enrollments carry the campaign's pod for reporting.
- **Sync out runs after the database transaction**, never inside it, and every failure is logged to `AuditLog` (`sync_failed`) instead of failing the user's action. `TwentyWrite` records each real write; the dry-run wrapper records its own with `dryRun = true`.
- **Completion note titles**: `[Cadence] Email 2 sent by Alisa`, `[Cadence] Call 1 made by Alisa`, `[Cadence] LinkedIn message 2 done by Alisa`. The prefix is configurable (`matching.cadencePrefix`) and is also what stops Cadence's own notes being read as evidence.

## Tasks page and brief (phase 3)

- **Modelled on Outreach's task flow.** List mode: task list on the left, the selected task with big Done / Skip / Snooze buttons in the middle, the brief on the right. Task flow mode (`?mode=flow`) hides the list and shows one task at a time with "n of N" and a Next button; every action navigates to the next task in the current tab. All view state (tab, filters, selected task, mode) lives in the URL so links are shareable and the browser back button works.
- **Tabs are computed on the effective date** (`snoozedTo ?? dueDate`) in the viewer's timezone: Today (= today), Overdue (< today), Upcoming (> today), Done (done or skipped). Overdue counts appear on the tab and as a red banner on every other tab, so overdue work is never out of sight.
- **Scoping follows the roles**: Junior FOs see their own tasks only; Senior FOs see their own plus every task in their pods and get pod/FO filters; Admins see everything. The same predicate (`taskScopeWhere`) is used for lists, counts and the brief, so a URL with someone else's task id shows nothing rather than leaking.
- **The brief is assembled server-side per task**: person fields (email, phone, LinkedIn, where we met, pod, tags), enrollment (sequence, campaign, FO, start, clock shift), every module on this step with its own frozen copy, the last five `Touch` rows, the latest five Twenty notes and open opportunities fetched live (with a warning instead of an error when Twenty is unreachable), colleagues at the company with their enrollment status and FO, and the next step with its planned date.
- **Templates are rendered from the version the task was generated with**, never from the active version, so the FO sees the copy that was in force when the task was created.
- **"Open in Twenty" links to `/object/person/<id>`** on the configured Twenty base URL (Twenty serves app and API from one origin). No link is shown when no base URL is configured (mock mode without `TWENTY_API_URL`).
- **Either/or completion**: a task with an alternative shows two Done buttons, one per channel; the chosen channel is recorded on the task and drives the completion note title.
- **Skip always asks for a reason inline**; Snooze offers the next working day to Junior FOs and a date picker (minimum next working day) to Seniors and Admins. Server actions re-check permissions and the junior restriction; the UI is a convenience, not the guard.

## Ingestion, matching and reconcile (phase 4)

- **One pipeline for webhooks and reconcile.** `ingestEvent` normalises the raw Twenty record (using the field mapping), stores it in `ActivityEvent` with `dedupeKey = objectType:recordId:updatedAt` (falling back to the event name when there is no `updatedAt`), then processes it. Duplicates (Twenty retries, overlapping reconcile scans) are answered with `duplicate` and never processed twice. A failed event keeps its payload, gets `needsReview = true` and shows in Settings > Twenty.
- **Processing is idempotent by construction**, not by luck: evidence ids are single-use, resolved tasks are never re-resolved, and `markReplied` / `markMeeting` / `exitEnrollment` are no-ops once the state is reached. This is what makes "a step can never advance twice from one event" hold even if the dedupe layer were bypassed.
- **Evidence ids are per person**: `note:<id>:person:<pid>`, `message:<id>:person:<pid>`. One email cc'd to two enrolled people completes a task for each; the same note about one person can only ever complete one task.
- **Which task does evidence complete?** The earliest pending task on the person's *active* enrollment whose `action` or `altAction` matches the evidence channel (email evidence completes EMAIL tasks, call evidence completes CALL tasks), regardless of whether it is due today or later. An ad-hoc email therefore completes the next email step early; that is intended, because the touch happened.
- **Only the enrollment's FO completes tasks.** Outbound activity by anyone else is recorded as a `Touch` (so the brief shows it) and reported as `ignored_non_fo`. Paused enrollments do not accept completions.
- **Actor resolution for notes**: `createdBy.workspaceMemberId` first, then the `(?<actor>...)` handle from the title (matched against `User.aliases`, `tw_<firstname>`, or the email local part), then the creator's display name. Unknown actors are recorded as touches and flagged for review, never guessed.
- **Message direction**: outbound when the `from` participant is one of our users (workspace member id, or the handle equals a user's email); inbound when it is a person (participant `personId`, else the handle matched against cached emails). Anything else is ignored. `messageParticipant` events re-fetch the whole message so partial participant sets converge; re-processing is harmless.
- **LinkedIn is never inferred from the CRM.** A note titled about LinkedIn only produces a touch. LinkedIn steps close from the LinkedIn Console's events (see "LinkedIn through the LinkedIn Console", 12 Nov 2026), or when the FO clicks Done.
- **Stale evidence** older than `enrollment.createdAt - evidenceGraceDays` (default 1 day) is a touch, not a completion, so a 30-day reconcile cannot complete steps with pre-enrollment emails.
- **Cadence's own notes** (title starts with `matching.cadencePrefix`, default `[Cadence]`) are ignored on the way back in.
- **Mirrored Twenty tasks**: a Twenty `task.updated` whose id is a mirrored task and whose status is the configured "done" value completes the Cadence task with source `OBSERVED_TWENTY_TASK`; deleting a mirrored task in Twenty just unlinks it. Tasks Cadence did not create are ignored.
- **Meetings** come from `opportunity.created` (point of contact enrolled, including already-replied enrollments), which is a setting. Nothing on the person record is treated as meeting evidence: Twenty has a `meetingTime` field and the team does not use it, so Cadence does not read it.
- **Company reply rule** (`companyReplyPausesColleagues`, default off): a reply pauses other ACTIVE enrollments at the same company with `pauseReason colleague_replied:<personId>`; a Senior FO resumes them by hand.
- **Webhook security**: HMAC-SHA256 signature over `timestamp:body` (`X-Twenty-Webhook-Signature` / `X-Twenty-Webhook-Timestamp`, plain body HMAC accepted as fallback) when `TWENTY_WEBHOOK_SECRET` is set; otherwise a shared `?token=` when `CADENCE_WEBHOOK_TOKEN` is set; otherwise open (private network only). Payload parsing accepts `eventName`/`eventType`, `record`/`data`, and `objectMetadata.nameSingular`.
- **Reconcile** refreshes the person cache first (so dnd flips and new people are known), then replays notes, messages, opportunities and tasks updated in the window through the same pipeline with `source = RECONCILE`. It runs nightly in the worker at `RECONCILE_HOUR`, on demand from Settings > Twenty, and from `pnpm reconcile [days]`.
- **Worker cadence**: continuous Twenty sync every `CRM_SYNC_SECONDS`, scheduler tick every `WORKER_TICK_SECONDS`, one reconcile plus a full cache refresh a day after `RECONCILE_HOUR` in the workspace timezone (guarded by its own audit row, so a restart does not repeat it), hourly session purge. The worker imports nothing from `next/*` so it runs under plain `tsx`.

## Sequences, Campaigns, People, Reports, Settings pages (phase 5)

- **The sequence editor saves the plan in place.** Modules are dragged into the order you want; saving validates (ascending business days, unique ids) under an advisory lock on the sequence, and refuses if any step being changed or moved has open tasks on it, naming how many. Step and action ids survive an edit (only new steps get new ids). Copy is literal text: there are no template variables to expand, no A/B variants and no either/or alternates.
- **Per-step funnel counts** (Sequences and Campaigns): *active* = enrollments whose latest generated step is this one; *done* = enrollments with at least one DONE task on the step; *replied* / *meeting* = status reached while on this step; *skipped* = skipped tasks, with *bounced* counting skip reasons that mention bounce, undeliverable, wrong address/number or invalid (Cadence does not send email, so bounces are only known when an FO records them); *overdue* = pending tasks past their day.
- **Campaign creation is two-phase**: Preview (never writes, shows candidates with their FO and start date, and every conflict with its reason) then Create. Sources: pasted ids (any separators, several per line), CSV (parsed in the browser, only ids are sent; the column named id/personId or the first column), or a saved Twenty view resolved through the client. The campaign is created ACTIVE and people are enrolled at once; the conflicts list is the same one the preview showed.
- **Campaign pause / resume / stop** act on the enrollments: pause pauses every ACTIVE enrollment with reason `campaign_paused`, resume resumes exactly those, stop exits everyone still open with `campaign_stopped`. Individual pauses made by hand are left alone by a campaign resume.
- **Re-enrol non-repliers** creates a *new* campaign in the same pod (source "re-enrol non-repliers of X") for people whose enrollment COMPLETED at least N days ago with no reply or meeting, who are not enrolled elsewhere and not dnd. They keep their previous FO. It is a manual, previewed action rather than an automatic rule so a human decides when the follow-up starts.
- **People page** reads only the cache: name/company/email/title search, pod, tier, contact type and status filters, 100 per page, last touch from `Touch`, enrollment status from the latest enrollment. Enrolling happens through a campaign, or a bulk selection here; per-person pause, exit and reassign live on the campaign's enrollment rows, where the whole audience is in view.
- **Reports** roll up enrollments and tasks by pod, FO, campaign, sequence and channel. Reply rate = (replied + meetings) / (enrolled - exited); meeting rate = meetings / (enrolled - exited). Channel report splits DONE into observed-in-Twenty vs marked-manually so the team can see how much is being tracked automatically. The window is a From/Through filter with a 28-day default, and there are no overdue or stalled lists: what is overdue belongs in Tasks, where it can be worked. Admins see everything, Senior FOs their pods (plus anything assigned to them), Junior FOs only themselves (they are not offered the page).
- **Settings are fully editable**: Twenty connection (base URL, API key stored in the database only when entered, JSON field-mapping overrides with the defaults shown for reference), matching regexes (validated as regular expressions on save), rules (cap, clock mode, working days, meeting detection, colleague rule, stalled and reconcile windows, default ramp), sync toggles, users and pods, plus an activity log of inbound events (with "mark reviewed") and outbound writes (dry-run flagged).

## Real Twenty client, verify:schema, dry run (phase 6)

- **GraphQL only, one file.** `src/lib/twenty/graphql-client.ts` holds every query and mutation. Twenty's REST API is not used: GraphQL lets the selection set follow the field mapping and one code path serves list, get-by-id and relation lifts.
- **Selections are trimmed to fields that exist.** On first use the client introspects each type (`__type { fields { name } }`) and drops optional custom fields that the workspace does not have, so a missing `salesCallRecordingLink` or `cadenceTaskId` becomes `null` instead of breaking every query. If introspection is disabled the full mapping is used and `verify:schema` is the only safety net. Results are cached per client instance; the client is rebuilt when the mapping or connection changes.
- **Relation lifts instead of relation filters.** Notes and messages for one person are fetched through `noteTargets(filter: { personId })` and `messageParticipants(filter: { personId })` and lifted to their parent record (messages deduplicated), because filtering a parent by a one-to-many child is not reliable across Twenty versions. Tasks use `taskTargets: { some: ... }`.
- **Reconcile windows** use `updatedAt >= since` for people, notes, opportunities and tasks, and `receivedAt >= since OR createdAt >= since` for messages, because mailbox sync can import old messages late.
- **Deleted people** are only returned when asked (`includeDeleted`), via an `or` on `deletedAt is NULL / NOT_NULL`, matching Twenty's soft-delete default.
- **Mutations**: `createNote` + `createNoteTarget`, `createTask` + `createTaskTarget`, `updateTask`, `deleteTask`. Rich text is sent as `{ markdown }` when the mapped body field ends in `V2`, else as a plain string (legacy `body`). Ids are `UUID` typed variables.
- **Saved Twenty views** are read from the core `views` query with their `viewFilters`, field ids are resolved through the metadata API, and simple operands (is, isNot, contains, doesNotContain, isEmpty, isNotEmpty, greater/less than, before/after) are translated to GraphQL filters. Anything else fails with a clear message suggesting to paste ids instead; the view feature is best-effort and depends on the Twenty version.
- **Introspection prefers the metadata API** (`/metadata` `objects { fields { name type options } }`) because it exposes select option values (needed for `podOwner` and `task.status`), with GraphQL `__type` introspection as the fallback.
- **`pnpm verify:schema`** compares every mapped object and field with the live workspace, distinguishes required from optional fields (every custom person field, `cadenceTaskId`, `city`, `timeZone`, message `text` and `messageThreadId` are optional), prints `podOwner` options against configured pods, every mapped select's options against the values the mapping expects, and `task.status` options against the mapping, runs a one-person smoke query, and exits 1 only when something required is missing.
- **Transport**: `fetch` with a 20 s timeout, one retry on network errors and 5xx, readable `TwentyApiError`s carrying HTTP status and GraphQL errors. The `fetch` implementation is injectable so the client is unit-tested against a fake Twenty without a server.
- **Dry run** is implemented once, as a wrapper around any client (`DryRunTwentyClient`): reads pass through, writes are logged to the console and to `TwentyWrite` with `dryRun = true`, fake ids (`dry-note-...`, `dry-task-...`) flow back so the engine behaves exactly as in production.
- **Ping** lists workspace members, which needs nothing but a valid API key and confirms both the URL and the key.

## Outreach parity (round 2)

Sources checked: Outreach support articles on sequence states, manual prospect actions, task management, call dispositions and A/B testing (see the commit message for links). What was adopted, and how it maps onto "humans do every touch":

- **Task types as buckets.** Tasks filter by Calls / Emails / LinkedIn (Outreach's task categories) with counts per bucket; Home shows today's work per bucket with a "Start" that opens the task flow for that type.
- **Calls need a disposition.** Outreach does not count a call as complete without one. `settings.rules.callDispositions` (editable) map to Answered / Not answered; an answered disposition counts as a reply and finishes the sequence when `answeredCallIsReply` is on (Outreach: "replies apply to ... a call logged with a disposition mapped to Answered"). "Wrong number" flags the phone as bad data. Call notes are stored on the task and written into the Twenty note (`[Cadence] Call 1 made by Alisa - Left voicemail`).
- **Skip reasons with consequences.** Outreach has Bounced / Opted Out states and Finish actions. Cadence offers configurable skip reasons; some end the enrollment (bounced, not interested, opted out, bad data) and flag the person (`badEmail`, `badPhone`, `optedOut`). `exitOnBounce` is a rule. Opted-out people can never be enrolled again from Cadence; Twenty's `dnd` is still the record and is never written by Cadence.
- **Finish (Replied) / Finish (No Reply) / Pause / Move to step / Remove** are available from the task flow overflow and the person page, matching Outreach's manual sequence actions. Move to step cancels the current step's pending tasks and generates the target step due now (never retroactively overdue).
- **Bulk actions** (mark done, skip, snooze, reassign) on the task list, Outreach style. Bulk-completing calls requires one outcome for all selected calls.
- **Not adopted: A/B templates.** Outreach assigns variants at task creation and reports per-variant replies. Removed here on the owner's instruction, and it was the right call: a human writes each message from the step's copy before sending it, so the variant is not what varies and the statistic would measure nothing.
- **Status wording** follows Outreach: Active, Paused, Finished (Replied), Finished (No reply), Bounced, Opted out, Do not contact, Removed. Prospect **stages** are derived, not stored: Cold, Approaching, Replied, Meeting booked, Unresponsive, Bad data, Do not contact.
- **Keyboard shortcuts** in the task flow (D, S, Z, N/P, C, O, M, 1-9 for outcomes, Enter, Esc). Digits are ignored while typing in the notes box on purpose. Outreach's own shortcuts are mostly global (search, compose); the task-flow keys are ours.
- **Not adopted**: automatic email sending, mailbox assignment, snippets library, task priorities, triggers, out-of-office auto-pause, sequential dialing. Either they need sending, or they add little for a human-executed cadence.

## QA round: what the tests found

- **ESLint** (`pnpm lint`, Next core-web-vitals + TypeScript) added; the codebase is clean.
- **Playwright end-to-end** (`pnpm test:e2e`) drives the production build through the launcher on a fresh embedded database: demo sign-in, campaign creation with conflict preview, the whole task flow (done, log a call with an outcome, skip with a bounce), answered call finishing as replied, sequence editing to a new version, settings save, role restrictions, reports and people pages.
- Bugs found by the browser tests and fixed:
  - `Field` rendered labels with no association to their controls (accessibility defect); now `htmlFor` + `useId`.
  - The Tasks page passed a function to a client component, which Next.js rejects at runtime; the task list crashed. Replaced with a URL template.
  - At 1280px the three-column task layout squeezed the task card to a sliver and the outcome buttons overlapped. The brief now drops below the card until 1536px and the outcome grid sizes by container.
  - Confirmation messages disappeared when the completed task left the list (page re-rendered to the empty state). Confirmations now travel in the URL (`?flash=`) and render as a notice.
  - **Stale settings after save**: the in-process settings cache lived in module scope; Next.js instantiates page and server-action bundles separately, so invalidation from the action never reached the page. The cache now lives on `globalThis`, the same fix Prisma clients use. The Twenty client cache was moved for the same reason.
  - Keyboard `D` on a multi-module step opened the overflow menu instead of completing the first open module.
- Process hygiene: the launcher now spawns Node directly (no shell wrapper) so stopping it reliably kills the web, worker and database; `DEV_DB_DIR` lets tests use an isolated database directory.

## Dummy data, pods that follow Twenty, instant sync (round 3)

- **One dummy dataset for everything.** The mock workspace the app runs against (`src/lib/twenty/demo-fixtures.ts`) is now deliberately small and obviously fake: two pods (Alisa's pod, Andrew's pod), three "Dummy Company" records, twelve "Dummy One..Twelve" people (one dnd, one whose pod value has no pod yet), one user per role, and activity in every Twenty shape. The `demo` seed profile also creates a campaign per pod and drives enrollments into every state (active, overdue, replied, bounced, finished, meeting) by replaying the dummy activity through the real ingestion pipeline. `demo-basic` seeds the same without campaigns (used by the browser tests). The larger fixture set the unit tests were written against is kept as the `test` dataset (`MOCK_DATASET=test`, set by the test setup) so the suite did not have to be rewritten.
- **Pods are keyed by Twenty's `podOwner` value and follow Twenty.** Three paths keep them aligned: (1) a person arriving (webhook, cache refresh, view import) with an unknown value creates the pod immediately, marked "discovered from Twenty", so nothing is lost; (2) `syncPodsFromTwenty` reads the `podOwner` select options from the metadata API and creates or renames pods (option label -> pod name, value stays the key), on every cache refresh, nightly, and from the "Sync pods from Twenty" button; (3) Cadence never deletes a pod on its own, so an option removed in Twenty leaves an empty pod for the admin to retire. Renaming an option's *label* in Twenty renames the pod here; changing the *value* (deleting and re-creating the option) creates a new pod and the old one empties out, because the value is what is stored on each person.
- **Admins own who uses the platform and who works which pod**; Twenty owns which pod a *person* is in. Enrollments keep the pod of the campaign they were created in, so reports stay stable if a person is moved between pods mid-sequence; the People page always shows the current pod from Twenty.
- **Instant sync, both directions.** Inbound: webhooks are processed the moment Twenty sends them; the nightly reconcile is only a safety net. Opening a person page re-reads that person from Twenty and refreshes the cache before rendering, so an edit made in the CRM seconds ago is visible without waiting for a webhook. There is no sync button to press: opening a person or an account is the refresh. Outbound: every write happens synchronously right after the database change that caused it, not on a timer.
- **What Cadence writes to Twenty, exhaustively**: (a) one activity Note on the person for every completed action, titled `[Cadence] Email 2 sent by Alisa` / `[Cadence] Call 1 made by Alisa - Left voicemail`, body with sequence, step, outcome and the FO's notes; (b) optionally a Twenty Task per open Cadence task (`Cadence: Email 1 - Dummy One`, assigned to the FO, due on the task day), updated to done or deleted when the Cadence task resolves. And (c) the contact and account fields in an Enrichment import that an admin or pod leader reviewed and applied (`email`, `phone`, `jobTitle`, `linkedinUrl`, `city`; `name`, `domain`, `industry`, `employees`, `city`, `linkedinUrl`, `aum`) - each row matched by id, email or domain, refused as a conflict if the CRM value moved since the preview, and verified against what Twenty returns. Nothing else: on its own initiative Cadence never edits person, company or opportunity fields, never sets `dnd` or `podOwner`, never touches notes or tasks it did not create. Its own opt-out and bad-data flags are local. Every write is logged in Settings > Activity log, and `CADENCE_DRY_RUN=true` turns all of them into log entries only.
- **Home for Senior FOs shows the pod's replies and meetings**, not only their own, because seniors work their juniors' tasks; the browser tests caught this.

## Visual design: matching Outreach (round 4)

Reworked from an Outreach list-view screenshot supplied by the team, as a design *system* rather than page-by-page restyling:

- **Palette and canvas.** Lavender page canvas (`#f3f4fa`), indigo primary (`brand-600 #5b5fd6`), soft-indigo pills (`brand-50/100`), `ink-*` neutrals that are warmer than Tailwind's slate, and a single `line` border colour. Content sits on white `surface` cards (18px radius, 1px border, soft double shadow). The old Tailwind slate palette was swept out of every file so nothing looks half-migrated.
- **Chrome.** A pale rail (`#fbfbfe`) with a round indigo logo, 10px-radius nav items and a soft-indigo active pill; a top bar carrying the section title, a utility icon cluster, the section's primary action and a bolt that starts the task flow. The section title lives in the top bar and each screen carries a contextual view header inside its surface, which is exactly how the reference separates "Accounts" from "Demo Acct View".
- **Table language.** 13.5px rows, muted 12px headers, hairline separators, hover tint, initials avatars (rounded square for records, circle for people), two-line identity cells, dot-prefixed status badges, and a right-sticky action column so it never clips on narrow windows.
- **New primitives** in `ui.tsx`: `Surface`, `ViewHeader`, `Toolbar`, `Avatar`, `IdentityCell`, `StatusDot`, `DotTimeline`, `RecordHeader`, plus `chip` / `chip-muted` / `btn-icon` classes. `DotTimeline` is the reference's activity sparkline: a hairline with outbound touches above and inbound replies below, positioned by time over 30 days. It appears on People rows and in the task brief.
- **Global search** (magnifier, Ctrl+K) over people, campaigns and sequences, with arrow-key selection. The help icon shows the task-flow shortcut list.
- **Fonts** stay on the system stack (Inter first if installed). No webfont download, so the app still works offline and on an air-gapped server.
- **Verification is visual, not assumed.** `pnpm screens` builds the app, seeds the dummy workspace and captures every screen to `.screens/` with Playwright; the layout problems fixed this round were all found by looking at those captures: a three-pane task layout that crushed the middle pane at 1280px, badges wrapping onto two lines, a clipped row-action column, a duplicated "start task flow" button, the template shown twice (task pane and brief), and raw audit JSON leaking into the person timeline (now formatted in plain language by `audit-format.ts`).
- **Demo data**: each pod now has an established campaign (a week old, so Overdue and mid-sequence states exist) *and* one starting today, so the Tasks screen every FO opens is never empty. Four more dummy people were added for the fresh campaigns.

## Meetings, accounts, activity, and a 1-CPU budget (round 5)

### Meetings and the analysis seam

- **What can actually be played inside the app** decided the design, rather than a promise of "plays everything". `src/lib/meetings/providers.ts` classifies a pasted link: a direct media file (`.mp4`, `.webm`, ...) plays in a `<video>` element that Cadence controls; SharePoint / OneDrive / Microsoft Stream (where Teams recordings land) and Google Drive (where Meet recordings land) allow framing, so they are embedded, with `embed=true&nav=false` added for the SharePoint player; Zoom's recording pages send `X-Frame-Options`, so they open in a new tab; Teams and Meet *join* links are not recordings at all. Each case renders with the reason on screen, so nobody is left staring at a blank frame wondering what broke.
- **Transcripts are parsed, not just displayed.** One parser handles WebVTT, SRT and plain text, including the `<v Speaker>` voice spans Teams writes, the numbered blocks SRT uses, and the `[00:01:02] Name:` lines people paste from Zoom or Otter. Consecutive cues from the same speaker are merged so the panel reads as a conversation. When Cadence owns the player, clicking a line seeks to it and the current line highlights as it plays.
- **Analysis is an interface with nothing behind it yet, on purpose.** `MeetingAnalysis` is a defined shape (outcome, key points with timestamps, next steps, open questions, risks, competitors mentioned, sentiment, talk-time share, free-form sections, model name, confidence) and `MeetingAnalyzer` is a two-method interface. The only implementation today is `LocalStatsAnalyzer`, which computes talk-time share from the transcript and nothing else. The panel says so and lists what will appear when a model is connected. Wiring an open model later means writing one class and calling `setMeetingAnalyzer`; no page, action or table changes.
- **Analysis is never triggered by a page load.** It runs from a button and stores its result, because a model call is slow and may cost money. A changed transcript clears the stored analysis rather than leaving a stale one attached.
- **A meeting is Cadence's own record, not a Twenty object.** Twenty has no recording object to sync, and inventing one would put Cadence in charge of data the CRM cannot see. Meetings link to a cached company so they appear on the account timeline, and attendees link to cached people and to Cadence users where the address matches.

### Accounts

- **An account is a Twenty company, and Cadence adds no fields of its own to it.** There was a Cadence-local relationship layer - who reports to whom, each contact's stance on the account, a free note - and it was removed. None of it could be derived from anything the CRM holds, so every value was either a guess or hand-maintained, and a hand-maintained chart is stale the first week nobody updates it.
- **The hierarchy shown is derived, not stored.** People are grouped into bands by the job titles Twenty already holds (executive, leadership, management, individual, title missing), and the panel says it is grouped from CRM job titles so nobody reads it as a reporting line. It is read-only and always current, because it is a view of the CRM rather than a copy of it.
- **One timeline per account, merged from four sources**: touches (emails, calls, LinkedIn), meetings, completed tasks and sequence state changes, all rendered in the same plain language as the person timeline and the activity feed.

### Activity

- **Two sources, one feed**: the audit log (who changed what) and touches (what was actually sent or received). Administration is excluded by design - settings changes, user and pod management, and logins - because the section answers "what is the team doing", and a settings edit is not outreach.
- **The cursor carries the last row's id, not just a timestamp.** Seeded and imported rows routinely share a timestamp; a timestamp-only cursor with `<` silently drops every other row on that second. The cursor is `<instant>|<id>`, the query is inclusive, and the page resumes after that exact row.

### Per-user views

- **Ownership means two things and both count.** An account is "mine" if I own it in Twenty *or* I work anyone in it; a relationship is "mine" if I own the person in Twenty *or* I am the FO on their enrollment. Owning an account with nobody in it still counts as an account. Home tiles, the Accounts "Mine" filter and People `owner=mine` all use the same definition.

### Home

- **The greeting uses the signed-in user's first name**, and the date-plus-counts line is gone: the counts are in the tiles below it, and repeating them in prose was noise.
- **Weeks run Sunday to Saturday in the user's own timezone**, everywhere. `weekRange` is the single implementation, so the two week boxes and the team table cannot disagree.
- **"Replies this week" means inbound email that Twenty synced** for people the signed-in user is responsible for - which is what "someone assigned to a BD replied" looks like once it reaches the CRM. It is not the same as the team table's Replies column, which counts enrollments the FO finished as replied (an answered call counts there, and it is their number to hit).
- **"Meetings booked this week" is decided by attendee domains.** A meeting counts when somebody outside our own domains attended; the domain list (`acumen-strategy.com`, `prairie-hill.com`, `glynac.ai`, `acubooth.com`) is an admin setting, and it is re-applied on read, so editing it is retroactive in both directions. The stored per-attendee flag is only a cache, used when an attendee was recorded by name with no address. Sequence-detected meetings (an opportunity in Twenty) are included alongside recorded ones.
- **Each week box shows only the latest row**, with the count on an arrow into the full list, because the point of the box is "is there something waiting", not a second inbox.
- **The utility icon cluster now appears only on Tasks.** Search, notifications and the channel shortcuts exist for working through the day; on every other section they were decoration. The help button stays everywhere (Ctrl+K still opens search from any page). Both primary buttons were removed from the chrome: the section's own action lives inside its view header, where the Outreach reference puts it.

### Running on one CPU and under 2 GB

- **Measured, not asserted.** Idle with the demo workspace: ~370 MB across web, worker and Postgres. After 200 page renders: 2.3 s of CPU in total, about 11 ms per render, and warm renders of 8-75 ms. On a 1 vCPU box that is roughly 90 renders a second of headroom.
- **A query budget is enforced by a test.** `tests/query-budget.test.ts` counts the statements each page issues, then triples the data and requires the count not to move: home 19, account detail 17, accounts list 7, tasks 6, activity 6, ownership tiles 3, unchanged at 3x the rows. That is what stops a per-row lookup creeping back in.
- **The optimisations that mattered** were structural, not micro: Home's nine per-channel counts became one indexed read bucketed in memory; the team table went from five queries per FO to four grouped queries for the whole team; the accounts list aggregates in four `groupBy`s plus one raw query for last touch; the activity feed resolves audit subjects in six batched lookups instead of one per row.
- **Prisma's default pool is the biggest footprint trap.** It is `cores * 2 + 1`, so on a developer machine a single-user app opened 22 Postgres backends (176 MB of private memory). The launcher and Compose now set `connection_limit` explicitly - 6 for the web app, 3-4 for the worker - which cut it to 8 backends and 84 MB.
- **Postgres is tuned small** in Compose (`shared_buffers=192MB`, `work_mem=8MB`, `effective_cache_size=512MB`, `jit=off`, `max_connections=40`), and both Node processes get hard heap ceilings (512 MB web, 320 MB worker). JIT off matters: on a 1-vCPU box it costs more to compile a plan than to run it.
- **The build is the memory peak, not the app.** `next build` is capped to one worker thread with a 1536 MB heap, and type checking is done by `pnpm typecheck` / CI rather than inside the build, where it roughly doubles peak memory. The Dockerfile prunes to production dependencies afterwards and then asserts that what the entrypoint needs (Next, Prisma, tsx, the build id) actually survived the prune.

### Postgres 18 and Twenty 1.23

- **Postgres 18 is verified, not assumed**: the whole suite runs against an embedded PostgreSQL 18.4, and Compose pins `postgres:18-alpine`. Nothing in the schema or queries uses anything newer than PG 14 features, so 16 and 17 also work.
- **Twenty 1.23** is what the GraphQL client and the metadata introspection were written against. `pnpm verify:schema` reads the live workspace and reports any field in `twenty-schema.ts` that does not exist, before anything is written.
- **Company changes now sync instantly too.** A `company.*` webhook updates the account cache immediately (name, owner, industry, size, city, LinkedIn), so renaming a firm in Twenty is reflected here at once rather than at the nightly refresh; deletion tombstones the account instead of dropping its history.

### What the tests found this round

Every item here was a real defect caught by a new test or by reading the captured screens, not a hypothetical:

- The generated migration for this round had Prisma's `package.json#prisma is deprecated` warning captured at the top of the SQL file, because it was produced by redirecting `migrate diff` to a file. Every fresh deploy would have failed on `syntax error at or near "warn"`.
- The transcript parser dropped the speaker for every WebVTT cue: the pattern required a `Name:` prefix even when a `<v Name>` span was present, so nothing merged and talk-time was all "Unknown". Single-letter speaker labels were also rejected.
- `buildOrgTree` detached whole branches on any cycle (walking up from the node itself, so anyone below a loop lost their parent), and left a person with a dangling manager as a lone root instead of listing them as unplaced.
- `display: contents` on the fieldset inside `ActionForm` silently cancelled every `space-y-*` on the form, because the fieldset was the form's only child. Every settings form was rendering with no gaps between fields.
- Re-checking attendee externality with `stored || computed` made the domain setting retroactive in one direction only: adding a domain could never *remove* a meeting from the count.
- Initials for a name like "Company B - discovery (scheduled)" came out as "D(" because punctuation counted as a word.
- The relationship editor's labels were not associated with their controls.

## Home and the task screen, reworked (round 6)

### Home

- **The two "this week" boxes are gone.** They repeated what the team board already reports and what the Meetings section lists, and on a screen whose job is "what do I do now" a second inbox is a distraction. The `/replies` page existed only to serve one of those boxes' arrows, so it went with them, along with `repliesThisWeek` and `meetingsThisWeek`: an unreachable page and two unused queries are worse than none. The domain-based definition of a booked meeting still lives in the Meetings section and its "This week" filter.
- **The team table became a board.** A grid of six raw numbers per person could not be read at a glance. Each row now puts the work owed on the left (due today, overdue, with a dash rather than a zero so the eye skips what is fine), a bar for what has actually been finished this week, and the outcomes on the right. The bar is scaled to the busiest person in the pod, because the only useful comparison when scanning for who needs help is against each other, not against a target nobody set. Columns have explicit widths so the figures stay in a block and the name column absorbs the slack, and a total row closes it off.

### The task screen

- **The overdue banner is gone.** It repeated a number the Overdue tab already carries and pushed the work down the page every time anything was late.
- **One row of controls, one panel slot.** Done, Skip, Snooze, Twenty, More, then Previous and Next. Every panel (call outcome, skip reason, snooze date, the overflow) opens in the same place beneath that row, so opening one never moves the others. More is a fixed-width button that reads "Less" while its panel is open: same button, same position, and a test asserts the position does not move.
- **The shortcut list under the buttons is gone.** Nine key hints in permanent 11px grey text taught nobody anything; the shortcuts still work and the help button still lists them.
- **"Finished (Replied)", "Finished (No reply)", Pause and Remove became one question.** Four buttons whose names described their internal effect are now "End the sequence" with a reason: they replied, ran its course, not interested, asked not to be contacted, wrong details, another reason. The first two finish the enrollment (a reply is credited to the person and the FO), the rest exit it with that reason. Each choice explains itself under the dropdown. **Pause was removed outright** from the task screen: an FO working today's list has no use for "suspend this whole sequence and come back to it", and it is still available where it belongs, on the person and the campaign.
- **"Move to step" is one control.** A select and a button that looked like two unrelated things are now a single bordered group, the button joined to the select, focus ring around the pair. Its confirmation says "Moved to step 3." and nothing else; the trailing "2 tasks due now" was noise about the engine's bookkeeping.
- **Confirmations are a toast, not a banner.** The message appears pinned to the bottom centre where the eye already is after clicking, and takes itself away after a few seconds. It still travels in the URL so it survives the navigation to the next task, and dismissing removes it from the URL so a reload does not resurrect it.
- **The template is editable where it is shown.** The step's subject and body are now fields, not a grey read-only block: an FO reads the person's history on the right and personalises the copy before sending it from their own mailbox. Edits are kept per task in that browser, so switching tasks or reloading does not lose them, "Reset" puts the template back, and Copy copies what is on screen rather than the original. Nothing is written to Twenty from here, and Cadence still sends nothing.
- **"Approaching" and the other invented stages are off the panel.** A label Cadence guessed from its own state was being shown next to the CRM record it was guessing from. What replaced it is what the CRM actually holds: the tags on the person, in their own section, plus the flags that carry consequences (do not contact, opted out, bad email, bad phone).
- **One history, not three lists.** Touches, the emails Twenty synced, the notes people wrote in Twenty, and the sequence's own events are merged onto one clock, newest first, with inbound marked. An email that Cadence recorded as a touch and Twenty also returns in full is shown once. The history sits above the sequence mechanics, because it is what you read before writing.
- **Space is reserved for the analyzer**, bottom right, saying plainly that no model is connected and what will appear when one is. Same seam as the meeting analysis: this panel is the second consumer of it.
- **List and flow are now different screens.** They had been the same layout with the list hidden. List is for picking: a table on the left, the task and the person beside it, bulk actions across selected rows. Flow is for working through a run: no list at all, a rail across the top with one segment per task and the position in the run, larger type, and a way back to the list. Keyboard shortcuts serve flow; the table serves list.

### What the tests found this round

- The ingest suite began failing in the evening and passing in the morning. `Enrollment.createdAt` took the database's clock while the engine took the simulated `now`, and the evidence window is measured from that timestamp: with a fixture note dated the 7th and a real clock late on the 8th, the same note was a completion before about 10:00 and a plain touch after it. Enrollments now stamp the engine's clock, which is the real clock in production, and a test asserts it.
- Two Home assertions were passing for the wrong reason: `getByText('Done this week')` matched the new team-board column header, so it would have kept passing even if the old tile had come back. The check now enumerates the tiles exactly.
- The help popover could not be closed with Escape, unlike every other overlay, which is also what stopped a test from reaching the sign-out button.

## The real Twenty mapping (round 7)

Until this round the person mapping was a guess, written before anyone had seen the workspace.
A full export of Alisa's pod - 934 people, 59 columns - settled it. Three of the guesses were
wrong in ways that would have failed silently in production, and about thirty real fields were
simply absent.

### The three that were wrong

- **The owner of a relationship is `assignedTo` / `assignedToId`, not `owner` / `ownerId`.**
  Twenty has no standard owner on Person; this workspace calls it "Assigned To", and 710 of the
  934 records have one. Reading a field that does not exist returns null, so "My relationships"
  would have been empty for everybody and `assignment: OWNER` would have fallen through to the
  pod's default FO on every enrollment - with no error anywhere.
- **`dnd` is a select, not a boolean.** Its one value is `DO_NOT_DISTURB`, set on three people.
  `raw.dnd === true` is never true for a select, so do-not-contact would never have been
  honoured: those three would have been enrolled and called. The normaliser now treats any set
  value as consent withdrawn, still accepts a boolean for a workspace that has one, and keeps
  the value itself so the record can say *which* restriction applies.
- **"Where we met" is `leadSource`, a multi-select**, not an `eventSource` text field:
  `FPA_WISCONSIN_JULY_2026`, `TRUST_ALTA_LUNCHEON_JUNE_2026`, `LEADGEN`, `NIL`, 27 values in all,
  and a person can carry two. The template variable is now `{{leadSource}}` and it renders the
  humanised label, because `{{eventSource}}` would have put `FPA_WISCONSIN_JULY_2026` in front of
  a prospect. The opening email no longer claims "we met through ..." at all: for the 250 people
  whose source is `LEADGEN` that was simply untrue, and the FO can add the real context in the
  editable message.

### What the record actually holds, and where each part now goes

The workspace tracks far more than contact details, and each group answers a different question,
so each got its own place rather than being flattened into one list:

- **Ownership** - `assignedTo`, `podOwner` (upper-case values: `ALISA`, `ANDREW`, ...),
  `rotationTracking` / `rotationChangedAt` - drives "my relationships", pods, and a flag on the
  person when they have been rotated out to another pod.
- **What the CRM says to do next** - `nextAction` ("FU-2", "Follow up 2"), `nextActionDueDate`,
  `nextStep` (`EMAIL` / `LINKEDIN_MESSAGE`), `nextActionDueDatePoc`, `lastNote` - is now the
  **first** section of the person panel, above Cadence's own step. 535 of the 934 people have a
  next action written by hand in Twenty. Cadence never writes these: the pod plans in the CRM,
  and an FO about to contradict that plan should see it before they type. The due date turns red
  once it is past.
- **Classification** - `tier` (`LEVEL_1`..`LEVEL_4`), `contactType`, `listCategory`
  (`COLD_BD`, `BI_WEEKLY`, `MONTHLY`, `QUARTERLY`), `previousCadence`, `pipelineStageField`,
  `productInterest`, `primaryProduct`, `onGoingCampaigns`, `alisaCallingList`,
  `leadSource` + `leadSourceNotes` - is on the panel, on the person's Details tab, on the
  account's people table, and as filters on the People list.
- **Last touch** - `latestCallActivity`, `lastEmailActivity`, maintained by Twenty's own
  automations for 246 and 226 people respectively - joins the person's history, but only where no
  Cadence touch or synced email already covers that moment, so nothing is shown twice.
- **Recordings** - `salesCallRecordingLink`, `meetingLink`, `bookingId` - give the Meetings
  section a **"Recordings on people"** list: the people whose record carries a recording link,
  each with a one-click "Add with transcript" that pre-fills the form from the person. Cadence
  does not create a Meeting row by itself, because a meeting here carries attendees and a
  transcript that only a human can supply. Twenty's `meetingTime` is not read at all: the team
  does not use it, so nothing depends on it and a meeting is recorded the way every other one
  is - an FO adds it, or an opportunity appears.
- **Contact details** also gained `additionalNumber`, `additionalEmails` and `xLink`, and
  `createdBy` so the record can say who added the person and how (`MANUAL`, `EMAIL`, `API`,
  `CALENDAR`).

Two columns of the export are deliberately not carried: `Phones / Additional Phones` (one record
in 934, and the separate `additionalNumber` field is what the team actually uses) and
`Created by / Context`, which holds only the mailbox provider. Everything else in the export has
a home.

### The invented stage is gone

The People list used to show a stage Cadence guessed from its own state - Cold, Approaching,
Unresponsive - next to the CRM record it was guessing from. The panel lost it last round; the
list has lost it now. What replaced it is `crmStanding`: the CRM's own pipeline stage if it has
one, otherwise the contact type, otherwise the list category, with do-not-contact first. Beside
it sits the tier, the expected touch frequency, and anything wrong with the contact details.
What Cadence has *done* with the person - which sequence, which step, replied or not - is a
separate column, because it answers a separate question. The sequence filters stayed, relabelled
as sequence state rather than "stage", and the list gained real filters on tier, contact type and
cadence.

### Values are values; labels are labels

Twenty stores options as constants and keeps the human label in field metadata that Cadence only
sees when it introspects. Printing `AY_PHH_POST_WEBINAR` on screen makes the whole app read like
a database dump, so `twenty/labels.ts` turns a value into something readable: acronyms the team
uses stay upper-case (PHH, FPA, WM, CE, NIL), a run-together trailing year is split off
(`FUTUREPROOF_MAR2026` -> "Futureproof Mar 2026"), and the handful the general rule mangles are
listed outright (`CLIENT_S_CLIENT` -> "Client's client", `LEVEL_2` -> "Tier 2", `COLD_BD` ->
"Cold BD"). Free text passes through untouched. Two tests hold the line: every option the mapping
knows produces a non-empty label, and no text node matching `/^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/`
appears on the People list, the person panel or the person record.

Pod names follow the same rule. A pod discovered from a value Twenty has no label for used to be
called `KARSON`; it is now called "Karson", and the label still wins when the metadata has one.

### Tags carry meaning, so they are read rather than duplicated

The team encodes consent and data quality in tags: `DNC`, `MISSING_EMAIL`, `MISSING_PHONE`,
`ENRICHMENT_REQUIRED`. Cadence already had its own `badEmail` / `badPhone` flags, set by a bounce
or a wrong-number call. Rather than asking anyone to keep two sets in step, the person's tags are
read for the same meaning and the two are merged on display, with Cadence's flags still local and
never written back. Consent is shown once - the standing badge already leads with "Do not
contact", so repeating it in the warnings line was noise.

### What this cost

- `PersonCache` gained 29 columns and three indexes (`tier`, `listCategory`,
  `nextActionDueDate`), and the migration stamps every cached person as stale so the next sync refills
  them. `eventSource` and `statusOfMeeting` are dropped.
- The task panel went from 18 queries to 20: one for the pod's name, one for the owner's. Both
  are single lookups, and the query-budget test still holds every page under 30 whatever the row
  count.
- The GraphQL person selection went from 17 fields to 43. All of the new ones are optional, and
  the client already trims a field the workspace does not have out of its selection set, so a
  workspace with only some of them works and `verify:schema` says which are missing. It now also
  prints each select's option values against the ones the mapping expects, which is how a renamed
  option gets caught before an FO sees an empty filter.

### What the tests found this round

- `rawFromPerson` re-expressed a normalised person in Twenty's field shapes, and once `dnd` became
  a select it emitted `null` for a person whose `dnd` was true but whose `dndReason` was unset -
  which is exactly what a fixture or a test that writes `{ dnd: true }` produces. The record then
  read back as *not* do-not-contact, and the dnd-exit test failed. It now emits the default select
  value in that case, so the round trip is faithful either way.
- The phone numbers in the export carry a zero-width joiner inside the calling code (`"‍+1"`).
  Passed through, every phone in the app grows an invisible character and `tel:` links break. The
  calling code is now stripped to digits and `+`.
- A date field can arrive as `2026-08-31` or as `2026-08-31T00:00:00.000Z` depending on how it was
  written; both now yield the same local date, so due dates never shift by a timezone.
- The new "Booked in Twenty" table made `page.locator('table')` ambiguous in an older Meetings
  test, which is the kind of failure worth having: the assertion was too loose to say which table
  it meant.

## Writing to Twenty when Twenty is down

- **Every write Cadence makes to Twenty is a `TwentyWrite` row; one that fails stays as `FAILED` with its exact payload.** The worker replays failed rows once their backoff has passed (a minute, doubling, never more than six hours apart) and Settings > Activity log lists them with "Retry now" and "Retry all now". A note or mirrored task that finally lands stores its Twenty id on the Cadence task exactly as the first attempt would have, so an outage delays the CRM record but does not lose it.
- **A production deployment refuses unsigned webhooks.** With neither `TWENTY_WEBHOOK_SECRET` nor `CADENCE_WEBHOOK_TOKEN` set, the endpoint answers 401 unless `CADENCE_WEBHOOK_OPEN=1` says that is intended - the same fail-loud rule as mock mode.

## Roles, scope and the people list (round 8)

- **Pod Manager is a Sales Leader for one pod; Biz Ops is a reader.** Both were asked for as "full
  writes except admin" and "full view except admin". Writes stay pod-scoped (canManagePod), so a Pod
  Manager approves and runs campaigns in their own pods only. Biz Ops is the first role that reads
  every pod without writing to any, which is why the scope helpers now ask `canSeeAllPods` and the
  write gates still ask `isAdmin`: reading is not the same test as being an admin.
- **Pods are mandatory for the roles that do sales work.** An FO or leader without a pod sees an empty
  workspace and an unexplained one; the form refuses to create the situation.
- **Team members are not contacts.** Twenty holds colleagues as people (the mailbox sync creates
  them). They are excluded from People, search, the attendee picker and enrichment by login email
  and by the workspace's own domains, in one place (`people-scope.ts`).
- **Sections open on the reader's pod.** A junior also opens on their own name. "All" is an explicit
  choice, kept in the URL as an empty value, so it survives the next click; an absent parameter means
  the default. One helper (`default-filters.ts`) decides, every section reads it.

## Nurture, tokens, delegation (round 8)

- **A repeating sequence is a new enrollment per round, not a rewound one.** Rewinding would have
  meant a `cycle` on every task and every grouping in the app. A finished round is COMPLETED and
  keeps its history; the next round is a fresh enrollment (cycle n+1) starting N working days after
  the last step, under the same campaign and FO. Every exit still ends the loop: reply, meeting,
  opt-out, removal, campaign stop.
- **Tokens are filled at task creation, with fallbacks.** The earlier rule (no variables at all) was
  there to stop "Hi ," reaching a prospect. Tokens with fallbacks ("there", "your firm") keep that
  guarantee and give the author back the convenience; the task stores the resolved copy, so nothing
  downstream knows tokens exist.
- **Delegation is one touchpoint, not the enrollment.** "Please do this one for me" is the common case
  and reassigning the whole enrollment already existed. The mirrored Twenty task is closed and
  re-created for the new owner rather than edited, because Twenty's task assignee is not a field
  Cadence writes.
- **Enrolling another pod's person is refused by name.** Pods follow Twenty; moving a person is a
  change to make there.

## Sync that says how it is doing (round 8)

- **One bad record no longer stops the sync.** The live workspace showed a handful of contacts and
  three accounts because the first refresh aborted on one record and nobody could see why. Each
  record is cached on its own; failures are counted and shown in Settings > Twenty with the first
  reason, beside a Sync now button.
- **Deletions are fetched on purpose.** Twenty does not bump `updatedAt` on a soft delete, so an
  update scan never saw them. Reconcile and refresh also ask for what was deleted since the
  watermark.
- **Transcripts keep the dialogue only.** A JSON export carries ids, confidences and offsets; the
  parser reduces any array-of-utterances shape to who said what, when, and merges a speaker's
  consecutive lines. Whole-number offsets with any at 1000 or more are milliseconds.

## sanitize-html is pinned below the latest release (11 September 2026)

- **`sanitize-html` stays at 2.17.5, and the reason is upstream packaging, not neglect.** 2.17.6 and
  2.17.7 both require `htmlparser2` v12, which ships ESM only, while `sanitize-html`'s own build is
  CommonJS; Node refuses the combination outright (`require() of ES Module`), so those releases do
  not load here at all. Inlining the package for Vitest does not help - the `require` happens inside
  `sanitize-html` itself. Upgrading will be possible when upstream ships an ESM build or drops back
  to a CJS-compatible parser.
- **The two advisories patched after 2.17.5 are not reachable through this configuration**, and that
  is asserted rather than assumed. `tests/rich-text-security.test.ts` throws the payloads from all
  three advisories at `cleanRichText`: the `</textarea/>` allow-list bypass (GHSA-jxwj-j7wr-gfrw)
  and the SVG SMIL scheme bypass (GHSA-g8qq-57p8-ggw5) both need tags this allow-list has never
  contained (`textarea`, `svg`, `animate`), and the attribute-carried `javascript:` URIs
  (GHSA-vccv-cmxp-4j9h) are patched in 2.17.5 anyway.
- **The test is the guard.** It fails if anyone widens `allowedTags` or `allowedAttributes` far
  enough to make those bypasses reachable, which is the condition under which the pin would stop
  being safe. `pnpm audit` will keep reporting the two advisories; the test says what they mean here.

## A sync that fails in one place keeps going everywhere else (11 September 2026)

- **The live workspace showed a handful of contacts and three accounts, and the code explains
  how.** The continuous pass was all-or-nothing: any listing that threw, and even a single CRM
  event that needed review, threw out of the pass, the watermark never moved, and the next minute
  reran the full refresh and failed at the same spot. Nothing after the failing stage ever ran.
  Each stage (people, companies, deletions, notes, messages, opportunities, tasks, members) is now
  guarded on its own; the watermark moves when people were listed; every stage that did not finish
  is stored and shown in Settings > Twenty with Twenty's own error. Events needing review are a
  count, not a failure.
- **Pages are sixty records, because that is what Twenty serves.** The client asked for a hundred.
  A 429 (Twenty allows 100 requests a minute) is waited out for the time Twenty asks and retried.
- **The cache is checked against the source, not trusted.** Twenty's `totalCount` for people and
  companies sits next to the cached counts in Settings, with the shortfall in red, and
  `pnpm sync:diagnose` prints the same plus the first page of each listing with its error.
- **A full pass is authoritative about deletions.** Once a day the cache is rebuilt from a complete
  listing; anything cached that the listing did not return was deleted or merged in Twenty and is
  marked deleted here. A change scan never does this, because it has not seen everyone.

## What a role can read, checked on the live workspace (12 September 2026)

- **Meetings are visible to the whole team.** They were pod-scoped like people and accounts, so a
  meeting an admin added against Acubooth or PHH - the team's own companies, with no CRM contact in
  anyone's pod - was visible to nobody but admins. The owner's rule is that the meetings library is
  the team's; editing and deleting stay with `mayManageMeeting`.
- **A junior FO reads their pod.** The directory showed a junior only the people assigned to them
  in Twenty (174 of the pod's 936), which read as missing data. Reading the pod is not the same as
  working it: the task list and every write still keep a junior to their own work.

## Everyone reads every pod; the pod is where a section opens (12 September 2026)

- **Reading is universal.** The owner's rule, given after the walk as a junior FO: every role sees
  all the data. An FO in Alisa's pod opens each section with Alisa's pod and their own name already
  selected, and may clear both. The earlier pod boundary on People, Accounts, Tasks, Activity,
  Reports and Campaigns was a guess at what the team wanted, and it read as missing data.
- **Writing is still pod-scoped.** Who may enrol, approve, edit a sequence, act on a task, apply an
  enrichment or edit a meeting is decided by `canManagePod`, `canActOnTask` and friends, none of
  which changed. Reports stay with pod leaders, Biz Ops and admins; Settings with admins.

## Where a Suspense boundary may go (12 September 2026)

- **Around a page's content, inside the page.** That is where the hydration seam between the
  layout and a large streamed page needs a boundary (the intermittent React 418 on Activity), and
  it changes nothing about navigation. Activity and Home carry one; any page that grows past a few
  hundred nodes should take the same wrapper.
- **Never around the layout's `children`, and no `loading.tsx` in `(app)`.** Both put the router's
  lazy segment fetch under a boundary, and in Next 15.5 that hangs client navigation once a
  prefetch has completed: the segment fetch is aborted and the URL never changes. Measured, not
  inferred: 9 hangs in 10 clicks with either, 0 in 10 without or with the per-page boundary.
- **The clock a client component renders with comes from the server.** `DotTimeline` computed its
  window from `Date.now()` on each side; a touch at the edge rendered on one side only. Pass `now`.

## Blocking an account hides it; it never deletes anything (14 September 2026)

An admin can take a firm out of Cadence from its account page or from Settings > Blocked accounts.
What that means, exactly:

- **Gone from the prospect surfaces.** The account leaves Accounts; its people leave People,
  global search, enrichment and campaign audiences; enrollment refuses them with their own reason
  ("Account blocked in Cadence") rather than the internal-organisation one. The filter lives in
  `blockedCompanyIds()` and joins the existing team/own-organisation exclusions in
  `externalPeopleWhere()`, so every surface that already respected those respects this one.
- **Sequences its people are in end.** Blocking atomically exits every active or paused enrollment there with reason
  `account_blocked`, which cancels the open tasks
  through the normal path and mirrors the cancellation to Twenty. Without this an FO would keep
  tasks for a firm the business had taken off the table.
- **Nothing is deleted; CRM people and companies are unchanged.** The CompanyCache and PersonCache rows
  stay, so inbound mailbox and note activity still matches those people and the history is intact.
  Unblocking restores the account and its people immediately; a sequence that ended stays ended,
  because re-starting outreach is a decision somebody makes, not a side effect of unblocking.
- **Only an admin sees it.** The blocked account's own page stays reachable for an admin, with the
  reason and who blocked it, and returns a 404 for everyone else. Blocking is administration, so
  it is kept out of the Activity feed like settings, users and pods, and lands in the audit log.


## Step offsets are calendar days that roll off the weekend (18 September 2026)

"Email three days after the call" means three days, Saturday and Sunday included. A step that
lands on a day nobody works moves forward to the next working day, so no touch is due on a
weekend and no wait is silently stretched by the shape of the week. `plannedDateForStep` is one
line now: start + (day − 1) + shift, rolled. The default plan's days were rewritten from business
days to the calendar days that put them on the same dates (1, 3, 8, 11, 16, 22, 26, 31), and every
stored plan was converted the same way by the `calendar_day_offsets` migration: business day *d*
becomes *d + 2·⌊(d−1)/5⌋*. A plan also carries how many days it spans (`durationDays`, required for
new plans); no step may fall after it, and the campaign planner will read it.

## Two kinds of company are not prospects (18 September 2026)

Vendors and platforms - Microsoft, Google, OpenAI, Anthropic and the rest of the default list in
Settings > Blocked accounts > Rules - are blocked as accounts by a rule that runs after every sync
pass, with their people, exactly as an admin's block does. An admin who unblocks one adds it to the
rule's exceptions. Free-mail domains - gmail.com and the like - are a different thing: Twenty
creates a company from every email domain it sees, so "gmail.com" arrives as a firm with thousands
of people. That firm is not an account and is hidden from Accounts and enrichment, but its people
stay in People with no account, because a prospect writing from a personal address is still a
prospect. Both lists are editable; neither deletes or writes anything in Twenty.

## A record page never waits for Twenty and never shows its errors (18 September 2026)

Opening a person or account used to re-read the record from Twenty before rendering, and when the
gateway failed the page said so in a banner with the raw response. Now the page renders from the
cache at once; a streamed `RecordSync` re-reads the record after the paint and refreshes the page
in place only if the record moved. Failures are counted in `live-read.ts`: three inside five
minutes pause live reads for five minutes, and Settings > Twenty shows the count and the pause,
beside how many webhook events arrived in the last day - the number that says whether the instant
path is working at all.

## "My people" means live work, everywhere (18 September 2026)

One rule, `foPeopleWhere`, decides who an FO is responsible for: owned in Twenty, or in a running
sequence with them. Finished sequences do not count; neither do colleagues, our own organisations
or blocked accounts. The Home tiles, the People and Accounts FO filters and every count between
them are built on it, and a test holds them to one number. The tiles used to count any enrollment
ever and every cached person, which is how Home read 246 while People read 245.

## A campaign runs between two dates, and its size follows from them (18 September 2026)

The owner's problem: start twenty people a day and by the third day each FO is doing twenty first
steps plus the second steps of the first day's twenty, and so on; near the end nobody has room to
start, and whoever started late cannot finish. So a campaign now has an end date, and a planner
(`src/lib/engine/capacity.ts`) works backwards from it. The last day anyone may start is the last
day from which the whole plan still finishes by the end date. Between the start and that day each
FO starts a fixed number of people per working day - the largest number whose worst day, with
every step of every start simulated onto their calendar on top of the work they already hold,
still fits their daily cap. Capacity is that rate times the starting days, summed over the pod.
It is simulated rather than divided because weekends stack: with cap 40 and a four-touch plan the
naive answer is ten a day, but from a Monday start day 14 is a Sunday and from Wednesday to Friday
day 4 is the weekend, and all of it rolls onto Monday - seven starts' worth of touches on one day.
Five a day fits; six does not. The planner says five.

The form shows the number live and turns red with the two ways out - the end date that would take
everyone, or the trim - and creation is refused past capacity. Launch paces starts by the planner's
per-FO rate and refuses anyone whose start would fall after the last start day (`no_room`). At the
end date, people mid-sequence finish by default and the campaign shows how many ran over; a
campaign marked to stop hard ends what is left through the same exit path as a stop. Campaigns are
listed as Upcoming, Active and Finished because they are three different things.

## Membership is one idea before and after launch (18 September 2026)

An upcoming campaign holds its people as ids; a running one holds enrollments. Every page that
says which campaign a person is in reads both through `campaign-membership.ts`, so a campaign shows
on its people, its accounts and the week's Tasks from the moment it is created. People can be added
to an upcoming or active campaign from the People list or a person's page, within capacity, and
taken out again; taking someone out of a running campaign ends their sequence with reason
`removed` and cancels their open touches. The People list names the campaign and the sequence in
two columns, with the step the person is on; nothing there is a bare number.

## Calls open the dialpad, and the dialpad is a setting (18 September 2026)

A phone number on a task or a person is a link. Where it goes is `clickToCallUrl` in Settings, a
template with `{phone}` in it, defaulting to the team's dialpad
(`https://h00ks.acm.acumen-strategy.com/admin/dialpad?number={phone}`); a workspace that wants the
device's own dialer sets it to `tel:{phone}`. Cadence never dials itself and never assumes a
softphone is installed; it hands the number to whatever the setting names.

## A meeting is added from its link (18 September 2026)

Pasting a recording link fills the meeting: the direct media URL is resolved at save time
(Drive, Dropbox, OneDrive and Loom share pages become the file they point at), the date in the
link or the page title is proposed, and the speakers in the transcript are offered as attendees.
The transcript is normalised once (speaker carried across continuation lines, unattributed lines
kept as such) so the reader and the analysis see the same text. The list shows no analysis
column: analysis belongs on the meeting page, where it can be read.

## A report is a picture first, a table second, and one file to send on (18 September 2026)

Reports open on the picture leadership reads: four headline numbers with their movement against
the period before and a day-by-day sparkline, the funnel from enrolled to meeting, touches by
channel in the fixed channel order and colours, the leaderboard, when the work happens by weekday,
the campaigns running and how far along they are, and pods against the previous period. The
table view is the same numbers as roll-ups. "Export report" renders the same document to one
self-contained HTML file with its styles inside and no scripts, so it opens anywhere, prints to
PDF and can be forwarded. Charts follow the data-viz method: one measure one hue, a validated
categorical palette in fixed order, values in ink never in the series colour, a table beside every
chart, and every number live from the same queries the page uses.

## Enrichment is work, not a report (18 September 2026)

One definition of "missing" (`enrichment-work.ts`) feeds the queue, the scorecard and the marks.
The queue filters on facts about the record - pod, FO, tier, contact type, product, account,
Twenty tag, whether the person is in a campaign, the kind of gap and its priority - in one row,
and sorts by name, account, number of gaps or last sync. "By account" folds it under the firm so a
whole account goes to research in one file. The scorecard is completeness per field for everyone,
each pod and each FO, beside a nightly snapshot from about a week before, so trend shows; the
first look of a day writes the snapshot if the worker has not.

A selection can be exported exactly (ids in the file, chosen gap fields only), handed to a person
("assign research to", shown on the gap) or marked "not found". A mark is a Cadence-side note on a
field of a record; it lives only while the field is empty. The moment the cache carries a value
the gap is gone and the mark with it, so a field that empties again comes straight back into the
queue - "not found" never hides a real gap for good. Marks are made by admins and pod leaders
inside their pods; reading stays universal.

Suggestions are facts, not guesses: an unlinked person whose email host matches an account's
website is shown that account. Free-mail hosts are never accounts (see "Two kinds of company").
An import remembers the mapping last used for a file with the same columns, matched by the
normalised header set, and says which import it came from.

## "Planned" touches are what people owe, not what has been generated (18 September 2026)

Tasks are created step by step as a sequence runs, so counting task rows undersold every
campaign ("0 of 4" for two people on an eight-step plan). A campaign's planned touches are:
every action of the sequence for each person live in it; for each person who has finished,
the touches generated before they finished (done or skipped); for each person on an upcoming
campaign's list, the whole sequence. The list, the campaign page and the report read the same
figure (`touchesPerPerson` in `campaigns-query.ts`).

## One person, one upcoming campaign (18 September 2026)

Somebody on the list of a scheduled or approval-pending campaign is refused by any other with
reason `scheduled_elsewhere` ("Already in an upcoming campaign"), the way somebody live is
refused as already in a sequence. Before this, whichever campaign launched second skipped them
silently. Once a campaign has launched, its people are its enrollments: the People filter for a
launched campaign reads enrollments, not the list it launched from, so somebody skipped at launch
is not shown as "in" it. An FO's campaign filter includes upcoming campaigns that hold anyone the
FO owns, since nothing is enrolled yet. The account page's stat is "In a campaign", counted the
same way as the Accounts list column: live enrollments plus a place in an upcoming campaign.

## Cadence registers its own webhook in Twenty (18 September 2026)

The hosted build had received no webhook in 24 hours: nothing in Twenty pointed at it, so every
change arrived on the minute-by-minute pass instead of at once. Rather than hand somebody a URL
and a secret to type into Twenty, Settings > Twenty carries "Register webhook in Twenty": Cadence
creates the webhook itself through Twenty's API - every operation on every object, posted to this
deployment's `/api/webhooks/twenty`, signed with the secret the server already holds. Pressing it
twice reports the existing webhook rather than making another. Twenty's webhook resource has had
two shapes across versions (`operations: ["*.*"]`, earlier a single `operation`); the client tries
the newer and falls back, so the one button works against either.

## Note text reads as text (18 September 2026)

Twenty's markdown summary of a note can carry table syntax - call-log lines wrapped in pipes with
`| --- |` separator rows - and runs of blank lines. Wherever Cadence shows a note body it goes
through `presentNoteBody`: separator rows go, a row's cells become its words joined with " · ",
and blank runs collapse to one. No word is dropped and nothing is added.

## Tasks hold tasks; campaigns live under Campaigns (19 September 2026)

The strip of campaigns starting soon left Tasks and Home. A person's place in an upcoming campaign
shows on their Campaigns tab - campaign, sequence, start, end, steps - beside the enrollments that
have run, so the tab's count and its content agree.

## Most-important people (19 September 2026)

Twenty says who matters: the `MIP` tag. Cadence adds how much - one to three stars per person,
kept in Cadence and never written back - and only that person's pod, or an admin, may set them.
Nobody is starred until somebody says so. People carries an MIP toggle in its first filter row and
an MIP column where the Sequence column was; the Campaign column already said what Sequence did.

## Replies are inbound messages (19 September 2026)

Outside a campaign, "Replies" counts what came in: inbound emails, calls and LinkedIn touches,
minus automatic replies, plus calls we made that the person answered (the call's touch is
rewritten `Answered call: ...`). The rule lives once, in `reply-credit.ts`. Accounts, the account
page, the week on Home and Reports all count that way, so the column no longer reads 0 while
responses sit on the record. A reply is credited to the person's most recent enrollment - the
outreach it answers - and through it to the FO, pod, campaign and sequence; Home falls back to the
Twenty owner for someone never enrolled, Reports counts only replies to outreach. Campaign pages keep the
sequence's own outcome (replied, meeting booked) because they describe the sequence. An automatic
reply - out-of-office, undeliverable, read receipts, calendar responses, by subject - is stored as
`Auto-reply:` and leaves the sequence running.

## The workspace clock is a setting (19 September 2026)

Central Time unless an admin changes Settings > Rules > Timezone. Every place that used the
constant reads the setting through the settings cache; client components receive it as a prop.
Everyone reads and works in the workspace clock; a person's own zone is not used.

## Meetings: who booked it, a link only when there is one (19 September 2026)

"Booked by" is a required FO on every meeting, editable afterwards and a filter on the list. A
recording link is optional: without one the meeting page shows no recording surface and no
platform. The Analysis column says Ready only when a model produced the analysis; talk time comes
from the transcript whenever there is one.

## Campaign membership and Sync now for every role (19 September 2026)

Everyone can select people in People. "Add to campaign" is disabled when everyone chosen is
already in one; "Remove from campaign" is red and asks once per campaign. "Sync now" shows for
every role; its toast slides in from the right.

## Enrichment: three views (19 September 2026)

People, Accounts, Scorecard. The priority filter and the open/not-found switch are gone; the
not-found list is reached from the footer's count, and "Open gaps" leads back. Address replaces
Industry for accounts. The scorecard has People and Accounts sections, each with Everyone, By pod
and By FO, and a group's record count opens that group's queue.

## Record pages wear their colour (19 September 2026)

A person or account header takes its band, its avatar fill and an ornament - one of six motifs,
sized by the record's own hash - from the record's accent. Deterministic: the same record looks
the same on every visit, to everyone.

## Campaign creation without hints (19 September 2026)

The "?" icons and the "last start" marker and legend are gone. One active campaign per person is
already enforced by the database (a partial unique index on Enrollment for ACTIVE and PAUSED);
several sequences per campaign, the per-FO daily starts, the step cap and FO selection are the
subject of the proposal that goes with this round, and wait for that discussion.

## The campaign studio plans itself (23 September 2026)

The owner tried Alyssa and Avani, 23-30 September, 20 new people a day, Clients + MIP + Tier 1 in
Alisa's pod, and got "Some selected people are unavailable, blocked, opted out, or outside this
pod" with nobody named, and no draft to show. Walked on the hosted app: 109 selected; one was Do
not contact (the picker let her be ticked), three were owned by people on no pod (Nicolas
Fernandez, Alisa Kolodizner), and behind those, the window has six working days while Alyssa
owns about 88 of the audience and Avani 17 - at 20 a day no single outreach length covers every
working day for both. Each of the three would have stopped the campaign in turn.

The studio now fits the plan instead of refusing it: the unreachable are left out by name and
reason, paces move (down freely, up to 1.5 times the request), an unedited outreach is reshaped,
and only as a last resort the lowest-priority people or an FO who cannot fill the window are left
out, with verified ways to keep everyone offered beside the plan. Dates never move. The rules in
the campaign model are unchanged; see "How the studio fits a plan" there. Drafts save themselves.
The picker gained a Priority filter, so "Clients, MIP and Tier 1" is one selection.

## Lowest pace, and People never waits on Outreach (24 September 2026)

The owner: no strict 1.5x limit - "what's the lower no: of new people a day for all FOs, that would
make this work", robustly; step 02's touchpoints and spacing are worked out from what is possible,
and step 01 must not get stuck because of 02. The fitter now plans everyone reachable, keeps each
FO's request when it works (balanced), and otherwise takes the lowest pace that works, up to 500.
An unedited outreach is built to those paces; a very small FO gets an outreach group of their own
rather than raising everyone else's pace. An edited outreach is never changed: step 02 explains, once
per reason with every FO named, and offers verified fixes including Let the studio set the outreach.
The rich-text editor no longer reports its own initial content as an edit (it had been marking the
outreach edited the moment step 02 opened, which stopped it adapting to later date changes).

## Plain words, the studio as the recommended fix, a real calendar (24 September 2026)

The owner: "Let the studio set the outreach" leaves the outreach sidebar and gets a view of its own
in Adjust this plan, "since it's like the studio doing the work for you"; everything the system
writes back is in plain language ("Alyssa and Avani: no arrangement of this outreach covers every
working day" and "Wait 1 day before step 2" were not clear even to the person who built it); step 03
is a real Monday-to-Sunday calendar that copes with 31-day months; "Every working day covered" goes,
since step 03 only opens when that is true; and a batch clicked and closed no longer leaves the
others dimmed. The panel now names the problem, says the rule it breaks, offers the studio's outreach
first with what it would send, then the small fixes, each checked; any applied fix has Undo. The
calendar pages month by month and shows whole weeks; the dimming was replaced by a hover outline that
cannot outlive the pointer.

## A bigger calendar, one Reports page, and enrichment that comes back in (24 September 2026)

The owner found the calendar underwhelming and smaller than before, asked for a dotted background
inside it and for no green stripe on the left of anything ("it screams AI slop"), reported a studio
dropdown that closed on its own, asked for MIP as its own switch as on People, and asked for
Enrichment and Reports to be streamlined, with anything useless removed or replaced.

- The calendar shows only the weeks a campaign runs in, in big cells: working days dotted, batch
  cards white (a first step lightly tinted), weekends plain; a short campaign is one page. Every
  left-edge stripe in the app is gone: calendar cards, email cards, the step-wait connector, the
  campaign alerts, the sidebar's active item and the selected task.
- The dropdown bug: four toolbars built their selects from a component defined inside another
  component, so each re-render replaced the element and closed an open one. They are plain calls now.
- MIP is a switch beside Priority in the studio's picker; it joins the priority groups chosen, so
  Clients, Tier 1 and MIP is still one selection.
- Reports is one page (this supersedes "a picture first, a table second"): the headline numbers with
  what they were, the nested funnel beside the campaigns running, then one breakdown in tabs - By FO
  (the FO and channel tables merged), By pod, By campaign, By channel. The leaderboard and the
  channel chart repeated that table, and the weekday heatmap described what campaign plans now
  decide, so they are gone, as is the retired By sequence view. This week and this month are
  compared with the same days a week or a month before. The exported file's styles are checked by
  a test against every class the report uses.
- Enrichment keeps its three views. Upload enriched file now sits beside Export to enrich (the
  upload page had no way in since the Imports tab went), the upload page lists earlier uploads, the
  header counts records missing something critical instead of a percentage that nice-to-have fields
  held at 0%, the scorecard is quiet where complete and opens the records missing a field from any
  shaded cell, and the identical Synced column is gone.

## Draft deletion, who changes a campaign's people, and a new FO on the start day (24 September 2026)

The owner could not delete a draft (JJJ) on the hosted site, saw the Upcoming row cut off on the
right, asked for the dots on the whole calendar rather than on each day with the canvas colour
kept, for a dropdown with All FOs as the default so the calendar works for any number of FOs, for
50 people a page on a campaign, for Any priority to go with Any tier moved to the first row, and to
see only the contacts selected (filters back to default). Then two changes to campaign core, asked
for explicitly: "I should also be able to add new FOs to a running campaign. I cannot alter
anything to existing FOs ... This can only be done on the start day", and "Only FOs who are in the
campaign can [add or remove its people] and the sales leader and pod admin of that pod. Admin of
course can do anything."

- Deleting: a draft or one waiting for approval can be deleted by the pod's leaders (Senior FO,
  Sales Leader, Pod Manager) as well as admins, if it never ran. Anything published, stopped,
  completed or run before stays admin-only, and only a stopped or completed one can go. A draft that
  never ran asks once ("Delete JJJ?"); a campaign with history still asks for its name. Deleting a
  campaign removes its own private outreach but never a library sequence: before this, a library
  sequence no other campaign used was deleted with it.
- The Upcoming row was cut off because the tabs keyed their column widths by the width itself;
  two equal widths shared a key and React kept stale columns when the tab changed.
- Calendar: one dotted field under the whole grid, day cells transparent on it, weekends and days
  outside the campaign slightly shaded, the colour unchanged. A dropdown opens on All FOs: each day
  lists its FOs as plain rows with how many people they reach, in the dropdown's order every day so a
  row belongs to one FO; up to eight all show, a bigger team shows seven and "+N more FOs". Choosing
  one opens that FO's calendar with its batch cards. With more than four FOs the studio's pace line
  is a range ("1–5 across 7 FOs") that opens to each FO's pace.
- A campaign's page lists people 50 at a time, with search, whatever its state; the studio's people
  list is 50 a page too. Counts at the top are read from the database, not by loading every
  enrollment. Before launch the page shows no empty stats; the follow-up form waits until someone
  has finished their outreach.
- Picker: no Priority filter; Tier sits in the first row next to MIP. "N selected" shows only the
  people selected, with every filter and the search back to default; unticking one there takes them
  out, and clearing the selection returns to everyone.
- Who changes a campaign's people from People: the FOs on it (its plan's team and anyone running
  one of its enrollments), its pod's Sales Leader and Pod Manager, and admins. A Senior FO of the pod
  who is not on it cannot, nor can Biz Ops. A campaign made before the studio has no team of its
  own until it runs, so its pod's FOs keep the rule they had; once it runs, its FOs are the ones
  running it. Remove on People is offered only for campaigns the user may change. People offers Add and Remove only to roles that can
  ever use them, and the campaign list in Add only holds campaigns the user may change.
- A studio campaign takes people until it starts. A draft grows its audience; a scheduled one is
  planned again and published in place, and goes back to draft only when the plan no longer holds
  (or a follow-up would need an approver). Who cannot be in it is skipped, with the reason. Once it
  runs its plan is fixed: taking someone out ends their outreach, and nobody new joins from People.
- A new FO on the start day, from the campaign page, by the pod's leaders or an admin. Pick an FO of
  the pod not on it yet, a pace, and their people; the part is planned on its own under the same
  rules as every FO's (something each working day, whole journeys by the end date) and shown before
  anything is written. It uses the campaign's outreach; only when that cannot fill the FO's days and
  the studio built it does the FO get an outreach group of their own. Applying plans again inside
  one transaction under the locks publishing and launch use, and refuses if anything moved since the
  review. Existing FOs' batches, outreach, enrollments and tasks are never touched; only the new
  people are enrolled, and their first steps are on today's list at once. The option is open from
  the start date through the first working day (a campaign dated from a Saturday takes an FO on
  Monday too), not for follow-ups, and gone after that. Several FOs can join the same day, one after
  another or at once.

## Tasks close when the email or call happened, and Tasks opens without waiting on Twenty (25 September 2026)

The owner: "When I click task section, it takes few seconds. Also, the tasks are not auto closing
(done) when emailing or calling has happened (or the items in that step has happened)."

What the hosted campaign showed:
- The FOs on it (junior FOs) are copied in while the pod's managing director sends from her own
  mailbox. The engine only accepted evidence from the enrollment's FO, so those emails closed
  nothing.
- A calendar campaign opens a step only on its date. An email sent before then found no open task,
  and the step later appeared as work although the person had been emailed.
- The team's tool logs each email in Twenty as a note titled "[Email] Outbound email: <subject>".
  It is written by an integration account, so no Cadence user resolved and nothing closed.
- Mail from another of our addresses (alisa@prairie-hill.com; prairie-hill.com is an internal
  domain) was read as a reply.

The rule now:
- **Who counts.** An email or call from our side closes the step's matching activity, whoever
  made it: a Cadence user matched by member, login email or an alias that is an address, a sender
  at one of the internal domains, or a note matching the outbound email or call title (the title
  says it is ours). Unnamed evidence is not sent for review any more.
- **When it counts.** Only once the step is open, and after the step before it was done. A step
  opens on its calendar date; an email sent before then is not that step, and the step still
  arrives as work (owner, 25 September 2026: "this should stay that way" - a first version that
  kept early emails was reverted). A person enrolled by hand still counts an email sent up to the
  grace days before, as it always has. A scheduler pass closes an open step whose touch came in
  while it could not be applied (a paused campaign).
- **Counted once.** One email or call is one touch, however it reaches Cadence:
  - the synced message and the note logged for it;
  - two logs of one call;
  - the email or call behind a step already marked done, in Cadence or in Twenty.
  Records of one touch fall within six hours of each other and, for an email, share a subject. A
  next-day "Re:" is the next email. A call note never closes an email.
- **Credited to Cadence.** A step closed this way is recorded as closed by Cadence reading Twenty,
  never as whoever clicked last.
- **Never counted.** An inbound reply, a manual completion elsewhere, or anything from before the
  person joined.

Tasks:
- The task brief no longer reads Twenty's notes and emails; the panel never showed them, and CRM
  history shows them.
- Opportunities and CRM history stream in beside the task instead of holding it back.
- The sidebar shows a section opening the moment it is clicked. A route loading screen was tried
  and removed: it stalled navigation inside Tasks (Done, Task flow).
- The Activity log in Settings names each event by its note title or email subject, and says in
  words what it did ("Closed an email step", "Kept for the next step").

## The campaign on every task, a team board that shows progress, meetings from the calendar, a chime (25 September 2026)

The owner: tasks should show "the campaign name as a header for each time a task is open"; the
team table on Home was "very underwhelming ... Alyssa completed 3 people and the bar is already
full", with too much empty space, and "Up Next ... Idk what to expect there"; adding a meeting
"is very manual" and "the filling info with link thing does not work"; "I want to hear a chime
sound when I get a notification".

- **Tasks.** An open task starts with a band in the sidebar's green: the campaign (or, outside
  one, the sequence), linked, with the step ("Step 1 of 9") and the campaign's end date.
- **Home: the team this week.** The week runs Monday to Sunday. Every figure is in steps (one
  person's step of outreach), and each FO's bar is their own week: steps done this week against
  those due by Sunday, with the people reached, never a bar scaled to the busiest person. The
  board lists FOs only (anyone in a pod, or with work or results this week), those owing most
  first. Numbers are centred and larger, and the progress column takes the width.
- **Home: up next.** The next four steps in the order the Tasks flow works them (overdue oldest
  first, then today, then later), one two-line row per person and step, with the campaign, a due
  pill and the step's channels, so the card ends level with the focus card beside it. An admin or
  pod leader with no work of their own sees the team's, with whose it is.
- **Meetings from the calendar.** Twenty syncs the team's calendars and sends every event.
  - **What becomes a meeting:** an event with someone from our side and a contact from the CRM
    on it. It carries the title, time, length, join link, account and attendees.
  - **Who booked it:** the organiser if they carry outreach, else the first FO on the invite.
  - **Changes:** a reschedule or a new guest updates the same meeting. A recording, notes, a
    transcript or products put on it by hand are never overwritten.
  - **Cancellations:** a cancelled or deleted event takes its meeting away, unless someone has
    worked on it.
  - **Duplicates:** a meeting already added by hand at the same time, with the same link or
    title, is linked rather than duplicated.
  - **When it reads:** webhooks, the regular sync, once the first time (the last month and the
    next two), and nightly by date.
- **Fill from link.** A pasted join link finds its event on the calendars and fills everything
  from it. A link for a meeting Cadence already has within six hours says so and links to it, and
  takes back what an earlier link filled (never what was typed); a personal room's other meetings
  are other meetings. The search keeps a Teams id's underscore and treats Zoom's regional hosts as
  one. Otherwise the page is read, but a sign-in page's title is never taken for the meeting's.
- **Chime.** It existed but was silent: each chime made a new audio player outside a click, which
  browsers mute. Now one player is unlocked on the first click or key and reused, the bell checks
  its own count every 20 seconds (dialog open or not, tab in view or not), and the chime is three
  soft bell notes.


## Snooze on every step, meetings that wait for approval, next actions outside campaigns (25 September 2026)

The owner: "Snooze is not working either. Please test all buttons especially in the tasks
section"; the campaign name "can't show full text"; meetings "should not add anything from the
past and it should only add something once it is approved"; Settings and Reports slow; the
calendar's dots on the wrong cells; a new end reason; and next actions, "recurring ... or not",
"tied into the next action due date in CRM", from a person's page and in bulk from People,
"nothing to do with any campaigns".

- **Snooze.** It was switched off on purpose for every step of a campaign calendar, which is most
  of the live work, so the button was grey. A step now snoozes wherever it is; the calendar keeps
  every other date, and a step cannot be snoozed past its campaign's end. Done, Skip, Log call and
  Snooze all answer at once and send their Twenty writes after the answer.
- **Campaign band on a task.** The name has the whole second row; Step and Ends are small pills in
  the top-right corner.
- **Meetings from the calendars wait for approval.** Nothing from the past is imported. A new one
  is "To approve" on the Meetings page, for an admin or the Pod Manager or Sales Leader of its pod
  (the FO who booked it is in the pod, or a contact on it belongs to it). Approved, it joins the
  meetings; removed, it is kept as removed so the calendar never brings it back. The same pod
  manager can remove it after approving. What the first import had already added: past ones are
  removed, future ones wait for approval, anything someone worked on stays.
- **Settings** opens at once; the Twenty checks on its first tab follow. **Reports**: the
  breakdown tabs switch in place, and the report queries join in the database and run together.
- **Calendar.** The days with outreach are plain white; the dots are only on the empty cream days.
  The campaign page's banner is dark, with the status, dates and a bar for how far through it is.
- **End the sequence: "Not a prospect for this product".**
- **Next actions.** One per person, as Twenty has one Next Action and one Next Action Due Date:
  what to do, how (email, call, LinkedIn), the day, and whether it repeats (every week, 2 weeks,
  month, 3 months). Set from the person's page or for everyone selected in People; given to each
  person's own FO by default (a junior FO's are their own). It is worked in Tasks next to the
  steps, counted in the tabs and the sidebar: Done closes a one-off and moves a repeating one on
  from the day it was due; Snooze and Stop too. Cadence writes the two fields to Twenty on every
  change and clears them when it closes; the worker retries what did not reach Twenty and follows
  what people change there: a new date moves it, a cleared date closes it.


## A board that adds up, reports that answer, tasks that close, meetings kept in Twenty (9 October 2026)

The owner: Home's "0 of 22 steps done" came from nowhere and "isn't accurate"; Reports "got the
website hung" switching periods, with no way to see how each product performed; meetings should
be added by hand, not fetched, with the embed link found from the pasted link; the auto-close
"still does not work"; meetings tied to the CRM; tasks created from the Tasks section, and "next
action" renamed "Create task"; and a sweep of every button.

- **Home board.** Each FO's week is Done, Overdue, Due today and Later this week, each a column,
  and the bar reads "X of Y done" where Y is exactly those four added up. Overdue and Due today are
  the FO's own Tasks tabs; Later this week adds the campaign-calendar steps dated this week that
  have not opened. Tasks someone created count like steps, as in the sidebar badge. "Completed
  today" counts steps, not their actions, and says how many are still due today. Meetings on Home
  and in Reports are the meetings recorded in Meetings, credited to the FO who booked them.
- **Reports.** The hang was the day-by-day series: every enrollment and task was turned into a
  calendar day once per day of the period, twice over (this period and the one before), each time
  building a new date formatter. Every read is now bounded by the period and every record is
  bucketed once; a switch takes about a quarter of a second. The page: Sent, Replies, Meetings and
  Reply rate against the period before; outreach sent per day or week by channel; a channel donut;
  Product performance (sent, replies, meetings and both rates per product, from the campaign's
  products and the meeting's own tags); meetings by product; the campaigns running; then the
  breakdown by FO, campaign, pod and channel. Both rates are out of what was sent. Weeks run Monday
  to Sunday, as on Home. The page and the exported file share one stylesheet.
- **Tasks close from the CRM.** A step counts what happened from the start of its own day (or
  when it opened, if earlier), not from when Cadence got round to opening it, which for a late step
  was after the email. Two emails Twenty synced are always two emails. A step marked done by hand
  takes only the one email or call nearest its Done (up to six hours before, half an hour after),
  so the next email closes the next step. Each touch records the step it counted for, so it is
  judged once. One enrollment that cannot advance no longer stops the scheduler's catch-up. A
  second address with capitals matches, and an email to someone Twenty had not linked yet is read
  again. On deploy the worker re-reads the last two weeks of notes and emails once.
- **Meetings.** Nothing is fetched from calendars any more; meetings are added by hand. Pasting a
  link fills the form at once: YouTube, Vimeo, Loom, Fathom, Google Drive and Dropbox links become
  their player; a pasted embed code is reduced to its link. A SharePoint sharing link (Teams
  recordings) cannot be framed and cannot be converted without signing in, so the (i) beside the
  link plays the four clicks that get its embed code. "Recordings on people" and "To approve" are
  gone. Each meeting is written to Twenty as a note on its contacts and its account (when, length,
  booked by, products, attendees, recording, link back), rewritten on edit and removed on delete.
- **Create task.** "Next action" is now "Create task" everywhere it is Cadence's own feature
  (Twenty's own field keeps its name). Tasks has a Create task button that finds the person by
  name, email or company and opens the new task once saved.
- **Only Home, Tasks and Activity refresh themselves.** Every page used to re-run all of its reads
  each minute that anything in the workspace changed, and on every return to the tab.
- **The sweep.** Three agents clicked through every section as every role, twice, and found 63
  bugs; a second round confirmed the fixes and found 27 more, most of them fixed the same day
  (Skip's default reason ended the whole sequence; Activity called every step done "Finished the
  sequence"; a stale tab's Done used up a repeating task's next date). Among them: Reports' date fields kept the old period, so
  a pod, an FO or Apply snapped back to it; Snooze could move a step earlier; a step you cannot
  act on opened blank instead of read-only; a junior FO could take over another FO's task; the
  search boxes ate spaces; "Add to campaign" from People showed no result; a filter left hidden
  rows selected; team members counted as external on meetings; raw codes and ISO dates in
  messages; a Settings outcome could get a duplicate key.

## Meetings in Twenty's own Meetings object (10 October 2026)

The owner wanted meetings kept in Twenty as their own object, with who booked it, the products
and the team on the call as tags, and had the team create it from a setup sheet. Cadence finds the
object and its fields by what they are (label and type, and what each link points to), not by a
fixed API name, so the names Twenty generated ("Companies", "People", "Guests (optional)") work as
created. Each meeting is one Meetings record; each contact who attended is a Meeting contact, so
the meeting shows on their record; the single People link holds the first contact and Assigned to
the FO who booked it. A tag missing for an FO or team member is added when the API key may change
the data model. An edit updates the same record (found again by its Cadence ID if Cadence lost
track of it); a delete removes it. Meetings already in Cadence are written once, after deploy. A
workspace without a Meetings object still gets the note. Settings > Twenty shows what Cadence found.

A meeting has a day, not a time ("I don't want to store time, only date"): the form asks for a
date, every screen shows the date alone, and the day is kept as midday on the workspace's clock so
it reads as the same date wherever the team is. Meetings saved before keep their day.

Team members are never Meeting contacts. A teammate is a tag under "Team on the call" even when
Twenty also has a People record for them (Alisa is both): a Cadence login matched by id, address
or name, or an address at one of our domains, counts as team. Duration is gone from Cadence too:
the form no longer asks for it and no screen shows it (the column stays, so nothing is lost). Each
Meeting contact is named "<meeting> · <person>", so the row reads as which meeting on the person's
record and which person on the meeting's; the Meetings record itself is named after the meeting.
Every meeting is written to Twenty once more after deploy (Setting `meetingsToTwenty20261010b`),
which drops teammates from the contacts and renames the rows already there.

## Signing in with Microsoft (9 October 2026)

The owner wanted the team to sign in with their Microsoft accounts and passwords gone. Someone
already on the team signs in as themselves, matched by their Microsoft account once known, else by
their sign-in address or an alias; their role and pods do not change. Someone new joins as a Junior
FO with no title until an admin gives one (Team & pods shows "No title", the sidebar nothing, and
the admin's saving a role is the title), and only with
an address at one of our own domains: the app is single-tenant, but a tenant can hold guests. A
colleague the CRM sync found and who never had access joins the same way; someone an admin removed
stays out. An admin saves the app registration under Settings > Sign-in rather than in the server's
environment, so the secret never goes through the public repository or its pipeline, and saving
checks with Microsoft that the three values belong together. Passwords keep working until the first
sign-in through Microsoft succeeds, so a missing redirect URI cannot lock the team out; from then on
the login page offers Microsoft alone, and `PASSWORD_SIGN_IN=true` is the way back if it ever breaks.
The id token comes straight from Microsoft's token endpoint for our secret, so its claims are checked
(app, tenant, issuer, nonce, expiry) and its signature is not (OpenID Connect Core 3.1.3.7). The flow
is tested end to end against a stand-in for Microsoft (`e2e/microsoft-sign-in.spec.ts`, run by
`pnpm test:fresh`).

acumen-talent.com is one of our own domains too, so Arjun (a sales leader there) is team, not a
guest, in Cadence and on the Meetings record. Every meeting is written to Twenty once more. A tag
Twenty lacks and Cadence cannot add (its key may not change the data model) used to leave Booked by
or Team on the call empty without a word; Settings > Twenty now lists those names, and the worker
writes the meetings again each hour while any is missing, so a tag added by hand fills in.

## Anyone in a pod creates campaigns; a Pod Manager's audience can come from any pod (15 October 2026)

The owner asked for two changes and no others. Every role that works in a pod now creates
campaigns for the pods it is in; Biz Ops still only reads. Whoever created a campaign may change it
in the studio, publish it and delete it while it is a draft, until it runs. Running it (pause, stop,
another run, adding an FO on the start day) stays with the pod's leaders and admins, and a
follow-up still waits for a Sales Leader or Pod Manager.

A Pod Manager (and an admin) sees every pod's people in a campaign's audience. The filters are
unchanged, so the picker still opens on the campaign's pod. A contact owned by someone who cannot
work this pod's campaign stays out, and the reason names that person's pod ("Owned by Andrew
Senior in Andrew's pod"). Everyone else still picks from the campaign's pod. Someone a Pod Manager
brought in stays in when a Senior FO edits the campaign or an FO adds people from People: the
check passes everyone the campaign already holds (`campaignMembers`) and applies only to new picks.

## Blockers that say why, and a consistency pass (15 October 2026)

The owner asked for error and blocker messages that leave nobody guessing, above all in the
campaign studio, and for a clean-up that keeps the look but removes what reads as generated.

- **Every refusal says why and who can.** The `whyNot*` helpers in `rbac.ts` are the only source
  of permission wording: they name the pod, the creator, and the roles that can act ("the Senior
  FOs, Sales Leaders and Pod Managers of Alisa's pod"), never "pod leader". Biz Ops is told it reads.
- **Contact reasons are one plain clause** that reads on its own under a name, as a group heading
  and inside "Not added: ..." lists: "Marked Do not contact in Twenty", "Owned by X in another pod
  (Y)", "In Y, so only a Pod Manager or admin can add them". `whoAndWhy` groups people by reason;
  a reason is never repeated per person.
- **Nothing blocks in silence.** Next and Publish say their reason beside the button; a failed
  publish goes back to the step that needs fixing; a campaign that falls back to draft says it will
  not start, why, and who can publish it; a launch failure names who changed and how, and is shown
  only until the campaign is published again.
- **Polish kept the incumbent design.** Removed: em and en dashes in visible text, the studio
  kicker and the Home "Due today" kicker, the info icon on the meeting form, unicode glyphs used as
  icons, decorative badge dots, a nested shadow card, the last bold weights. Aligned: toolbar
  control heights, label style in the task panel, one icon per sidebar section. Kept on purpose:
  the second "New campaign" in the empty state, the enrichment header counts, the chart palette.


## SharePoint sharing links play in Cadence (29 October 2026)

Teams recordings live in SharePoint, and a SharePoint sharing link refuses to load inside another
site, so until now a recording played only when someone pasted its Share > Embed code. Cadence now
asks Microsoft Graph which file a sharing link points to (`/shares/u!<link>/driveItem`) and builds
the same player link Share > Embed gives: `<site>/_layouts/15/embed.aspx?UniqueId=<file id>`. It
asks as the app saved under Settings > Sign-in, and only when that app holds a file permission
(`Files.Read.All` is the least); until a Microsoft 365 admin grants it nothing is asked and the link
opens in SharePoint, as before. Cadence stores the player's address, never the file, so whoever
watches still needs access to the recording in their own Microsoft 365 session.

It runs where a link is read: on paste or Fill from link (a Teams recording's file name also gives
the title and the day), on save, and once in the worker for meetings saved earlier, retried each
hour until Microsoft lets Cadence look (Setting `sharePointPlayers20261029`). Settings > Sign-in
shows whether it works; Microsoft's last refusal is kept with the permissions the app had then, so
granting another one clears it. Microsoft documents `Files.ReadWrite.All` for this call; the
read-only permission is asked for first, and the refusal in Settings says if it is not enough.

## Meetings counted per prospect, and a form that fills itself (29 October 2026)

The owner wants bonuses paid on first meetings and on the 5th, 10th, 15th... meetings an FO booked,
read by a dashboard straight from Twenty. Each prospect's earliest meeting in Cadence is their 1st;
the next is their 2nd, by date and then by when it was added. There is no checkbox to say "first":
the owner chose Cadence's own history as the count. A meeting as a whole is the highest of its
prospects' numbers, so a call with Grant Cook at 2 and Alex Metzker at 1 is a 2nd meeting, and two
new prospects on one call are one first meeting, credited once to the FO who booked it. Numbers are
stored (`MeetingAttendee.meetingNumber`, `Meeting.meetingNumber`) because Twenty keeps them too;
adding a meeting with an earlier date, moving one, removing a prospect or deleting a meeting
renumbers everyone it touched and writes every record whose number moved. The form shows each
prospect's number as it will be, counting the meeting being added, with the earlier dates on hover.

Who was there is three things now, all required: Booked by (the FO credited), Our team on the call,
and Prospects. Prospects are anyone in Twenty: the search ignores pods and blocked accounts, ranks
an exact name or address first and then what starts with the letters typed, and asks Twenty itself
alongside Cadence's copy, so someone added in Twenty a moment ago is found and copied in. Our own
people are never offered as prospects. Guests typed in on older meetings are kept. The account is
no longer picked: it is the company most of the prospects work at. At least one product is
required, and the last product cannot be untagged from the meeting page.

In Twenty all of it lives on the Meetings record: two new fields, Meeting Number and First Meeting,
beside the date, Booked By, products and team it already had, so a dashboard reads one object, one
row per meeting. Meeting contacts stay, as links only with no fields of their own: Twenty links a
record to one person, and a call with three prospects has to show on all three of their records (and
counting a person's links gives their history). The owner asked whether both objects are needed;
that is the reason both stay. The transcript is not written to Twenty (owner, 29 October 2026). The
worker writes every meeting again whenever Cadence finds a new field (Setting
`meetingsToTwentyShape`), so the CRM admin can add the two fields at any time.

The link is read as soon as it is pasted or typed, with no button: a recording that plays here
plays in the form itself. A file name that is not a Teams one still gives the title, and the file's
date gives the day. A Teams recording's transcript is fetched from Microsoft Graph: the recording's
OneDrive owner organized the meeting, `getAllTranscripts` lists their transcripts around the time
the file was made, and the one that started and ended with the recording is taken, as WebVTT with
speakers or, when the tenant withholds names, without. Speakers who are on the team or in Twenty
join the lists. It needs `OnlineMeetingTranscript.Read.All`, a Teams application access policy and
Graph transcript access turned on; Settings > Sign-in > Teams transcripts says which is missing, and
the worker asks hourly for recent meetings still without one.

## "Think this is wrong?" on a meeting number (30 October 2026)

Each prospect's number in the meeting form has a "Think this is wrong?" button. It asks two things,
either enough: what the number should be, and what the person knows. Cadence adds the prospect, the
number shown, the day, the meeting (attached once it is saved) and who raised it. Biz Ops and admins
see open checks under Meetings > Number checks, with the count on Meetings in the sidebar. A check
lists every meeting with that prospect in order; Biz Ops can set the number on any of them
(`MeetingAttendee.numberSetTo`), the meetings after it count on from that number, and every meeting
whose number moved is written to Twenty again. "Count it again" removes a set number. The check is
closed with what was found, which the person who raised it sees; it can be opened again. Anyone who
is not Biz Ops or an admin sees only the checks they raised.

## Every meeting numbered, and Twenty always holding it (2 November 2026)

Biz Ops found that 6 of the 10 October meetings in Twenty had no Meeting Number. Cadence numbered
only prospects linked to a Twenty person, so an older meeting whose people were typed in had no
number. Nothing checked afterwards that Twenty still held what Cadence wrote. The owner: "Cadence is
not a record keeper, it writes the data to CRM. and CRM data is used for reports." Data flows one
way. A first version that also read meetings and edits back from Twenty into Cadence was withdrawn
the same day because it made two sources of data.

`src/lib/meetings/crm-check.ts` runs in the worker every ten minutes, and at the next tick after a
`meeting*` webhook (Setting `meetingsChangedInTwenty`):

- A meeting with no prospect has its typed-in people linked to their Twenty person, by address or
  by a name only one person in Twenty has.
- Every prospect is counted again.
- The Meetings object is read back (`listMeetingRecords`). Cadence keeps what it last wrote to each
  record (`Meeting.twentySnapshot`, read with `meetingFacts` the same way as a record read back). A
  meeting is written again, as Cadence has it, when its record is missing, its Meeting Number, First
  Meeting or contacts differ from Cadence's, or any value differs from the snapshot because someone
  changed it in Twenty. Nothing is taken from Twenty into Cadence. A record Cadence wrote whose id
  never came back is found by its Cadence ID or link.
- A record Cadence did not write is not numbered or changed. It is listed under Settings > Twenty >
  Meetings not from Cadence (Setting `meetingsNotFromCadence`).
- At most 60 writes go out per pass, and the next pass runs at the next tick while more are waiting.
  The first pass writes every meeting once, to record its snapshot. A meeting with a write still
  waiting in the outbox is left to the outbox.

The Meeting Number field is also found when it is labelled "Count", "#" or "No.". A meeting with no
prospect shows "No prospect, no number" on the list and on its page.

## Admin sign-in with a password (2 November 2026)

Once Microsoft sign-in has worked, /login takes no passwords. The owner asked for a way in for
admin access that stays open: /login/admin takes an email and password and lets in an active
admin only (`adminLoginAction`). Anyone else, and a wrong password, get the same "Email or password
is incorrect." After five wrong passwords for an address in 15 minutes it refuses that address for
15 minutes (audit rows `signin` / `admin_login_failed`). Nothing links to the page. Password hashes
were never cleared when passwords retired, so an admin's existing password works.

## Outreach sandbox, Bellwether push and Twilio calls (2026-11-03)

Built on the local branch `outreach-sandbox` from Rahul's brief of 2 November and his answers of
3 November; the full plan, with the shared contract, is [docs/outreach-sandbox-plan.md](docs/outreach-sandbox-plan.md).

- **One section holds contacts that are not in Twenty: Sandbox.** It is the one exception to
  "Cadence keeps no contact data": a contact leaves when it is moved to the CRM, and after the
  one-year undo window only ids and dates stay. What is in the sandbox stays there: Tasks, Home,
  People, Activity's touches, Ctrl+K and the CRM report numbers read rows with a person only
  (`src/lib/subject.ts`, `taskScopeWhere`). Reports show sandbox numbers on their own and in a
  Platform total.
- **Sandbox campaigns run on the existing engine.** `Enrollment`, `NextAction` and `Touch` carry
  `sandboxContactId`; `personId` became optional with CHECK constraints and a second one-active
  index. A sandbox campaign is a `Campaign` with `audience SANDBOX`, created from the Contacts tab
  (sequence, pod, start, pace) rather than the studio, owner-first. Moving a contact ends its
  sandbox sequence as `moved_to_crm` and hands its rows and open next action to the person. The
  move dialog asks for that next step, so it shows in Tasks and in Twenty (3 Nov).
- **Move to CRM: up to 50 at a time, undone for one year.** A live lookup before every create,
  the new person id stored at once, firm by CRD, domain, then exact name (or created), the usual
  CRM values (lead source BELLWETHER, else LEADGEN; Prospect; Cold BD), history as `[Cadence]`
  notes through the outbox. `CADENCE_DRY_RUN=true` writes nothing and leaves the contact in the
  sandbox. Undo is refused after a year, or when the person changed in Twenty.
- **Twilio is read only.** Calls go through the existing hosted dialpad; Cadence creates no Twilio
  app, number, webhook, recording or transcript. The worker reads Calls.json every 2 minutes from
  the watermark minus 10 minutes, then each ended call's recordings, with a Restricted API key.
  Reps are matched by the caller number an admin confirms in Settings > Calling, then by the
  `tw_` handle, then by the Call button's intent. Recordings play through a signed-in proxy and are
  never copied. Calls made before the first import ask for no form.
- **Every call needs its form; the next step carries its date.** One field: the step and its day,
  required except for No further action, defaulting to 2 working days on. While a call waits,
  Cadence's Call buttons are off and a bar names the call. Calling hours (8:00-21:00 local) are a
  check on Cadence's own button only; no recording announcement, no counsel step.
- **Bellwether contract v1, with two additive changes.** The CRM phone rule now also matches office
  and unknown numbers unless they are the firm's main line, and `POST .../contacts/check` answers
  what a push would without writing anything. Every opt-out path sets the pushed contact's status
  to `opted_out` with `statusChangedAt`. The CRM rule asks Twenty itself once per push, and falls
  back to Cadence's copy when Twenty cannot be reached (3 Nov).
- **Graph mail is off unless `GRAPH_MAIL_ENABLED=true`.** Application `Mail.Read`, limited by an
  Exchange application access policy to the sales mailboxes; only metadata is requested and only
  mail matching a sandbox contact is stored.
- **No new packages.** Phones are normalised by a small built-in parser (North American numbers and
  `+` international numbers); Twilio and Graph are plain `fetch`.
- **Twenty's contact auto-creation stays on; Cadence cleans up (3 Nov, changes decision 11).**
  Every 5 minutes the worker soft-deletes Twenty people created from EMAIL or CALENDAR for a sandbox
  contact that is not MOVED, created after that contact, when nobody worked them (updatedAt within
  10 minutes of createdAt, no notes, tasks or opportunities, no Cadence campaign, enrollment, work
  or move). The rest are flagged on the sandbox contact. MANUAL, IMPORT, API and Cadence's own
  people are never touched. Audit row per removal, cache updated, dry run respected, switch in
  Settings > Sandbox (on).
- **Sandbox contacts are checked against Twenty every night (4 Nov).** Someone can add a person to
  Twenty after the push. A sandbox contact Twenty now has is flagged "Also in CRM", its sandbox
  campaign ends, its next action closes and Bellwether reads it as already_in_crm; the owner moves
  it to the CRM. Chosen over moving it automatically, which would skip the next step the move asks
  for, and over a flag alone, which would let both sides contact the person.
- **Owner's changes of 9 Nov 2026.**
  - Removing or erasing a cold contact discards their calls still waiting for a form ("The contact
    was removed, so the call needs no form."); a migration does the same for removals made before.
  - Meetings has no Number checks list any more: Tickets (admins and Biz Ops only) lists them with
    the other tickets. /meetings/checks opens Tickets; one check opens at /tickets/checks/[id] (moved 20 Nov 2026).
  - Cold outreach has no Tasks tab: cold work is done from Tasks with everything else. The old
    address opens /tasks, and the sidebar's Cold outreach count is gone (Tasks counts it).
  - Cold outreach's step strip is gone. The contacts list shows four pills (My contacts, or All for
    admins and Biz Ops; To claim; Needs a next step; Ready to move) and an "Other views" menu for
    the rest.
  - Meetings are counted from 1 Oct 2026: earlier meetings carry no number ("Before Oct 2026, not
    counted"), and a prospect's first meeting from then on is their 1st.
  - A new meeting's team starts with whoever adds it and the Sales Leader of each of their pods.
  - A meeting's account is the one all its prospects work at (prospects with no account do not
    count); prospects at different accounts leave it blank. The worker fills it in for every
    meeting, older ones included. People has an Account column; the name cell keeps the job title.
- **Owner's changes of 10 Nov 2026.**
  - No calling hours: where a contact is cannot be known, so Call is never held or warned for the
    time of day. The setting and its check are gone.
  - The post-call form has "Owner after this call" for an owned cold contact: whoever fills the
    form may give the contact to anyone active in its pod, themselves included. The contact moves
    with its open work, and the form's next step is the new owner's. Without that choice, a
    colleague's next step still goes to the owner as a suggestion.
  - Cold outreach > Campaigns and Moves to CRM open on the reader's pod (and a junior's own name
    on Campaigns), as Tasks does; "All pods" stays chosen once picked. Contacts already opened on
    the reader's own contacts, or a leader's pods.
- **Owner's change of 12 Nov 2026.** Cold outreach > Campaigns opens on the reader's pod with no
  name filter: a junior sees every campaign of their pod. Moves to CRM opens on the reader's pod
  too, listing the moves of that pod's contacts.

## LinkedIn through the LinkedIn Console (12 November 2026)

Plan: `Notes/linkedin-2026-11-12/PLAN.md`. Console developer's spec: https://claude.ai/artifact/1kHyec4CPJSoy5TgTEm4fD.

- **Cadence never acts on LinkedIn** (owner: "we cannot have anything that can cause reason for ban. Not at all allowed"). Teammates do every LinkedIn action by hand in the Console. Cadence reads the Console's events and closes and opens tasks. Its links into the Console only open a page.
- **Events in.** `POST /api/webhooks/linkedin` (HMAC `X-LinkedIn-Console-Signature` with `LINKEDIN_CONSOLE_WEBHOOK_SECRET`) and the Console's read-only feed (`LINKEDIN_CONSOLE_URL`, `LINKEDIN_CONSOLE_API_KEY`), read every 2 minutes. Both keep each event once, by the Console's `seq`. The worker processes them in order each tick.
- **Who.** People are matched by profile link (`linkedin.com/in/<slug>`, `PersonCache.linkedinKey`): a CRM person first, then an active cold contact. A moved contact is its CRM person. Two CRM people with one link are listed for review, never guessed. Teammates are matched by work email. An event with no profile link waits up to 30 days for one.
- **A LinkedIn account is not a rep.** Several teammates work one account, often a sales leader's. Tasks go to the contact's owner: the CRM assignee or the cold contact's owner. A CRM person with no owner: the rep of their latest campaign, else the teammate who sent the request, else a leader of their pod (anything left over is shown to admins on Tasks). A withdrawal or resend with no owner goes to the sender.
- **Owner only after a response.** Someone unknown whom a teammate reaches (a request or a message) becomes a cold contact with no owner (source LinkedIn), in the sender's pod. Once they accept or write back, their task waits in Cold outreach > "They answered: needs an owner" (owner, 13 Nov 2026: Cold outreach only). Anyone in the pod can take it; a leader can give it. If their LinkedIn is on a CRM person, the CRM person's task lands in the normal Tasks list instead. Strangers who write first, or ask to connect, are not brought in.
- **Steps close.** A "LinkedIn connect" step closes when a request is seen sent from the step's day on. If the person is already connected, or a request is already waiting, it closes saying so. A "LinkedIn message" step closes on a message seen sent. Any account and any teammate counts. Done stays.
- **Follow-ups** (`LinkedInFollowUp`, not next actions, which hold one per person and write Twenty's Next Action):
  - Accepted, then "Message on LinkedIn", due 2 working days after acceptance, or after someone takes the contact on if that is later. Not opened if they were messaged after accepting.
  - A reply stops the campaign, as an email reply does, and opens "Reply on LinkedIn", due 2 working days later, as an email reply's is (owner, 13 Nov 2026).
  - A request waiting 14 days opens "Withdraw the connection request".
  - A withdrawal opens "Send the connection request again", 3 weeks later (LinkedIn's cool-off). There is one resend, then it stops.
  - Each closes itself when the Console sees it done. Accepting cancels a waiting withdraw or resend. Someone who must not be contacted gets none, and theirs close.
  - The numbers live in Settings > LinkedIn.
- **Touches.** Request sent and message sent are outbound LinkedIn touches. A message received is an inbound one and counts as a reply. Acceptances and withdrawals are state on `LinkedInLink`, never touches, so reply figures are unchanged by them.
- **Weekly limit.** The Console's count of requests per account in the last 7 days shows in Settings and on resend tasks (default warning at 80). Nothing is blocked.
- **Twilio numbers from h00ks (13 Nov 2026).** Numbers are assigned in one place, the h00ks dialpad
  admin. Before each 2-minute call import the worker reads h00ks's partner API (`GET /staff`, a Live
  key with `staff:read` only, `H00KS_API_TOKEN`) and gives each active Cadence user the number of
  the h00ks staff member with the same email; resigned, unassigned, removed or unknown people hold
  none. A changed number counts from then, so earlier calls keep their rep. The dialpad identity is
  added to the user's aliases. A failed read, a test key or an empty list changes nothing. Settings >
  Calling then lists the numbers read only, with anyone h00ks numbers but Cadence cannot match by
  email; assigning by hand is refused, and Remove access no longer asks about the number. Without
  the key, numbers are assigned in Settings > Calling as before.

## Reply to their email (13 November 2026)

- **Every email answer gets a task** (owner: "We should actually do this for email replies too, even if not part of campaign"). When a CRM person or a cold contact answers an email, in a campaign or not, their owner gets "Reply to their email", due 2 working days later. CRM replies come through the CRM's mail sync; cold replies through Outlook tracking.
- **What counts.** An out-of-office never opens one. Neither does a reply already answered, or one Cadence first sees over a week late (a catch-up). One reply opens one task (`sourceId`), and a second reply while one is open adds nothing.
- **Who.** Who gets it follows the LinkedIn follow-up rules. A cold contact nobody owns waits in Cold outreach > Needs an owner. An "Also in CRM" contact's reply is the CRM person's.
- **Done.** The next email seen going to them closes it (wherever `closeEmailNextAction` runs), or Done, Snooze or Not needed by hand.
- **Where it lives.** The same table as the LinkedIn follow-ups (`LinkedInFollowUp`, kind `EMAIL_REPLY`), counted under Emails in Tasks. LinkedIn figures in Reports leave it out.

## Everyone adds meetings, Biz Ops included (16 November 2026)

- **Owner:** "anyone, including biz ops, can view meetings and add meetings." `canCreateMeeting` is true for every role, so Biz Ops sees Add meeting, opens the form, reads a pasted link and raises a meeting-number check like everyone else.
- **Changing a saved meeting** is unchanged: the person who recorded it, admins, and the Senior FOs, Sales Leaders and Pod Managers of a pod whose contact attended. A Biz Ops user can therefore edit or delete the meetings they added themselves.

## Meetings with no recording need the Sales Leader's approval (20 November 2026)

- **Owner:** "meetings without any recording link need approval from the sales leader ... If declined, biz ops is notified and the booked by FO is notified for a reason that will be recorded. Declined meetings should retract from the CRM and should not be added back unless sales leader or biz ops adds it back. Approval power is only for the sales leader of that pod ... Also, the admin has this power too." Where it shows: a tab in Meetings, `/meetings/approval`.
- **Who decides.** The Sales Leaders of the booked-by FO's pods, and admins (`canApproveMeeting`). Not Pod Managers or Senior FOs. A Sales Leader never decides a meeting they booked; a pod with no Sales Leader asks the admins. Whoever adds a meeting they could approve (an admin, or the pod's Sales Leader) approves it by adding it.
- **While it waits** (`Meeting.approval = WAITING`, `review` stays APPROVED) it shows in Cadence's lists and Reports with a "Waiting for approval" badge, a count on Meetings in the sidebar and a bell line for each approver.
- **Not in the CRM, and not numbered, until approved (owner, 21 Nov 2026: "they get counted in the CRM only when they are approved").** `meetings/counted.ts` decides what is numbered and written: a waiting meeting is neither, so its prospects' other meetings count without it and the CRM's numbers have no gaps. Approving it, or its booker adding the link, numbers it and writes it. One written before is taken out on its next write, by the meetings check, and once for all of them at release (`takeWaitingOutOfCrm`, setting `meetingsWaitingOutOfCrm20261121`).
- **Decline** needs a reason. It sets `review = DISMISSED` (so every list, report, number and the API drop it), removes its CRM record, numbers its prospects again, and tells Biz Ops, the booked-by FO and whoever added it, with the reason. The meetings check also removes any CRM record of a declined meeting left behind. A meeting with the same prospect on the same day cannot be saved again; a declined meeting cannot be edited.
- **Add back:** that Sales Leader, Biz Ops or an admin, from the Declined tab or the meeting's page. It counts and goes to the CRM again; the booked-by FO is told.
- **When it asks.** When a meeting is saved without a link for the first time (new, or its link taken off). A link added to a waiting meeting settles it.
- **From 1 November (owner, 21 Nov 2026: "move meetings without recording link from November onwards to be approved by sales leader").** The worker sent every meeting dated 1 Nov 2026 or later with no link and no approval for approval once (`askForMeetingsSince`, setting `meetingApprovalBackfill20261121`), all of them, whoever added them, and rang each approver once per meeting. Meetings before 1 November are not asked about.
- **Who sees the lists (owner, 21 Nov 2026: "visible to everyone in that pod, but they can only see it").** Everyone has the tabs All meetings, Waiting for approval and Declined. Admins and Biz Ops see every pod's; everyone else sees the meetings they booked and those booked by anyone in their pods, and may open a declined one. Only those who decide see Approve and Decline; the rest read "Waiting for <who decides>". The sidebar count stays with those who decide.
- **The booker adds the link (owner: "only allowed for the person whose name is in the booked by").** The FO named in Booked by has "Add recording link" on a waiting meeting, in the list and on its page. With the link it needs no approval: it leaves the list, goes to the CRM with the link, and the approvers' bell lines read "A recording link was added". Edit holds to the same rule: anyone else who may change the meeting changes the rest of it, but a link that would take it out of approval is refused unless they booked it or decide on it (its Sales Leader, an admin), and the edit page says so. A declined meeting takes no link; it is added back.

## Number checks live under Tickets (20 November 2026)

- **Owner:** "/meetings/checks was replaced by /ticket page ... Please remove /meetings/checks." The list page is gone; a check's own page moved to `/tickets/checks/[id]`. Old links redirect (`next.config.mjs`).

## A call can end with no next step, with the reason (20 November 2026)

- **Owner:** Alyssa called Sue Herzog, a one-off call with no next step, and could not save the form without one ("add that option but also make it mandatory to give a reason"). The form had refused No further action after a reached call; she had to type a dated "No Follow Up" step.
- **Now** No further action is offered after any outcome except Meeting booked, and choosing it asks "Why no next step" (required, up to 500 characters), reached or not. Where the form allows nothing else (Not interested, Asked not to be contacted, Wrong number, nobody matched, a contact who can take no next step) no reason is asked.
- **The reason** is kept on the form (`CallForm.noNextStepReason`) and reads "No next step: why" on the call, the cold contact's history and the CRM note. A cold contact left this way is Closed ("Closed · No next step"), not under Needs a next step, until someone sets a new next step.
## Meetings, gamified (21 November 2026)

- **Owner:** "edit the UI of meetings section to gamify it so that people feel encouraged and motivated for meeting booked." Chosen: pods ranked with each person's own rank and the top three (no full named table), and one company target.
- **What scores** is a meeting that counts (approved, or recorded: `meetings/counted.ts`), credited once to the FO who booked it, by the month it took place in, in the workspace's time zone. A meeting waiting for approval does not score; the card says how many wait and that adding the link counts them now.
- **The top of Meetings** (the first page, no filters): *Your month* for FOs (a ring toward the target, first meetings, rank, a weekly streak, the best month, six badges for the month); *Your pods' month* for Sales Leaders and Pod Managers, *The team's month* for admins and Biz Ops. *Pod race*: pods by meetings per Junior or Senior FO, with the top three bookers by name. *Recent wins*: meetings booked in the last two weeks, each with a 👏 a colleague can give once (`MeetingKudos`); the booker's bell rings the first time only.
- **The target** is Settings > Meetings and email, "Meetings each FO aims to book in a month" (default 8).
- **After saving** a meeting its page opens with a short celebration (confetti only when it counts, none for reduced motion) and what it did for the month; a meeting waiting for approval says how to make it count.

- **Clearer figures (owner, 22 Nov 2026: "8 out of 64 makes no sense"; "the text has to stay like that and the data changes in it").** The month card reads "N of T meetings booked", with a bar whose fill is what is booked, whose end is the target and whose tick is where the month should be by today (the target times the day of the month over its days). One sentence follows, the same shape all month: target reached, on pace by how many, or behind pace by how many and how many a working day catch up. Under it: first meetings, follow-ups and waiting for approval (team), or first meetings, rank and streak (FO); then the rule, "Target: 8 meetings a month for each of the 8 FOs = 64", with "Change the target" for admins.
- **Pod race** bars are each pod's own progress: its meetings of its target (its Junior and Senior FOs times the target), with the share, meetings per FO and its FOs under it; pods rank by that share.
- **Top bookers** rank by meetings booked this month (first meetings break a tie), and each name opens Meetings filtered to that FO, the month and only the meetings that count (`counted=1`), so the list matches the number.
- **CRM check (owner, 22 Nov 2026: "check the CRM, verify all the numbers").** Settings > Meetings and email > "Check the CRM now" reads every record of the CRM's Meetings object and compares it with Cadence: each meeting that counts there once, with the same number, First Meeting box and date; none waiting, declined or deleted. Read only; the ten-minute meetings check puts differences right. The last result stays on the page (`meetingsCrmAudit`).
## The bell by email (21 November 2026)

- **Owner:** "I want cadence notifications to go out as email reminders to people. Of course, they only get the notification they have permission for and care for. The email should be a nice html email and shows the contents and links it to cadence." Chosen: a new Cadence mailbox; what needs action within minutes plus a morning summary.
- **What is sent** is exactly the person's own bell (Notification rows, which only ever go to who may see them), in the same words, each with a button into Cadence. CRM replies, which the bell reads from the CRM rather than storing, are counted in the morning summary.
- **When.** Each person picks at `/email-preferences` (also "Email me" in the bell): *what needs me plus a morning summary* (default), *morning summary only*, or *no emails*. Needs action (`URGENT_KINDS`: approvals, declines, replies, bounces, compliance and call flags, health, a campaign that did not start) goes 10 minutes after it rings, in work hours (8 to 7 on weekdays, the person's time zone), unless it was read or answered in Cadence by then. The rest, and anything urgent outside work hours, waits for the summary on weekdays at 8, sent in the two hours from then and once a day, with what is waiting (meetings to approve). A notification is looked at once (`Notification.emailedAt`); a week old, it is never sent. Every email is logged (`NotificationEmail`) and shown in Settings.
- **How it leaves.** Graph `sendMail` as the mailbox in Settings, with `Mail.Send` scoped to that mailbox alone by RBAC for Applications (DEPLOY.md), so Cadence can never send as a rep. It is off until an admin turns it on after a test. A refusal that would refuse every email (no permission, no such mailbox) pauses the pass for 15 minutes rather than failing for everyone. "Cadence never sends email" stays true for prospects.
## The health card rings for what waits, not for what heals (25 November 2026)

The owner asked why "Moves to the CRM" and "Call import" kept ringing (bells on 7, 12, 24 and 25 November). The 25 November move rang a minute after it failed, while the worker's own retry was still due, and that move was in the CRM when checked. Both import bells were "fetch failed" (Twilio not reached at all) and had cleared when checked; how long each lasted is not recorded. The 12 November move was a real failure (Andrew Parey, fixed by PR #14); under these rules it would still have rung, once its retries were spent. The card's rules (PLAN 4.7) rang at the first sign of trouble, before the worker had a chance to retry.

- **Moves to the CRM** counts a failed move only once nothing will try it again: not while the worker's own retries are due (`willRetry`, the rule the Moves page uses), unless one is 45 minutes overdue; and a move nothing will retry (permanent, or out of tries) gives its mover 30 minutes first.
- **Call import** rings once imports have failed for 15 minutes in a row (`failingSince` in the status), not after two runs. The Call button's own rule (M06: a rep's unread call is logged by hand while the import is failing twice running) is unchanged.
- **Twilio reader** asks once more, after 2 seconds, when a request cannot reach Twilio at all (a timeout is not asked again, so a run never stalls), and the error names the network's code ("Could not reach Twilio (ECONNRESET).") instead of "fetch failed".

## Event campaigns for the Sales Portal (1 December 2026)

The Sales Portal tracks each pod's registered events and the Cadence campaigns made for them (the portal's `docs/CADENCE_EVENTS.md`). The owner asked for Cadence's side to be built and shipped.

- **Three fields on Campaign:** `eventId` (the portal's track id, `trk-…`), `eventPhase` (`PRE` or `POST`, enum `CampaignEventPhase`; Cadence already has an `EventSource` for activity events) and `eventName` (the event's name when it was chosen, for Cadence's own pages). The id and phase are set together or not at all. Existing campaigns are unaffected (migration `20261201120000_campaign_event`).
- **The studio's People step** asks "Is this an event campaign?" (No by default), then "Pre-event or post-event?" (the owner's words, 2 December; first shipped as "Before or after the event?"), then "Which event?" from the pod's registered events, for CRM and cold campaigns alike. The answer is part of the draft (`CampaignDraft.event`), saved with it, and written to the three fields on every save and on publishing. An answer with no event chosen yet writes none. `/campaigns/new?audience=cold&event=<track id>&phase=pre|post`, the portal's "Start a campaign" link, opens with the questions answered.
- **Never held up by the portal.** The list comes from `GET {portal}/api/v1/feed/events?phase=…&cadencePodId=<the campaign's pod>&email=<the person's own email>` with a 3.5-second limit and a checked answer (`src/lib/sales-portal.ts`). Any failure reads "The event list could not be loaded." and the person carries on; an event chosen before stays chosen. The list is asked for only for a pod the person may make campaigns for, with their email from the session, so the portal's per-pod wall holds.
- **No server step (as the LinkedIn key, 17 Nov).** An admin enters the portal's address and a key made there with "Read registered events" in Settings > Sales Portal. Both are tried against the portal before they are kept; the key is never shown again or audited. `SALES_PORTAL_URL` and `SALES_PORTAL_EVENTS_KEY`, when set, win. Until both are set the studio does not ask about events at all. The same page lists each pod's Cadence pod id, which the portal's Settings > Pods needs.
- **The read API** sends the three fields on `campaigns`. The portal reads them with a Cadence key that has the `campaigns` scope (Settings > API keys).
- A campaign's page says which event it is for: "Pre-event campaign: <name>" or "Post-event campaign: <name>".

## Statuses are words, and three screens put in order (2 December 2026)

The owner: "Please remove all coloured pill, dot etc, anything AI slop like design. You do a yellow pill thing that I hate." Also: the "They replied: needs an owner" section "looks awful"; the home table has "so many numbers, it's a little hard to look at" and its headings ran into the divider; Settings has "so many sections" in no order.

- **No pills, no dots.** `Badge` is a word in ink: no fill, no border, no dot. Its tone only picks the ink (quiet, plain, full, or red for what stops work), and badges side by side are parted by a middle dot (`.badge + .badge` in globals.css). Tab counts, sidebar counts, the bell's count, filter counts, the cold outreach quick views and the toasts follow: figures and squared buttons. Yellow is gone from the app; overdue stays red. Tinted boxes (`Notice` and the ad-hoc ones) are white with a rule down the left. Avatars' initials tiles were left alone at first and went to one quiet tile on 3 December (owner: "whatever looks best without looking like AI slop"): seven pastels by name were the last tinted labels, one of them yellow; a record page's header keeps the record's own colour. Left alone on purpose: progress bars, the enrichment scorecard's heat map (the one place amber is still used, with the favourite star), and on the Meetings scoreboard the owner chose on 25 November its layout and the Cheer button; two small labels there ("Your pod", days left) lost their fill like every other label.
- **Home, "The team this week".** An FO's week is one column: "X of Y done", the bar, and what is left as words ("1 overdue", "11 due today", "30 later"; a part that is zero is not written; overdue is the only red). Then four right-aligned figures: replies, meetings (booked under it), calls, forms waiting (oldest under it). The total is still done + overdue + due today + later, so "X of Y" can be checked on the row. The FO's name opens their tasks; the chevron column is gone.
- **"Replies waiting for an owner"** (was "They replied: needs an owner"). A list with a heading row (From, What they sent, Received) and the same three buttons in the same place on every row: Not a reply, Give to, Take. "Not a reply" (`notAReplyAction`) closes one that is not an answer to us, for whoever may take it; the reason and who marked it are in its history. Several rows on production were not replies (a help desk's "Case # ... Has Been Created", an internal weekly update), so `isAutomatedMail` now also reads the subject for a help desk's acknowledgement; the worker's existing five-minute check closes the open ones.
- **Settings.** The fourteen tabs in one row, which ran off the page, are a list down the side in four groups (Team, CRM, Outreach, Integrations). Each page has its title, one line on what it holds, and "On this page" links to its sections, read from the page itself. Tab keys and labels are unchanged, so links and bookmarks hold. The Meeting Recordings library card moved from Sign-in to Meetings and email.

## A warning before ending outreach (2 December 2026)

The owner asked for a warning when someone ends a sequence for a contact "or stuff similar to that", so a critical thing is not clicked by accident. Most such controls already asked in the one ConfirmDialog; these did not, and now do. The words are built in `src/lib/confirms.ts` (and `outreach/confirm-words.ts` for the suppression list): who and what, each thing that happens, a verb on the button.

- **Tasks > More > End sequence** asks for every reason, not only "Asked not to be contacted": "End Q4 Harbor for Jane Doe?", with the open steps cancelled, how it will show ("Not interested", "Finished (Replied)") and that it cannot be started again from where it stopped. A reply also says it counts in Reports, and that colleagues pause where Settings > Rules say so.
- **Tasks > Skip** asks only when the reason ends the sequence ("Skip this step and end ... for ...?"), and says how to skip just the step. "Ends the sequence" is now what the engine does: "Email bounced" ends it only while "exit on bounce" is on, and the reason list says the same.
- **Tasks > More > Jump** asks: the steps jumped over are never worked and there is no jumping back.
- **The Tasks bulk bar** asks for Mark done and Skip, with the count; neither can be taken back and a ticked list can hold 200 steps. It says when the reason, or the call outcome, ends the sequences or opts people out. Snooze and Reassign do not ask.
- **Declining a campaign** waiting for approval, **discarding a failed CRM write**, and **adding to the suppression list** (which opts out everyone the value matches) ask too.
- **Not asked, on purpose:** Done, Log call, Snooze, Delegate, Claim, Approve, Pause (Resume is one click), a skip of one step, Reassign, the end-date switch, and the admin "Apply now" and "Clean up now" buttons, which only run early what the worker runs by itself. A warning on everything is a warning nobody reads.
- **Only the confirm button confirms.** It was the dialog form's submit, so Enter on a tick box or a choice inside a dialog (Remove access, Undo move) could fire the act. It is a plain button now; Enter on Cancel, where focus starts, cancels. A submit inside the dialog also no longer reaches the form that asked.
- Each ask sits inside the function the button, the form and the Enter shortcut all call, so no path skips it; the Tasks shortcuts already stand down while a dialog is open.

## The transcript follows a library recording, and the meeting form has no transcript box (2 December 2026)

The transcript under a recording follows it (the spoken line is marked, a click on a line jumps there) only when Cadence owns the player. Every Teams recording is copied to the Meeting Recordings library and played in SharePoint's frame, which never tells Cadence the time, so in production no transcript followed anything.

- **A library copy plays in Cadence's own player.** `GET /api/meetings/<id>/recording` asks Graph, as the app, for the copy's pre-authenticated download address (`@microsoft.graph.downloadUrl`, or the same address from Graph's redirect on the file's content) and answers 302 to it with `Cache-Control: no-store`. The file never passes through Cadence (the server is 1 vCPU), Cadence's token is never in an answer, and nothing Microsoft says is repeated: a recording not in the library is 404, anything else 502. Graph is asked at most once a minute for one recording (S16), and only a `*.sharepoint.com` address is handed on.
- **Who may watch changed, for library copies only.** Playback is now gated by Cadence's own rule, the one the meeting's page uses (`OPENABLE_MEETING` and `mayOpenDeclined`: signed in; the meeting approved, or declined and the reader may open it), instead of the viewer's own Microsoft 365 access to the library. This rests on the owner's decision of 19 November 2026 that everyone in the company may watch the library's copies. Microsoft's address works for whoever holds it for about an hour; it goes only to someone who passed that rule and is never stored. An original in its organizer's OneDrive is not served this way: it keeps its frame and the viewer's own Microsoft 365 access.
- **The frame stays as the fallback.** The stage gets both. When the file fails it is loaded again once, at the same moment and playing if it was (the address lapses after about an hour); when it fails again within five minutes the stage shows SharePoint's frame, and the transcript says its times are for reference. "Recording unavailable" is only for a recording with no frame either.
- **The form has no transcript section (owner).** Add and Edit meeting no longer show Transcript, Show, Add a transcript or Add the speakers. A transcript the link brings (from the recording, or from Teams once the app holds `OnlineMeetingTranscript.Read.All`; today it does not) is still carried in a hidden field, saved with the meeting, and its speakers added to Who was there. Pasting one by hand is the "Add a transcript" card on the meeting's own page, shown while it has none.
- **An edit never takes a transcript away.** The form sends the stored transcript back, and the save compared it with the stored one byte for byte. A browser posts form text with CRLF line endings (the HTML standard's form encoding) and the save trims it, so an edit of a meeting whose transcript was stored with plain line feeds or a last empty line, as Teams gives it, counted as a change: the transcript was rewritten and its analysis cleared (shown by test; not looked for in production's audit log). Now a transcript that comes back empty or the same (line endings aside, `transcriptKey`) is not written at all, S18 holds as before, and a transcript is only written when the meeting had none or the posted one really differs.
- **Left open.** With the box gone, nothing on screen replaces or clears a transcript once a meeting has one (the page's card shows only while there is none).

## Meetings from Baserow (2 December 2026)

The owner asked for meetings to be added to Cadence from the Baserow table an n8n workflow fills (`b4s3r0w.acm.acumen-strategy.com`, table 2847), switched off until an admin turns it on, and never touching the rows in the table at that moment.

- **A new row is not a meeting yet.** The workflow makes the row when the meeting is booked and fills it in after the post-meeting form, so Cadence polls: the worker reads the table every 5 minutes and makes a meeting from a row only once every field the meeting form asks for resolves (`src/lib/baserow/import.ts`). "Post Meeting Submitted At" is not the signal (it was set on a row with no product and no team); "Meeting Outcome" is: empty waits ("Post-meeting form not in yet"), `did_not_happen` is skipped, `recording_available` and `no_recording` are worked through.
- **One writer.** The form's core moved to `createMeeting` in `src/lib/meetings/create.ts`; the form action and the import both save through it, so approval, prospect numbering, the CRM write, the library copy and the audit entry are the same. An imported meeting has no `createdById`, its audit actor is the system actor "Baserow" with the Baserow row id in the details, it is never approved by being added (`approvalForSave` with nobody), and the approvers' bell says "Baserow added a meeting with no recording". Its Teams transcript is asked for its booker and its team on the call (owner, 3 December 2026, asked whether imports should use the team on the call: "whatever is best for what I said", which was the transcript beside the recording). The booker in Baserow was often not on the call, so asking for the booker alone would have refused most imports. Audit S01 still holds: Microsoft has to list one of them on that meeting, or the transcript has to name one as a speaker. Only a meeting linked to a `BaserowMeetingRow` and saved by nobody gets this; a user's meeting, and a user editing an imported one, is asked for that user as before.
- **The mapping (owner):** Recording from "Recording Link", Title from "Meeting Subject", Date from "Meeting Date" (the calendar day as written), Booked by from "Booked By" (a username: the part of the user's email before the @; the form's rule that the booker does sales work holds), Our team from "Our Team in a Call" (exact name, then email username, then a first name or word only one user has; names that fit nobody stay on the meeting as guests; at least one must be a user), Prospects from "External Attendee" (each by email against the CRM, outside the team as the form requires; anyone listed with no email or not in the CRM holds the row), Products from "Product", and "Not recorded or in person" when "Meeting Outcome" is `no_recording`.
- **A Teams recap link is resolved, not stored.** `teams.microsoft.com/l/meetingrecap?driveId=…&driveItemId=…` names the file; Graph (`/drives/{driveId}/items/{itemId}`, the app's own token, Files.Read.All) gives its SharePoint address, which is saved as the meeting's link, so the player, the library copy and the transcript work as for a pasted link (`meetings/teams-recap.ts`). A join link, a workflow address or a Teams page is "Recording Link is not a recording". The meeting form itself still refuses recap links, as before.
- **Held rows say why.** A row that cannot be added is `WAITING` with every reason in plain words (`src/lib/baserow/reasons.ts`), is read again at each pass, and is skipped after 30 days. Admins and Biz Ops are told once per row in the bell (`baserow_row_held`, never emailed), and not for a row that only waits for its form or for Microsoft to answer.
- **Never twice.** A row whose prospects and day, or whose recording, match a meeting Cadence has is `DUPLICATE` and linked to it; one declined in Cadence is not brought back (`declinedTwin`). The row turns `IMPORTED` in the meeting's own transaction, so one row never makes two meetings.
- **The starting point.** Turning it on for the first time, or for another table, reads the table's highest row id and keeps it (`baserow.watermark`); "Start from now" moves it. Rows at or below it are never imported; with no starting point nothing is imported at all. Baserow refuses `order_by=-id`, so newer rows are asked for with a filter on the formula field "Baserow Id" (`row_id()`), and the whole table is read where that field is missing.
- **Settings > Meetings and email > Meetings from Baserow** (admins): the switch, the address, table id and token (stored like the Twenty key, never sent to a browser), "Save and check" with each of the eight mapped fields found or missing, "Start from now", the last read and its error, counts, and each row with where it stands and why. A timeout, a refused token or a missing table is the connection's last error there, never a failed worker pass. Per-row state is `BaserowMeetingRow` (migration `20261202120000_baserow_meeting_rows`).

### When Biz Ops set the meeting up (8 December 2026)

The owner: "I tried the baserow to cadence thing, to add meetings. it is failing and nothing is happening." On production the import was on and reading every 5 minutes with no error, but the only two rows since the starting point (455, 456) were both held on "Booked By", and nothing else on them was wrong. Every row with data so far, the four test rows on 2 December included, names a Biz Ops person there: the workflow writes whoever set the meeting up, not who booked it. Under the rule that the booker does sales work, no row could ever have arrived.

- **The booker is then the prospect's owner in the CRM** (`ownerAsBooker` in `src/lib/baserow/match.ts`). That is how the team names the booker when they add a meeting by hand: on production, 30 of the 32 meetings that had both a booker and a prospect owner were booked by that owner. An owner counts only as an active user who does sales work; several prospects with the same owner give one booker; two different owners, or none, hold the row and say so. A row that names someone who books still uses them, as the owner mapped it. The hand form is unchanged: Biz Ops still picks the FO there. An imported meeting whose booker came this way has `bookerFrom: "CRM owner"` and `baserowBookedBy` in its audit entry.
- **"Booked By" as a full name.** Row 456 said "Shrutkirti Parasher", a user Cadence knows as "Shrutkirti" (shrutkirti.parasher@), and was held as "not an active Cadence user". A full name is now also matched to the email that spells it (`first.last@`), still never guessed between two people.

### What goes wrong becomes a ticket, not an error in Settings (8 December 2026)

The owner, on a row the booker rule cannot settle: "it should be converted as a ticket for biz ops to deal with. I don't like the idea of errors showing up in settings, they should be converted into tickets automatically for biz ops/admin to deal with and the tickets follow the structure and are well described." (`src/lib/baserow/tickets.ts`, migration `20261208120000_baserow_tickets`.)

- **A held row is a ticket** (`TicketKind.BASEROW_ROW`), raised by Cadence, in the same Tickets list Biz Ops and admins work. It lists each thing wrong with where to put it right (`FIXES` in `reasons.ts`: in Baserow, in the CRM, or for an admin in Settings), and the row's eight cells as read, so nobody has to open Baserow to see it. One open ticket per row (`BaserowMeetingRow.ticketId`), brought up to date in place when what is wrong changes, and rung once in the bell, which now opens the ticket for Biz Ops too. A row that only waits (the post-meeting form, Microsoft busy) has none.
- **Cadence closes it** when the row is added (with the meeting linked), found already in Cadence, put right so that it only waits, set aside by "Start from now", or given up on after 30 days: an end-of-pass sweep closes every open row ticket whose row is no longer held, whichever way it left. **Biz Ops close it by hand** only to leave the row out, with a note: the row is skipped and never added. For a booker Cadence cannot settle, the ticket also names the route that always works: add the meeting by hand and choose the booker; the same-day check then links the row and closes the ticket.
- **A connection that stops is a ticket** (`BASEROW_CONNECTION`) once the passes have failed for 30 minutes (a refused token, Baserow unreachable, a missing field or table, a row Cadence could not work through), so a restart or a blip raises nothing. One open at a time, updated in place, saying who puts it right; what only Settings can change says "an admin", as Biz Ops cannot open Settings. It closes itself at the first pass that works and cannot be closed by hand.
- **Switched off**, Cadence reads nothing, so every open Baserow ticket closes and says so; switched on again, rows still wrong open new ones.
- **Settings** keeps the switch, the connection, the field check, the starting point, counts and the latest rows dealt with. The held rows with their reasons and the last error's text are gone: it says "Working", or since when it has not worked with a link to the ticket, and how many rows are held with a link to Tickets.
- Both kinds stay out of email, as held rows already did (`NOT_EMAILED_KINDS`).

### A row's recording and date must belong to it (8 December 2026)

Once #69 was live, row 455 (Jeff Story) was added and row 456 (Uwe Schillhorn) was linked to it as "already in Cadence". Both rows were the owner's test: Meeting Date 9 December (the next day), the post-meeting form already filled in, Shrutkirti alone on the team, and both with the recording of an internal meeting made on 7 December ("Tech Operation, Biz-ops and Data Squad deliverables"). Cadence trusted it. Three checks now hold such a row, each as a ticket that says where to put it right:

- **The meeting has not happened yet:** Meeting Date after today (workspace time) with the post-meeting form in. Once the day comes and nothing else is wrong, the row is added and its ticket closes.
- **The recording was made on another day:** a Teams recap link's file (Graph `createdDateTime`, in workspace time) made before Meeting Date, or more than a day after it, is another meeting's recording: a meeting is never recorded before it happens, and one that runs past midnight makes its file the next day. (First shipped with a day's leeway either side; after the deploy, row 456, dated 8 December with the 7 December recording, came in through that leeway, so its meeting was deleted again and the row read once more.)
- **The recording is another meeting's:** the same recording on a meeting in Cadence that shares a prospect with the row is that meeting (already in Cadence, as before); on one with only other prospects, it is a recording put on the wrong row, and the row is held instead of being linked.

## A click shows its page's shape at once, and the directory's rules are read once (3 December 2026)

The owner: "the website is slowing down... you can feel it when you click Home from another page, also other places." Measured on production on 2 December, signed in as an admin, sidebar clicks 32 seconds apart so the browser's 30-second copy had lapsed, ten clicks a page. About half of those clicks still drew the browser's older copy (no request at all, 150-210 ms); the rest fetched the page, and those are what was felt:

| Page | Median of all ten | When the page was fetched | Prefetch requests on arrival |
|---|---|---|---|
| Home | 0.19 s | 2.0-2.8 s | 3 |
| Tasks | 0.59 s | 0.45-1.3 s | 8 |
| People | 0.89 s | 0.6-1.7 s | 12-15 |
| Accounts | 1.95 s | 1.7-3.7 s | 9-19 |
| Meetings | 0.20 s | 0.4-1.1 s | 6 |
| Campaigns | 0.18 s | 0.2-0.5 s | 3 |
| Cold outreach | 0.19 s | 0.5-1.1 s | 12 |
| Reports | 0.18 s | 0.7-1.0 s | 1 |

The network is 0.12 s of each. On Tasks, People and Accounts nothing changed on screen until the server had answered: the address stayed and only the sidebar link pulsed. Production holds 8,696 people, 4,712 accounts, 235 open steps and 205 cold contacts; a local copy at that size and at five times it, with the database on one core, gave the per-read figures below (median of five, milliseconds, an admin's view; a rep's moved the same way).

| Read | 1x before | 1x after | 5x before | 5x after |
|---|---|---|---|---|
| Home (all its reads) | 72 | 69 | 224 | 161 |
| of which the ownership tiles | 34 | 41 | 139 | 79 |
| Accounts (all its reads) | 148 | 122 | 678 | 450 |
| People (all its reads) | 82 | 74 | 245 | 273 |
| Tasks (all its reads) | 284 | 282 | 1,500-3,200 | 1,280-1,390 |
| The layout (every full load and live refresh) | 17 | 28 | 40 | 23 |
| of which the bell's unread count | 7 | 11 | 25 | 10 |

At production's own size the reads were already short on a desk machine: differences under about 30 ms there are noise, and only Accounts moved outside it (a rep's view: 135-148 down to 99-115). The gains show at five times the volume, on Home, Accounts and the bell's count. People did not move at either size, and Tasks is not claimed: its five-times figure is the local copy's 50,000 recently done tasks being read (production shows 323 done steps), and the baseline itself ranged from 1.5 to 3.2 s between runs. Production's box answers roughly ten times slower than the desk for the same reads, and what makes Home 2 seconds there was not reproduced locally, so the server-side gain is unproven until it is deployed. What is certain is the first point: something happens on screen at once.

- **A click shows its page's shape at once.** A sidebar link knows the moment its page starts opening (`useLinkStatus`, the pulse it already drew); it now says so to the page area, which a quarter of a second later draws the destination's shape in quiet grey over the page being left (`src/components/opening-page.tsx`, shapes in `src/components/skeletons.tsx`): Tasks with its tabs, list and open task, People's list, Accounts with its five figures and table. The quarter second sits between a page the browser already holds (130-210 ms on production) and the quickest fetched page (about 430 ms), so only a page being fetched is covered. The other sections keep the pulse: no shape was drawn for them, and Home and Activity show their own. `PageFrame` takes the same shape as its placeholder, so the picture does not change until the content does, and Home's own boundary shows its shape (tiles, the two panels, a table of plain rows that copies no column) instead of one grey block. The address and the title above still change only when the page arrives.
- **Not Suspense boundaries, which were tried first.** A boundary inside each of Tasks, People and Accounts (in the page file, as on Activity and Home) made the address change 38-74 ms after the click instead of 166-746 ms, and passed 48 full loads and 77 sidebar clicks at a quarter of the browser's CPU. Then paging and sorting on Accounts stopped landing: the click fetched the rows, the server finished the answer, and the page never took it, with no error. The next build had it on People instead and Accounts fine. Main's pages, with no boundary, always landed. So the boundaries came out and those three pages are main's again, plus the placeholder. The cover adds nothing to what the server streams or to what hydrates. On the last two builds: every paging link, sort and tab lands on People, Accounts, Tasks, Meetings and Campaigns; 36 full loads and 77 sidebar clicks at a quarter of the CPU gave no console error; paging, sorting, a tab and the live refresh never show the cover. With the local copy at five times production's volume and the wait at 80-120 ms the shape was on screen about 0.2 s after the click, where Tasks took 1.7 s to arrive; the wait was then set to 250 ms from production's own timings and not walked again. The hang itself was not explained: it was seen on a boundary wrapping a `PageFrame` page, on two builds. Activity's filters and Home's live refresh sit behind the same kind of boundary on production and were not probed for it.
- **The directory's rules are read once.** Who is left out of every prospect list (the team's own people, our own companies, free-mail "firms", blocked accounts) was rebuilt by each query that needed it: every user, every company through two regular expressions, every blocked account. Accounts did it five times a page, Home and People once each. `directoryRules()` reads them once per request (React `cache`) and callers pass them on (`peopleScopeWhere(user, rules)`). The companies are sorted again only when the company cache or the rules moved (the count and newest `syncedAt`, which every company write stamps; a minute at most either way). Outside a page render (an enrolment, the audience check, the meeting people search) there is no request to share, and one call costs about 20 ms more than it did at production's size, because it now finds the team's people in one pass over the cache: once per action or search, never per row.
- **The team test is a short list of ids.** Each directory query carried lower(email) against every colleague's address and alias and two suffix matches per internal domain, run on every row: 46-51 ms a query at 25,000 people, three or four queries a page. One read finds the people it matches and the queries leave those ids out. The same people are left out as before.
- **Accounts** reads last touch and replies in one pass over the touches instead of two. **Home** gets its two account figures from one read. **Tasks** looks a step's actions up by id instead of scanning every open and recently done task once per listed step (right, but not a measured gain: see above).
- **One index** (migration `20261203120000_speed_indexes`): inbound emails by arrival, `Touch(channel, direction, createdAt)`, for the bell's unread count, which read the whole Touch table on every full load and live refresh (25 ms down to 10 at five times the volume). A partial index for forms still waiting was tried and dropped: 2.1 ms against 2.7 with the indexes already there. The forms count comes from the list itself until the list is full (50), one read fewer.
- **Row links no longer prefetch** (`prefetch={false}` on the name cell every table shares, the People table's account and campaign links and the Tasks lists). A record page has no loading state, so a prefetch brought nothing back that a click could use: 8-19 requests per page view, each through the middleware on the one CPU. The sidebar's links keep Next's default. Prefetching them in full would run every section's reads on every page view and keep the answer for `staleTimes.static` (three minutes), so Home and Tasks could show work three minutes old. `staleTimes` is unchanged.
- **The tripwire** (`tests/query-budget.test.ts`) now also holds Home, the accounts list and the ownership tiles to the number of statements they came down to (28-29, 16, 10), so a page that starts reading the rules per query again fails by name.
- **Not changed, and worth knowing:** the half of the clicks that drew the browser's older copy can show a page several minutes old. That appears to be Next's router reusing a visited page after a hover prefetch, not the 30-second setting; Home, Tasks, Activity and Cold outreach are kept current by the live refresh, the directories are not. Reports (0.7-1.0 s), Meetings and Cold outreach were measured and left alone.

## Home's slow read, found on the server and rewritten (3 December 2026)

Home took about 2 s to open on production and 70 ms on the same data elsewhere. `/api/health/timings` (admins only, read only; it returns times and nothing from the data) timed each read on the server: the database answers in under 1 ms and every read takes a few ms, except the ownership tiles, 260 to 920 ms. Inside it, two steps:

- **The team's own person records** (`teamPersonIds`) matched `email` case-blind against every colleague's address and domain: 150 to 400 ms over 8,700 people, on every page that lists people. It reads `emailNorm` now (trimmed, lower-cased on every write, indexed); a row with no `emailNorm` is still read the old way.
- **"My people"** asked for everyone I own or work in a live campaign as one condition, which tested every person for an enrollment: 130 to 400 ms. The two sets are found by their own indexes, and one read by id gives all four figures (my people, in a campaign, their accounts, accounts with live work), in place of four.
- The company rules' own names and domains are put in comparable form once per list, not once per company.

The timing route stays, so the next "it feels slow" starts with numbers.
- **The live refresh's check** (`/api/version`) asked for the newest `updatedAt` of Task, Enrollment, NextAction, SandboxContact and CallLog with no index on any of them: five whole-table reads, 340 to 650 ms on production, on every open Home, Tasks, Activity and Cold outreach tab each minute and every time one of them opens, which is the moment its own page is being read. Each has an index on `updatedAt` now (migration `20261203130000_version_check_indexes`).
- **Replacing a transcript that has no times.** One pasted as plain text can be read but cannot follow the recording, and with the form's box gone nothing could replace it. The meeting's page offers "Replace the transcript" to whoever may edit it while the stored one has no times, and Teams' own transcript takes an untimed one's place when it arrives (never a timed one's, and never with one that has no times itself).

- **Teams transcripts are asked for again by themselves (3 December 2026).** Microsoft answered "Graph access to transcripts is off in the Teams admin center" once the permission was granted. That switch changes none of the app's permissions, and a refusal for every transcript used to stand until the permissions changed, so Cadence would never have noticed it being turned on. Such a refusal now stops the asking for an hour, then one ask goes out again. A meeting Cadence was not allowed to ask about is no longer marked as asked (migration `20261203140000_transcripts_ask_again` clears the marks made that way), and a recording never asked about is asked once whatever its age, so the recordings from before get theirs.
- **A refused ask is marked, not counted as an answer (3 December 2026).** `Meeting.transcriptRefusedAt` is set while Microsoft's last answer for a recording was a refusal (the tenant switch, or no Teams application access policy for its organizer). Such a recording is asked again every six hours whatever its age, so a refusal never uses up the one ask a recording older than thirty days gets. The stop after a refusal for every transcript lasts fifty minutes, a little under the worker's hourly pass, so the next pass does ask.
- **Transcripts are asked for the whole team on the call, on every meeting (owner, 3 December 2026: "It should be automatic. I don't want additional hassle").** A hand-added meeting used to be asked only on behalf of whoever added it. On production 19 of the 24 recordings without a timed transcript were added by someone not listed on the call, so Cadence's own rule would have refused them. Every meeting is now asked for its booker, the team listed on the call, whoever added it and whoever saves it. What S01 guards stays: Microsoft has to list one of them on that meeting, or the transcript has to name one as a speaker. What is given up: someone who lists a colleague on a meeting and pastes that colleague's recording link gets the transcript with it; the recording itself was already copied to the company library by the same act.

## The look: an evergreen frame, one rounded sheet, no sharp corners (owner, 3 December 2026)

The owner asked for a redesign proposal ("no sharp corners, consistent design elements throughout, everything looks more elegant and more modern while having the feel it already has"), was shown two directions with photographs, chose direction A, said the first version of it was "nice" but "not that substantial", and of the bolder one: "I really like A, taken further." This is step one of five; the loading logo, the small teachers, search that finds pages and actions, and moving the hidden features follow, each live before the next.

- **The frame and the sheet.** On a wide screen Cadence sits in an evergreen frame and the page is one rounded sheet inside it (`.app-frame`, `.app-sheet` in globals.css). The window still does the scrolling. Scrolling inside the sheet was tried in the prototype and dropped: the browser only restores the window's place on Back, and a phone's address bar only tucks away for the window. So the frame's inner edge is one fixed piece drawn over the sheet (`.app-frame::after`: a rounded box whose spread shadow is the frame, clipped to the gap), which keeps the corners round wherever the page is scrolled to. What sticks to the top of the window stops under the edge (`--frame-gap`: the shape a click draws; the side lists sit a little lower still). Below the wide layout there is no frame.
- **One row at the top.** The page's name sits beside search, the bell and Help; the "Workspace > page" crumb and the separate title block are gone, so every page starts about sixty pixels higher. A campaign's own page carries the campaign's name as its heading, so there the section's name in the top row is a label, not a second `h1`.
- **One scale of corners.** Tailwind's radius scale is 6, 8, 10, 12, 16, 22, 28; cards are 22, the sheet 28, dialogs 24, buttons and fields 12. This amends "Statuses are words" of 2 December: the squared filters, toasts and notes are round again. What that entry rules out still holds: no tinted pill, no dot, no count bubble.
- **Filled, not outlined.** Fields, filters and quiet buttons are filled with paper grey and have no outline until focused; cards have no outline, only a soft lift; tables lose their grey heading band. The main button is deep evergreen. Tabs are a switch (`Tabs`); a note (`Notice`) is a round box with a small "i" or "!" sign in place of the rule down its left.
- **The sidebar is part of the frame.** The page you are on is marked in the logo's lime.
- **Kept by the owner's word ("Keep them"):** the gold on the Meetings scoreboard, the colour band behind a person's or account's name, and the chevrons on "Start task flow" and "All tasks". **Not wanted:** a list of things to try on Home.

## The wait is Cadence's own mark, then the page's shape (owner, 3 December 2026)

The owner: "I also want the cadence logo to show up when the page is loading instead of showing blank page." Shown two ways in the proposal and asked which, the owner did not follow the question, so the recommended one was built: the logo, then the page's outline if the wait goes on.

- **The mark** (`CadenceLoader`): the logo's line draws itself and its two beats land, looping. It is CSS only, so it runs in the page the server sends, before any script. It fades in after a tenth of a second, so a quick page never flashes a logo, and it never holds a page back: there is no minimum time on screen.
- **Logo, then shape** (`LogoThenShape`): 0.7 s after it is drawn the logo gives way to the page's grey shape. Used by the cover a sidebar click draws (`OpeningPage`), by a page mounting after a full load (`PageFrame`), and by Home's and Activity's own boundaries. Meetings, Campaigns, Reports and Settings have a shape now; a section without one (Enrichment, Tickets, Cold outreach) waits behind the logo alone.
- **Signing in** with a password shows the logo over the whole page from the press of the button until Cadence opens, or until the form comes back with what was wrong. The Microsoft button leaves for Microsoft's own page and is left alone (a cover there would have to be cleared when someone comes Back); Home shows the logo when they return.
- **A page that lands under a click's cover draws its shape as it is.** `PageFrame` starts behind the logo only on a full load; after a click the cover has already reached the shape, and starting again from the logo would blink. The markup is the same in both cases and a mark on the document (`html[data-up]`, set once the first page has woken) tells the stylesheet which it is, so the server's page and the browser's first pass cannot differ.
- **What it does not cover, and why.** Before the server's first answer the browser has nothing of Cadence's to draw. Measured on production on 3 December: about 0.2 s for Home and Activity, about 1.3 s for Accounts. The gateway does pass a page through in pieces (Home's first piece at 0.24 s, its last at 0.35 s), so no server setting stands in the way; what would shorten the 1.3 s is a boundary on those pages, and that is ruled out for now (a `loading.tsx`, a boundary round the layout's children, and boundaries on People, Accounts and Tasks each left clicks that never landed; see "A click shows its page's shape at once" and AUDIT.md). A refresh keeps the old page on screen until the answer comes, so the bare moment is only seen when Cadence is opened in a new tab.
- **The cover a click draws fades in with its logo already on it.** On production the first version showed a bare sheet for a fifth of a second before the logo, which on a page that opens in half a second was all anyone saw.
- Checked with the app slowed down: ninety clicks through nine sections all landed.

## The small teachers: an "i" that explains, keys printed on buttons (owner, 3 December 2026)

The owner: make the portal "extremely user friendly so that anyone can play around and learn it ... by small design choices and elements, not through text. Of course we can and should add a {i} button near things that can give explanation but we should make it user friendly, dumb it down." Step three of the redesign; this is its first part, on Home, Tasks and Meetings.

- **`InfoTip`**: a small round "i" beside a thing that needs a word. One or two short sentences: what it is, then what to do. It opens on a press, not on hover, so it works on a phone and stays open while it is read; Escape, a press elsewhere or "Got it" closes it, and focus starts on "Got it". It is drawn from the top of the page at the button's position, so a table that scrolls sideways cannot cut it off; it follows its button when the page scrolls and goes when the button leaves the window. Inside an open dialog it lives in the dialog. Every explanation says only what the code does: the words about ending a sequence come from its own confirmation (`endSequenceConfirm`, `optOutConfirm`). First three: "Forms waiting" on Home's team table, the meeting number on the meeting form, and "End the sequence" on a task. A hover hint (`title`) is no longer the only way to learn any of the three.
- **Keys on the buttons** (`Key`): Done D, Skip S, Snooze Z, CRM O, More M, printed on the one set of controls the keys act on (`keyboardEnabled`), and only for the keys that set answers to. The key is hidden from a screen reader, so every button keeps its name, and hidden on a device with no hover (a phone has no keys).
- **The bar for doing several tasks at once** says "Tick rows to do several at once" until a row is ticked.
- **Empty pages say what goes there**: each Tasks tab, and Meetings (with or without a filter).
- The Help window's link lost its arrow.

## Colour back in the names and the good words; People and Accounts made readable (owner, 4 December 2026)

The owner: "The meetings page meeting podium section used to look better before, I did not want you to redesign it, just make the design elements consistent so please revert back. The people's page and accounts page are ugly and disappointing ... the section where it says first meeting, second meeting etc, that is still there but because it is just grey text, I can't see it unless I look for it very carefully. Having coloured pill or any AI slop design is not the answer either."

- **The scoreboard, put back.** Its own file differs from the approved 25 November version by three lines (two small labels became words on 2 December, by the owner's pill rule, and stay words). What it lost was colour: every avatar went to one grey tile on 3 December ("Avatars are one quiet tile", reversed here), and the redesign of 3 December changed only its outline and corners, which stay for consistency. The avatars have their colour per name again, everywhere, so the scoreboard and the lists match. An empty podium is a month with no meetings yet, not a change of design.
- **A good word reads green, in the letters.** `Badge`'s green tone is emerald ink (the scoreboard's own "a first meeting" and "Quarter way" were the precedent the owner already liked); never a fill, a border or a dot. A meeting's number is one component, `MeetingNumberWord`, in the list, on the meeting's page and beside each prospect: a first meeting green, a later one dark, both medium weight.
- **People and Accounts.** Names sort letters first: leading quotes and stars are not part of a name, and a "name" that starts with a digit (a phone number, an import's id) sorts with the nameless at the end (`personSortKey`, migration `20261204000000_people_sort_letters_first`). On production those filled the first page. A column empty on every row of the page hides; an empty cell is blank, not a dash (`Empty`), and a screen reader hears "none". The campaign comes before the tags and sits on one line. Rows are a little closer (cell padding 12 px top and bottom). Accounts' five tiles of uneven height are one strip of figures parted by hairlines (`Figures`), as Home's day and the scoreboard already are; an account shows its domain under its name; pods and FOs are plain type. The search, the filters and the order fit on one line at 1440 px, the order at the end, filled like every other control.
- **Narrower screens.** Below 1280 px Tags and Pod (People) and Pods and Product (Accounts) give their room back and no heading breaks. On a phone each row is a small record, the name across the top and each filled value under its label (`.table-stack`).

## No "Replies waiting for an owner"; quieter labels and call notes (owner, 4 December 2026)

The owner: "Can you remove the 'CRM workspace' thing in cadence. Also, remove the 'Replies waiting for an owner' feature and section altogether from the entire website." Then, on the Tasks panel: the calling-hours note "is too long and all the buttons close to it is just a mess"; "Set by hand after a call or on a person's page, outside campaigns" "is also a bit long and weirdly placed"; on Accounts "the 5 boxes title are barely visible"; and on Home "a bit of empty white space over the 'Good day rahul', looks weird".

- **Replies waiting for an owner, removed end to end.** The section on Cold outreach and its admin copy on Tasks are gone, with Take, Give to and Not a reply. Cadence no longer opens a follow-up nobody would work: a cold contact nobody owns who accepts, writes on LinkedIn or answers an email gets no task (the answer stays in their history, and an email reply still rings the pod's leaders as before); a CRM person's still goes to their campaign's rep, the sender or a pod leader, and gets none only when there is nobody at all. Follow-ups left waiting from before go to the person's owner when they have one by now, and are cancelled otherwise, with the reason in their history (`closeOwnerlessFollowUps`, in the worker). On production that was 12, all on Tasks.
- **"CRM workspace" is gone from the sidebar.** The box stays only where the workspace is not the real thing: "Demo workspace" and "CRM · dry run".
- **Why Call is off, in a few words.** The calling-hours note starts "Too late to call: it is 9:54 PM EST there." and shows only that sentence; the hours and how the time zone was found are behind an i beside it (`BlockedNote`). On the Tasks panel the note sits on its own line under the whole row, so Call, Called from another phone?, Snooze and Stop stay in one line.
- **List headings explain behind an i.** "Follow-ups set by reps" and "Campaign steps" keep their name and count; the sentence under them moved into the i.
- **Accounts' figures.** Their labels are 13 px, medium, in the darker grey, so they read at a glance.
- **Home's greeting is its title.** "Good day, Rahul." and the date sit in the top row beside search, where every other page has its name, so there is no empty band above it.

## Search finds places and things to do; Help is "What can I do here?" (owner, 3 and 4 December 2026)

Step four of the redesign, and the rest of step three. The owner: "There are a lot of powerful features in cadence that people can't find or don't know about so we will have to make it easily discoverable too", and on 4 December: "You are free to continue building the rest".

- **Search** (Ctrl K) finds pages and actions as well as people, contacts and campaigns, in the words people use: "meeting" offers Add a meeting, Meetings and the approvals; "notif" offers My notifications by email; "one at a time" offers Start task flow. Before anything is typed it suggests five. The list is `PLACES` in `src/lib/find-places.ts`: only addresses that exist, and only what the reader may open (Reports, Tickets and Settings by the sidebar's own rules). A page found shows the sidebar's icon for it. What a hit is ("Person", "Page", "Action") is a word, not a bordered tag.
- **Help** is "What can I do here?": two to four things this page offers, each with "Show me", which closes the window, scrolls to the control and rings it for a moment (`what-can-i-do.tsx`, `.teach-flash`). Only controls on the screen right now are listed, so a reader is never pointed at something they cannot use. On Tasks the keys follow. A few controls carry `data-teach` so "Show me" finds them by name.
- **Small teachers, more of them.** People says "Tick people to add them to a campaign or give them a next step" until a row is ticked, as Tasks does. Accounts' "Accounts in a campaign" and "Engaged accounts" have an i, with what each counts, from the query itself.
- **Two hidden features in plain sight** (the proposal's table): Enrichment's Export to enrich and Upload enriched file stay on the Scorecard tab too, and "My notifications" sits under your name in the sidebar, where you look for your own settings, not only inside the bell.
- **Green means good, nothing else.** With the green tone now green ink, the products on meetings and accounts and the count of external people on a meeting went to dark type: they are facts, not good news, and a column of green dilutes the green that matters ("First meeting", "On", "Up to date").

## Reports in tabs, tier history, overdue by person (owner, 4 December 2026)

The owner: Reports "shows too many stuff so nothing lands"; it needs tabs, and above all "what contacts got their tier changed from what to what in the past 2 weeks, 1 month, 3 months" and "the activity of tier 1", "pod level, and FO level". The owner chose the layout on a clickable proposal and commented it into shape before it was built.

- **Eight tabs, one question each** (`src/components/reports/report-views.tsx`): Overview, Tier activity, Tier changes, Team, Campaigns, Calls, LinkedIn, Cold outreach. Each tab reads only what it shows (`src/lib/reports-bundle.ts`). Old links (`?tab=fos`, `?view=calls`) land on the tab that holds what they showed.
- **Periods are 2 weeks, 1 month, 3 months, 6 months, or Custom**, ending today; 2 weeks is the default. Each figure is set against the same number of days before.
- **Filters stay in view and name themselves** (Period, Tier, Pod, FO, Outreach). A filter that narrows the page turns green, with Clear beside it. Tables show one level at a time: pods, then a pod's FOs, then one FO.
- **Every figure has the same three lines**: what it is, the number, how it moved ("Down 9% from 1,030"). A person is their initials in their colour (`src/lib/avatar.ts`, the same colour as everywhere else). One bar per row before columns of numbers.
- **Tier tabs read CRM contacts with a tier.** "No tier is not something we care for": contacts without one are left out, and a contact getting or losing its tier is not a move. A contact belongs to the pod in its CRM pod field and the FO who owns it in the CRM; on the other tabs pod and FO still mean who did the work. Contacted means any outreach went out in the period: a step or next step done, a call out, an email or message seen going out, or the CRM's own last email or call stamp.
- **Tier history (`TierChange`) is written by the database**, by a trigger on `PersonCache.tier`, so every path that refreshes a person is covered. The migration rebuilt the weeks before from the CRM versions in `ActivityEvent` (kept about 120 days) and stored since when the record is complete as the setting `tierHistorySince`; the tab says "recorded since" that day.
- **Overdue by person** (`src/lib/overdue-by-person.ts`) counts as each person's own Overdue tab does: a step once on its earliest open action, a next step once, a LinkedIn task once; a paused campaign holds its steps. Tasks > Overdue shows it to admins, Biz Ops and pod leaders; Home's red overdue figure opens that person's list; Reports shows it as "Overdue now".
- **The export is one file with every tab**, then the calls of the period and every figure the page used to show (the CRM, Cold and "in both" lines, the channel table).
- **The sidebar's open section keeps its colour under the pointer**; any other item takes a faint wash of it.

## Accounts' figures are worked out once and shared (4 December 2026)

Accounts took 1.3 to 3.8 s to open on production. `/api/health/timings?accounts=1` timed its reads there: 0.5 to 1.3 s in all, of which counting every account's touches 0.1 to 0.6 s and its people 0.16 to 0.42 s, with the in-campaign, meetings and upcoming counts another 0.2 s; the database itself answers a ping in under 1 ms.

- **Those counts are the same whoever reads them**, so `accountAggregates` works them out for every account at once (no list of thousands of ids sent with each query) and keeps them on the server until something they count changes: the newest touch, enrollment, meeting, campaign or person copy (count and newest stamp, read in one query of a few milliseconds, as `companyKinds` already does for the company rules), or the directory's rules. Never longer than a minute, for a write that stamps nothing, such as a call's outcome written onto its touch. Unit tests read them fresh; `tests/accounts-shared-counts.test.ts` turns the sharing on and checks that an enrollment, a touch, a person and a meeting each show at once.
- "Mine" is read for all of the reader's accounts, not filtered by the list's ids.
- **People** spends about 1.5 s on production before it reads its list. The page now notes each step of that (`defaults`, `tags`, `scope`, `campaign choices`) in the recent page times, so the next change is made on numbers.

## Green marks an outcome; search offers only what the reader may start (4 December 2026)

- **Green is for what went well.** On People "Active" was the green word and "Meeting booked" and "Finished (Replied)" were dark, from a table of tones written when blue and purple still printed in their own colours. Now a reply and a booked meeting are green (`membershipLabel`, `ENROLLMENT_TONES`), and a campaign that is simply running is dark type.
- **Search** suggests New campaign only to someone who may start one (`canCreateCampaign`), and finds the two Settings pages it missed: Cold outreach and Cadence AI.
- **Meetings**: a meeting with no account leaves the cell blank, as People and Accounts do.

## The read API gives a pod's outreach per person (4 December 2026)

The Sales Portal's two reports (the Mid-Week Sales Report and the Sales Sprint Report) list each prospect a pod contacted, by tier, with how many times (owner, 4 Dec 2026: the outreach comes from Cadence, not from Baserow).

- **`GET /api/v1/reports/outreach?podId=&from=&to=`**, under the `reports` scope a key may already have. One line a person: emails, calls and LinkedIn done, their sum (`sent`), the last of them, the person's CRM tier and company, and the reps it is credited to with their email (the portal knows its people by email).
- **It is the one "sent" rule and nothing else** (`sentRows`, All outreach, credited to the pod as Reports credits it), so the lines of a pod add up to the `sent` Reports shows for that pod and period; `tests/read-api.test.ts` holds the two against each other. The portal counting touches itself would have shown the sales leader a second number.
- A cold contact and the CRM person it is are one line, under the CRM person (`personKeyOf`). A call matched to nobody is on no line.
- `podId` is required: the answer is a pod's, and a key without it would read every pod's people in one call. Dates default as `/reports` does (28 days to today).

## Two tests that failed by chance, and the one real fault behind one of them (4 December 2026)

- **Overdue by person** counted a step on whichever of its actions the database returned first when two were due the same day, so the Reports column could read a call as an email from one load to the next (and `reports-tiers` failed now and then). It reads a step's actions in their own order now.
- **The stress test** (`stress-ui`, four seats at once) failed most runs on 4 December, when several check runs shared the runner, on React's hydration error #418 at the layout/page seam of People, Accounts and Tasks. That fault is known and recovers by itself (AUDIT.md, "The hydration error on /activity"; boundaries on these pages are ruled out, see "A click shows its page's shape at once"), and the same test checks each page came out whole. It is recorded on the test's report now, not failed on; any other error, or #418 on any other page, still fails. It blocked every deploy of the day's last four merges, of both sessions.

## Tier changes are net, with each FO's share; Home's overdue figure is the Overdue tab's (owner, 4 December 2026)

Seen on production: about 169 tier changes in one pod on 30 Nov and 43 of them undone on 1 Dec, all counted. Asked whether contacts that ended where they started should be left out, the owner said yes; and "I'd like to know how much an FO has changed their tiers".

- **One move per contact per period** (`netMoves` in `src/lib/reports-tiers.ts`): from the tier before its first change to the tier after its last, dated by the last. A contact back on the tier it started with is not listed or counted. The period before is netted the same way.
- **Tiers changed**: the share of contacts with a tier whose tier changed in the period, as the first tile and as a column (with its bar) in Changes by pod and by FO. Neither good nor bad, so its movement is not coloured.
- **Home's red overdue figure** is now each person's count from `overdueByPerson`, the same as their Overdue tab and Tasks' Overdue by person. It had used the week board's own query and could be one apart.

## Reports answers every click at once (owner, 4 December 2026)

The owner: "Every single button and thing in reports section is slow or does not load properly." Measured on production: a Reports click took 0.3 to 1.8 s on the server (Overview the slowest, 1.5 s after a quiet spell, 1.8 s over six months), and in that time nothing on screen changed. A filter even sprang back to its old value until the page landed, so a choice looked refused.

- **The click shows at once** (`src/components/reports/report-navigation.tsx`): a tab, period, filter or link inside a report goes through a transition around the router's push. The clicked tab or period is shown as chosen, a select keeps the value just picked, and the report dims under Cadence's mark until the new one is in. Not a Suspense boundary: those made filters on other pages sometimes never land (`opening-page.tsx`).
- **Quick clicks are all kept**: a click made while another is still being read builds on it (`mergePending`), so a period and then an outreach gives both.
- **A tab's figures are kept on the server** (`kept` in `src/lib/reports-bundle.ts`) until anything Reports counts changes, a minute at most, as Accounts does: going back to a tab or period already seen answers at once. Tier figures are shared by every reader; the rest are kept per reader.
- Each tab notes its server time (`reports:<tab>`) for `/api/health/timings`.
- **Later the same day, measured after the deploy**: a click now shows in 14 to 170 ms, but a tab read for the first time still took 1.3 to 5 s and the change check cost 70 to 250 ms a click (it counted every contact). So the pieces tabs are made of are kept on their own (the period's report, Tier 1 activity, the tier changes, overdue, running campaigns) and shared by every reader who sees the same, which is everyone but a junior FO. Overview's pieces then serve Team, Campaigns, LinkedIn, Tier activity and Tier changes. The check reads the newest contact sync from a new index (`PersonCache_syncedAt_idx`) and is read once per page.

## A status is a word you can see; the scoreboard's shapes are put back (owner, 4 December 2026, second note)

The owner, after the first pass: "The meeting scoreboard looks the same to me. 'Tick people to add them to a campaign or give them a next step' this is awkwardly put. 'First meeting' is visible now but you missed the point that similar things are still not visible. Second meeting is not visible still."

- **Every status word is body size, semibold and dark** (`.badge`: 13 px, 600; the quiet tone is ink-700, the rest ink-900, good news green, what stops work red). Making one status green missed the point: a status at 12 px medium has the weight of the captions around it, whatever its colour. A meeting's number has a column of its own on the Meetings list ("First meeting", "2nd meeting", "Once approved", "Not counted", "No prospect"), not a line under the date.
- **The scoreboard has the outline, corners and flat shadow it had before the redesign**, scoped to it (`.scoreboard` in globals.css). Three builds photographed side by side (2 December, before the redesign, today), each with a full month and an empty one, show the three are alike and that what differs is the month: a December with no meetings has no podium, no gold and no green bars in any of them. The pictures are on the proposal page.
- **No sentence over the list.** People shows "0 selected" and its real buttons (Add to campaign, Create task) greyed until someone is ticked; Tasks shows its action menu and Apply the same way. The brief asked for "small design choices and elements, not through text".
- **No yellow avatar.** The seventh avatar tone was pale amber; it is indigo.

## People and Accounts: what every click re-read is kept (4 December 2026, second pass)

The owner, after the first pass: "Account and people are still slow." Measured on production from the click to the page being on screen, three rounds: Accounts 1.2 to 2.9 s, People 0.8 to 1.3 s. The page's own notes said where: People spent 1.6 s before it read a single person (the tag list 0.68 s, the directory's rules 0.69 s, the campaign filter's choices 0.24 s, one after another), and Accounts' check for "has anything changed?" cost 0.09 to 0.41 s because it counted the whole people table.

- **The directory's rules are kept between requests** (`keep` in memo.ts: served at once, renewed behind the reader after twenty seconds, never older than ten minutes). Blocking or unblocking an account, saving Settings and changing a user forget them at once, so the person who changed something sees it on their next page. The tag list is kept the same way (a minute fresh, half an hour at most).
- **People reads its first four things together**, and its campaign filter reads ids and names only, not every campaign's plan and audience.
- **Accounts' change check reads the ends of indexes**: the newest touch, enrollment, meeting, campaign, and the newest CRM change or deletion of a person (`twentyUpdatedAt`, `deletedAt`, both indexed by migration `20261204120000_person_change_indexes`). Not `syncedAt`, which every sync pass moves and would have thrown the kept figures away with it.
- Both pages note each of their reads in the recent page times, and the Accounts probe says when the kept figures were used.
- **More explanations, each from the code:** the "Number" heading on Meetings, "Next in the CRM" on People, "In campaign" and "Replies" on Accounts. Tasks' List / Task flow switch looks like every other switch.
- **Measured after that deploy, and one more read fixed.** People: 0.02 to 0.08 s before its list (was 1.6 s) and 0.13 to 0.15 s for the list (was 0.66 s). Accounts' list: 0.1 to 0.3 s (was 0.4 to 1.1 s), its change check 8 to 22 ms (was 85 to 410 ms). What was left on Accounts was one tile: "People without an account" took 0.5 to 1.1 s, because its filter names all 4,700 listable companies as "not in". `countPeopleWithoutAccount` counts people per company in one grouped read and sorts them in memory; `counts-agree` checks it gives the filter's own number.

## Products tab; From and To on tier changes; All campaigns; one focus ring on a filter (owner, 4 December 2026)

The owner: "one tab dedicated to product level data. It should be well presented and only the important stuff"; a From and a To tier over "Contacts whose tier changed", ready for nothing to show; "Which campaigns work" renamed, "It should be all the campaigns listed"; and a "weird outline" on a Reports filter when it is clicked.

- **Products** (`ProductsView`, `loadProducts`): one card per product (PHH, Acubooth and Glynac always; another only when it has figures), each led by meetings held and how that moved, then meetings booked, replies with reply rate, outreach sent and interested contacts. Below, "Interest in each product": CRM contacts whose product interest names it today, how many are Tier 1, the share contacted in the period (with the period before), and the calls whose form discussed it. It follows the period, pod, FO and outreach. Outreach for a campaign with two products counts for both; a meeting counts for the products it was tagged with. The Campaigns tab's "By product" tiles went, as Products says it better.
- **From and To** (`TierMoveFilter`, `parseMove`): either side may stay at any tier ("2-", "-3", "2-3" in the address); Moved up or down narrows further and its counts follow; Clear sits beside them. With nothing to show the list says what was asked ("No contacts moved from Tier 4 to Tier 1 in this period"), and the same tier on both sides says to pick two.
- **All campaigns**: every campaign with work in the period and every campaign running now, even with nothing yet.
- **A filter shows focus once**: the box's own ring. The app-wide keyboard outline also drew a dark box 4 px outside the select, across its name; it is off on Reports' filters and date boxes.
- **Seen on production after the deploy**: "Meetings booked" read 0 for every product, though meetings were held, because a booking counted only through its call's campaign and most bookings are on calls in no campaign. A booking now counts for the products discussed on the call that booked it (its form), else its campaign's. And with five products named (the CRM's interest list also has Tollbooth and Acumen Consulting), the cards are the three the team sells plus any other with results in the period; one known only from contacts' interest stays a row in the table.
- **What was left of Accounts' wait was the page itself, not its reads.** After the fixes above its reads took 0.2 s, but a click still took 0.8 to 1.8 s: the page sent was 290 KB for 100 accounts (People: 79 KB), 2,800 elements and 300 small scripts (an expandable "+N" list in each of three columns of every row), and the server took 1.4 s to finish sending it. Accounts shows fifty a page now, and pods and products are plain type with the rest named on hover; FOs keep their expandable list.

## Products reads as rows with bars; My notifications leaves the sidebar (owner, 5 December 2026)

The owner: "I want the product tab in reports section to be redesigned, to look better and easier to follow and be bit more visual. Also, remove the 'My notifications' in the side panel."

- **Products is two cards, a row per product in the same order in both, one bar per row** (`ProductsView`), the shape Team already has. *Results by product*: meetings held as a bar on a scale the rows share, how that moved, then meetings booked, replies, reply rate and outreach sent as plain figures. *Interest in each product*: the interested contacts as one bar in two parts, contacted in the period and not yet, so size and reach read at once; then the share contacted, Tier 1 and discussed on calls. The cards are gone: five cards left one alone on its row, and a list of figures per card made the reader hop between cards to compare products. Each figure shows once (interested contacts was in both places). Rows follow the same rule the cards did: the three products the team sells always, another only with results; one known only from interest is in the interest card alone. Both tables give Product the same width so their bars start level. No share of a whole across products (outreach for two products counts for both, so shares would not add up) and no funnel per product (meetings held can exceed booked or sent, as a meeting is tagged by hand).
- **"My notifications" is no longer under your name in the sidebar.** The page is still one click from the bell ("Email me"), found by search ("notif"), and linked at the foot of every notification email.

## Replies answer our outreach; meetings booked count as the scoreboard counts (owner, 5 December 2026)

Seen on production: over three months Reports read 4,459 replies to 1,346 pieces of outreach (a 331% reply rate; in November the "No pod" row had 695 replies to 156 sent), and 1 meeting booked while the Meetings scoreboard counted 18 in Alisa's pod in November alone. Replies took every message a contact sent us; meetings booked took only post-call forms with "Meeting booked". The owner: "Yes fix them."

- **A reply answers a piece of our outreach** (`replyRows`, metrics.ts). Outreach is what Outreach sent counts (steps done, next steps done, outbound calls), plus a teammate's own LinkedIn request or message the Console saw. The first message back from that person on any channel within 30 days (`REPLY_WINDOW_DAYS`) is its reply; later messages in the same conversation answer nothing new; one piece is answered once. The reply counts for that piece's rep, pod and campaign, so it lands in the row of what it answers and no row replies more than it sent. A cold contact and its CRM twin are one person. A step marked done up to an hour after the answer came is still what it answers (reps click Done after sending). The 30 days before the period are read too, so a conversation answered before it is not counted again in it.
- **When no outreach explains it, a message still counts when one of our campaigns was running for that person** (started by that day, not yet ended), once per enrollment, for that campaign. Reps click Done after sending, and an answer that comes first ends the sequence before the step is ever done; an enrollment answered through one of its steps is answered.
- **"They replied" in Tasks always counts** (N031), for that sequence; so does the tracked email such a mark was joined to (S8).
- **A call they picked up is still a reply**, for the rep who made it, as before, and it is that call's one answer.
- **Home's board reads three more times** (Outreach sent's reads over the week and the 30 days before): 31 queries, still the same however many rows; the query budget's ceiling moved with it.
- **Meetings booked are the meetings that count** (`bookedRows`: approved, or recorded, `COUNTED_WHERE`) **on the day they take place**, credited to whoever booked them, as the scoreboard counts them. Cadence never sees the day a meeting was booked: on production every one of the 37 meetings was entered after it took place, with its recording. Cold bookings are still post-call forms with "Meeting booked" (cold contacts have no meetings in Meetings), and the cold funnel's Meeting booked stage reads them.
- **Meetings held follow the same rule** up to today: a meeting waiting for its Sales Leader's approval counts once approved, as on the scoreboard and in the CRM. Held read 26 for November with 7 of them still waiting; booked must never read fewer than held for the same days. For a period that ends today the two read alike; booked also counts a meeting later in the period.
- **Calls says "Booked on calls"** for its post-call-form figure, which stays what calls booked, so it no longer reads as a second "Meetings booked".
- Products: a meeting counts for the products it is tagged with; outreach for its campaign's; a reply for those of the outreach it answers. This replaces 4 December's "a booking counts for the products discussed on the call that booked it" for CRM meetings.

## Not a sales call; a firm's line named (owner, 8 December 2026)

Alyssa rang The Brasserie (a restaurant, booking the Kirk Baker lunch) six times between 23 November and 7 December. Each call's form asked who the prospect was, and the oldest waiting form blocked every call after it. The owner: "the proper fix ... please do that".

- **Not a sales call, at any age.** The rep marks a waiting call from its form (under "Who did you speak to?", and in the form's footer); a Sales Leader or Pod Manager of the call's pod, or an admin, marks any call with no filled form, closed without one included, from the call page. It counts nowhere (it sets `discardedAt`, which every count and queue already leaves out), its touch goes, the step it was for stays open, and what it was is kept on the call for leaders. A call whose form was filled in was a sales call and stays one. An unmatched call can take the rep's other waiting calls to the same number with it. Discard (a call made by mistake, within a day) is unchanged.
- **A firm's line names the firm.** When everyone a shared line rings works at one firm, the waiting notice, the Call button's block, the form and the call page say "Dahring | Cusmano and Associates (firm line)" instead of the number.
- Alyssa's six Brasserie calls were closed without a form on production the same day, at the owner's request, and once this shipped, marked Not a sales call, so they count nowhere.

## Import contacts with Cadence AI (owner, 8 December 2026)

The owner: "when someone starts a campaign, I want them to be able to upload a file, csv, text, whatever, and there is an AI model that knows exactly what to do ... it might even be an image. This should also be available in general in the cold outreach section." Then: "the model is open source, we will provide API ... it should be versatile and the model should know what this is about ... the cap is 500 people max ... assign themselves as the owner, or FOs from their pod ... equally or by some system at scale ... in a window ... only applies once they confirm ... without ownership, they cannot submit or close this window."

- **Any OpenAI-compatible model server** (vLLM, Ollama, LM Studio, llama.cpp, or a hosted one). An admin enters its address, model, optional picture model and optional key in Settings > Cadence AI; `CADENCE_AI_URL`, `CADENCE_AI_KEY`, `CADENCE_AI_MODEL`, `CADENCE_AI_PICTURE_MODEL` win when set. Save asks the model a test question first. http is allowed only for a server on the team's own network (localhost, a private address, a one-word service name, *.internal, *.local). Nothing is assumed about the model: JSON mode is dropped when the server refuses it, a reasoning model's `<think>` block is cut off, an answer is asked for again once when its shape is wrong, and an answer cut short is never used (the part is read again in halves).
- **The model reads; Cadence decides.** A table: the model maps its columns from the first rows and Cadence applies the map to every row, so it can neither drop nor invent a row. Anything else (text, PDF, Word, a web page, an email, a picture): the model lists the people part by part, and every email, phone, LinkedIn address and name it gives is looked for in the part it read; one the file does not hold is taken out and said. Each person is then judged as a Bellwether push is: suppression list, opted-out twin, our own people, blocked firms, Do not contact in the CRM, already in the CRM, already in Cold outreach, the same name at the firm, a repeat within the file.
- **One window, four steps, nothing added before the last.** File, People (tick, untick, correct), Owners, Confirm. It cannot be clicked or escaped away; before the end the only way out is Discard, which adds nothing. Every new contact needs an owner before the window goes on.
- **Owners**: the importer (not an admin: admins never own cold contacts), or FOs of one of the importer's pods (an admin: any pod; a campaign: its pod), shared evenly, fewest contacts first, or by numbers typed for each; people from the same firm stay with one FO unless unticked. The server checks every owner again at confirm.
- **At most 500 people at once**, in the window and on the server. A table over 5,000 rows, text over about 80 pages and files over 15 MB are refused with what to do instead.
- **In a cold campaign**, "Import a file" beside Your contacts: new contacts and people already in Cold outreach join the campaign, and their owners join the FOs who run it.
- **When the model fails**, the importer is told and Biz Ops get one Cadence AI ticket, kept up to date, closed by the next read that works or by an admin changing the settings. No model connected is no ticket: the window says so.
- **Reading and adding run after the answer, and the window counts.** A slow self-hosted model can take minutes on a part, and 500 contacts took 16 s on a fast machine (more on the small server), so neither waits inside one request. Each holds a lease kept fresh every minute while it works: one that died with a restart says so ("Import the file again"; "confirm again to add the rest"), and nothing it writes late brings back an import that was discarded or given up on. Numbers typed for each FO are the most each gets when fewer turn out new at the moment of adding.
- Imports nobody confirms are deleted after a day; what was uploaded is cleared as soon as it is read. New contacts' history says "Imported from a file with Cadence AI"; their source is From a file.

## Import a file: the CRM and Do not contact, a cap of 300; call forms the dialpad must ask about (owner, 8 December 2026)

The owner, after the first import shipped: "people who are in the CRM should not be added to the cold outreach campaign, they should be shown that. Same for do not contact"; "let's put the cap at 300. This should be a cadence app setting thing"; "show the cadence logo with text that cadence AI is reading it"; and of Alyssa's 31 waiting forms: "they should very clearly know 31 are open without making a mess of our platform, and they should not be able to make calls if more than 1 form is pending to be filled."

- **In the CRM and Do not contact are said in so many words, and never added.** The People step counts them apart ("2 in the CRM · 1 Do not contact") and each such row reads "In the CRM: not added (same email; work them in People)" or "Do not contact: not added (on the suppression list)". They have no tick box and no Edit, and the server ignores any change a window sends for them, so a corrected email can never get someone in. Ours and blocked firms read the same way. Only new people, same-name people and rows that need a name can be corrected.
- **The cap is Settings > Cold outreach, "People one Import a file adds"**: 300, at most 500 (the most tested).
- **While Cadence AI reads or adds, the window shows Cadence's own mark** with "Cadence AI is reading attendees.csv", what it is on, and how far it has got.
- **Every waiting form can be seen**: the notice on every page keeps its count ("31 calls need their form before you can call again.") and gains "See all 31", a list of every waiting call, oldest first, each with Fill in.
- **The dialpad must ask before it dials.** Cadence's own Call button and Log a call already refuse while one form waits: one is one too many, the rule since PLAN 4.6, stricter than "more than one". Alyssa's calls were dialled from the h00ks dialpad, which never asked Cadence. GET /api/v1/call-gate?email=… or ?identity=tw_… (new scope "Call gate") answers mayCall, formsWaiting, the oldest call and the message to show. The h00ks developer adds the check to the dialpad; until then the dialpad can still dial around Cadence.
## Tickets from Bellwether (9 December 2026)

The owner's rule for Cadence (8 December 2026: "errors ... should be converted into tickets automatically for biz ops/admin to deal with") now covers Bellwether too. Bellwether's background jobs name every failure and say who has to act; one that needs a person and stays open half an hour arrives in the Tickets list as kind Bellwether.

- **POST /api/integrations/bellwether/v1/tickets** and **/tickets/close**, behind the same key and status limit as the other Bellwether endpoints. One open ticket per Bellwether key (`bellwether:<job>`): a second raise updates it and counts the raises. Bellwether closes it when the problem clears, with outcome "Working again". Biz Ops may close one by hand; Bellwether raises it again only if the problem comes back after clearing.
- **Nothing is taken as markup.** A link is kept only when it is a path or an https address, "who" is one of nobody, an admin, dev ops, a developer, and every text is cut to its length.
- An older Bellwether never calls these; an older Cadence answers 404, which Bellwether reads as "no tickets yet" and asks again a day later.

## The read API gives a pod's sprint list, tasks, meetings and running campaigns (owner, 11 December 2026)

The Sales Portal's new MSR and SSR read four more lists, under the `reports` scope, each for one pod (`podId` is required) and each counted as Cadence's own screens count it (`src/lib/public-api/pod-reports.ts`, tests in `tests/read-api-reports-v3.test.ts`).

- **`GET /api/v1/reports/sprint-list?podId=&since=`**: the pod's Tier 1 to 3 people (PersonCache podOwner = the pod's value, not deleted), each with its assignee (the user whose Twenty member id is "Assigned To"), when it last moved into its tier (TierChange), and the instant of every touch since `since` (default 100 days, at most 120). A touch is a row of `sentRows` (All outreach) on that person, whoever made it and whichever pod it is credited to; a cold contact that is the person counts as the person (`personKeyOf`). The pod's active users come with it.
- **`GET /api/v1/reports/tasks?podId=`**: each active user of the pod, `overdue` as their Overdue tab and badge count it (`dueCounts`) and `open` all their open work counted the same way, whatever its day (`openWorkByFo`, next to `dueCounts`, which is unchanged). A LinkedIn follow-up with no due day is on no tab and is not counted.
- **`GET /api/v1/reports/meetings?podId=&from=&to=`** (both required, inclusive days): the meetings the meetings resource serves (review APPROVED) where a prospect attendee is one of the pod's people or whoever booked or added it is in the pod, newest first. Never a transcript, notes, analysis or attendee email. The Meetings scoreboard also leaves out a meeting still waiting for its Sales Leader; this list keeps the read API's rule.
- **`GET /api/v1/reports/campaigns?podId=`**: the pod's ACTIVE and PAUSED campaigns, CRM and cold, with `listCampaigns`' own People, Replied and Meetings (the Campaigns list and Reports' running campaigns: the current run; Replied = `repliedAt` set, Meetings = status MEETING). A studio campaign's page counts every run, so the two differ only for a campaign restarted after it stopped. `replyRate` is replies over enrolled (null with nobody), and `byTier` the tier each enrolled person has now; a cold enrollment counts as Tier 4, even one whose contact has moved to the CRM since.

## Who was there, from the Teams attendance list (owner, 15 December 2026)

The owner: "If this is just about getting attendees for a meeting link, including people from the company, then it is as simple as auto filling the participants who are external and people who are from our company (domain acumen-strategy.com, glynac.ai, acubooth.com, tbt.ai, add these as a settings list to add more of them)"; "highlight guest and say they are not in the CRM"; "If you can auto do it instead of adding a button, that's even better but if there is need for button for other cases, add it. We are not removing or replacing existing info but complementing it."

- **The settings list is the one Cadence has**: Settings > Our own email domains (`rules.internalDomains`). tbt.ai joins it, in the defaults and appended once to a saved list (migration `20261215120000_teams_attendance`). That list also decides who may sign in with Microsoft and which way an email went, so tbt.ai addresses now count as ours there too.
- **How the list is found.** A Teams recording in SharePoint or OneDrive leads to its Teams meeting the way its transcript does (S05: the organizer's transcript that started and ended with the recording, `findTeamsMeeting`). Of that meeting's attendance reports, the one whose time holds the recording's start is the occurrence (a weekly meeting keeps one report per week under one meeting id). A recording whose transcript cannot be matched has no list: nothing is filled, and the button says why.
- **Who goes where.** The address, alias or Microsoft id of an active Cadence user is our team; so is a colleague on our domains whose name is exactly one active user's (as transcript speakers are matched). A colleague without Cadence access is listed under Guests by name and address, not external: only active users are found by address, here and whenever a meeting's kept guests are read again (`resolveAttendees`), so a save is never refused for a team member without access. Any other address found in the CRM is a prospect, as the picker offers them (S13). A meeting that has an account keeps it (it is worked out again from the prospects every ten minutes): someone who would change or clear it (another firm, or no firm known while no prospect vouches for the account) joins as a person in the CRM, not a prospect. A meeting without an account takes every prospect Teams shows. Anyone else is a guest; someone who joined with no address is a guest from outside. Note-taking apps (Fireflies, Read.ai, Otter, Fathom, tl;dv...) are left out, by their name when they join without an address and by their domain when they join with one.
- **Complementing, never replacing.** Nobody on the meeting is changed or taken off; matched by user, CRM record, address, or name where either side has no address. A meeting with no account gets its new prospects' company (only while it still has none); one with an account keeps it. New prospects are numbered with their other meetings and Twenty hears of every meeting that moved, as with any change of prospects: a meeting counted as someone's first can become a later one when Teams shows a colleague of theirs from the same firm who had met us before.
- **A form opened before Teams added people does not save over them.** The meeting page and Edit meeting send back who was there when they opened (`attendeesKey`: each person and whether a prospect, so a save that changed only the title changes nothing); a save on an older list is refused with "Reload the page to see them". The check is made again inside the save with the meeting's row held (`holdAttendees`), as Teams' own addition holds it, so the two never interleave; the Baserow merge checks the same way. Both forms start afresh whenever the list changed.
- **Automatic, once per recording link.** After every save (with the transcript, after the answer) and in the worker's hourly pass for meetings of the last thirty days (never asked: at once; then every six hours for two days, then daily). A list added once is not added again for the same link, so someone taken off afterwards stays off; a new link is looked up again.
- **The button** "Check Teams attendance" on a meeting with a Teams recording (for whoever may edit it) adds whoever is missing now: for meetings older than thirty days, or to look again. It says what it added, or why there is nothing.
- **A guest not in the CRM is highlighted** on the meeting ("Not in the CRM"), whether Teams or a person added them.
- **S01 as for transcripts**: the list is used only when the meeting's organizer, the recording's owner, or someone it lists is one of our side the meeting names (its booker, its team, whoever added it or is asking). Every ask is in the audit log (`teams_attendance_fetch`), and every addition (`teams_attendees_added`, with the names).
- **Microsoft** asks for `OnlineMeetingArtifact.Read.All` (application, admin consent) on the sign-in app, beside `OnlineMeetingTranscript.Read.All`; the Teams application access policy transcripts need covers it. Until then Cadence asks nothing, and Settings > Sign-in > Teams attendance says what is missing.
## When Teams cannot fill in Who was there: Cadence tries, then a ticket for Biz Ops (owner, 17 December 2026)

The owner, once the permission was granted: "if for some reason, the meeting doesn't have attendees or something went wrong, you have to try and fix it first and if still not fixed, make a ticket for biz ops with proper description."

- **What counts as not filled.** Any try that does not add the list: the recording cannot be read in SharePoint, no Teams meeting matches it, Teams made no attendance list, nobody named on the meeting is on the list (S01), Microsoft refused for that call, Microsoft did not answer, the list names nobody Cadence can add (only note-takers, or nobody), or Cadence's own error. Each try is counted on the meeting (`teamsAttendanceTries`) with what it saw (`teamsAttendanceProblem`); a try that adds the list resets both.
- **Cadence fixes it first.** It asks again after each save, every six hours for two days and daily for thirty days. When no Teams meeting matches the recording among the transcripts of the recording's owner and the people on the meeting, it also asks the booker's pod colleagues who sign in with Microsoft (once per recording link), in case one of them organized the call; their answer is used only when it is the list itself, and S01 still needs someone named on the meeting to be on the list. Not being allowed to ask, being throttled, and a refusal for every meeting are not tries; a failure is counted only for the recording link it was about.
- **Then a ticket.** After 3 tries spread over at least 12 hours (or at once in the meeting's last days of asking, 28 to 30 days after it), one ticket of kind Teams attendance for that meeting and recording link, with a bell notice to Biz Ops and admins (not emailed, like the Baserow tickets). It says what is wrong, what Cadence tried (how many times and when, whose meetings it looked in, whether the pod was asked, how near the nearest transcript came, Microsoft's last answer) and what to do for that cause. Later failed tries bring it up to date.
- **It closes itself** once the list is added (the worker, or Check Teams attendance after a fix). Biz Ops close it by hand with what they did once Who was there is right; it does not open again for that recording link. A new link is a new matter: the old link's ticket closes and the tries count afresh. A ticket whose meeting is deleted, declined or no longer has a Teams recording closes at the next hourly pass.
- **Teams attendance stopping for every meeting** (a permission taken away once lists had been added, the app refused, a refusal for all) is one ticket of its own after two hours, told apart from meeting tickets by its details, saying who puts it right (an admin of Microsoft 365 for permissions and policies). It closes itself at the first hourly pass Microsoft answers; Biz Ops cannot close it by hand.
## A meeting takes only a meeting recording (owner, 18 December 2026)

The owner: "we should not let people put joining links or any other links. We should only take the type of link we want, which is meeting links." Their picks: recordings from any service; meetings already saved keep their link, and a Baserow row with a refused link waits as a ticket.

- **Taken:** a recording from Teams (a SharePoint, OneDrive or Stream link, the embed code SharePoint hands out included), a Zoom cloud recording (zoom.us/rec/...) or a Google Drive file. Only the Teams ones bring a transcript and Who was there.
- **Refused, with what to paste instead** (`recordingLinkProblem`, src/lib/meetings/providers.ts): join links (Teams, Meet, Zoom), Teams pages, a Drive folder, and every other link: Loom, YouTube, Vimeo, Fathom, Dropbox, a plain media file, any web page.
- **Where:** the meeting form (the reason under the box, and Add meeting stays off; a refused link is not read), every save (Add meeting, Edit meeting when the link changes, Add recording link), and the Baserow import, which holds the row with "Recording Link is not a meeting recording" and its ticket. "Not recorded or in person" is unchanged.
- **Before:** a meeting saved with another link keeps it, and saving it without touching the link works as before. A person's link from the CRM that is not a recording is still offered in the form, which says why it cannot be saved.

## Settings > Sign-in > Teams attendance says exactly why (18 December 2026)

The owner: "Permissions were given but teams attendance is not green." The line said grey after any refusal, including one for a single organizer that the Teams access policy does not cover while every other call was filled. Now it is grey only when Who was there cannot be filled for any call (a permission missing, a wider file permission than Files.Read.All, no token, a refusal for every call), saying which; a refusal for one organizer shows as a note beside green. Beside it: the last 30 days' Teams recordings filled from Teams, those waiting, and open Teams attendance tickets.

## "Already in Cadence": the same recording, at any age, by its library copy too (22 December 2026)

Alyssa could not add her meeting with Lloyd: the form called it her Barrett meeting. Both were stream.aspx links on Alisa's OneDrive, and the check compared the page, not the file after `?id=`. Then the owner pasted Cadence's library copy of an 18 Dec recording and the form let it through.

- **Same recording:** two links are one recording when host, path and the file the link names (`id`, `v`, `uniqueid`, `sourcedoc`) agree (`sameRecording`, src/lib/meetings/link-key.ts), in the form as in the Baserow import. Stored links are searched by the file's name, not the owner's folder.
- **Any age:** a recording is one meeting whenever it was; the one-day window stays for join links only (a personal room hosts many meetings).
- **Library copy:** a link to Cadence's copy in the Meeting Recordings library finds the meeting it was copied for. A library copy cannot fill Who was there: Teams' meeting is found from the original file only.

## No recording twice in the Meeting Recordings library (owner, 22 December 2026)

The owner: "we can't have duplicates." A copy Microsoft had not finished in three hours was started again with "rename", so a recording could land twice ("Call.mp4" and "Call 1.mp4").

- **Before copying:** the library is asked for a file of the recording's name; with the same size it is the copy, and the meeting plays it. A file of that name with another size is another recording: the copy lands beside it renamed.
- **Copying:** with `conflictBehavior=fail`, so a slow first copy and a retry cannot both land; the next pass finds whichever did.
- **Clean-up, once a day:** a file whose name (less Microsoft's " 1") and size match a file a meeting plays (by id, or by address for older meetings), and that no meeting plays, is deleted. It goes to the site's recycle bin, and each removal is in the audit log (`library_spare_copy_removed`). A group no meeting plays is left alone.

## Who was there from Teams, when the link is pasted (owner, 23 December 2026)

The owner tested the attendance fill by pasting a link and saw nothing happen: the list was only read after the save, and a meeting cannot be saved without a prospect.

- **On paste:** the form reads the call's Teams attendance list beside its transcript and fills in our team and the prospects (the same matching as after a save, `peopleOnList`). Guests and colleagues without Cadence access are named in the form and added by the save. Nothing is written but the audit entry (`teams_attendance_fetch`, entity `pasted-link`).
- **S01:** asked for whoever adds it, who booked it and the team chosen so far, as after a save.
- **Always says what happened:** filled, not on the call (asked again after the save), no attendance list yet, or the call not found in Teams. A call is found through its transcript, so a call with no Teams transcript gets no list; the form says so.
- **Taken off stays off:** whoever the form filled in from the list and was taken off before saving is kept with the link (`teamsAttendanceSkip`) and not added back by the save or the hourly pass; only the meeting's "Check Teams attendance" button adds them back. A new link takes back the people the previous link filled.

## Anyone with Cadence reads a call's attendance and transcript (owner, 23 December 2026)

The owner, asked why the list and the transcript were used only when someone the meeting named was on the call: "the rule should be that anyone with cadence can do it." Those adding meetings are rarely on the call.

- **S01 is replaced** for Teams transcripts and attendance lists. Anyone who may add or edit meetings gets the transcript and the attendance list of any Teams recording they paste or save, whoever the meeting names. Before, Cadence used them only when someone named on the meeting (booker, team on the call, whoever added it or asked) organized the call, owned the recording or was on the list.
- **What is given up:** someone with Cadence access can paste the link to any company recording and read who attended and what was said, even a call they could not open themselves. That was the reason for S01.
- **What stays:** every ask is in the audit log with who asked (`teams_transcript_fetch`, `teams_attendance_fetch`), the recording itself still plays only with the viewer's own access to the file, and the people a meeting names still help find the call (one of them may have organized it).
- **Asked again when Booked by or the team changes:** when Teams has not found the call for a pasted link (or Microsoft did not answer), the form asks again once Booked by or our team on the call changes, after the picking settles. The call is looked for among the meetings of the recording's owner and of whoever the form names, so a recording kept in a shared library is found once its organizer is named.
- **Held back before:** meetings whose transcript the old rule held back are asked once more by the hourly pass, whatever their age; attendance lists of the last thirty days are asked again on their usual schedule. Tickets raised for "nobody named was on the call" close themselves once the list is added.

## Calls recorded without a Teams transcript (owner, 23 December 2026)

Cadence found a Teams call only through its transcript, so a call recorded without transcription got no attendance list. The owner: "We can do that, just tell me what to do."

- **The recordings list:** when no transcript matches, Cadence asks Microsoft for the same people's recordings (`getAllRecordings`, Graph v1.0) and matches one the way it matches a transcript (S05: the video's length within a minute, its start within five minutes of the file's date, exactly one). The call's meeting id then leads to its attendance list. Such a call has no transcript, so none is fetched.
- **Needs one more permission:** `OnlineMeetingRecording.Read.All` (application), granted by a Microsoft 365 admin on the app Cadence signs in with. The Teams application access policy already in place for transcripts covers it (the policy is per app, not per API). Until it is granted Cadence never asks for recordings, and Settings > Sign-in > Teams attendance says what is missing; the line goes once it is granted.
- **A refused recordings list is not a refusal:** it only means the call is not found that way. It never stops attendance lists or transcripts.
- **Tickets** for a call not found say how many transcripts and recordings Teams listed around it.

## Undo of a bulk Do not contact (owner, 30 December 2026)

The SEO Pod's automation sent Bellwether a list with the reason "do not email", and Cadence opted out 1,099 CRM people, 38 clients among them: a Do not contact from Bellwether covers every channel (contract 1.1), so the CRM got Do Not Disturb and lost each Next Action. The owner had the automation's key revoked and asked for an undo.

- **One incident.** `POST /api/admin/undo-bulk-opt-out` took back that sender's opt-outs of that day, 25 people at a time. Everyone was undone and checked the same day, so it is gone since 31 December (next section).
- **Put back:** Cadence's flag, the suppression rows that request wrote (found by the request, as most carry no person), what Bellwether reads about the person, and the next action it cancelled. In the CRM: Do Not Disturb, only where Cadence set it, and a Next Action only the CRM had, read from its timeline.
- **Never undone:** someone who asked on a call, or whom anyone else marked in Bellwether; an older entry on the list; a Next Action set since.
- **Bellwether's own list** is lifted there: a lift here does not reach it.
- **Two CRM records of one person** share a key (a LinkedIn link, an email). Released one at a time, the key stayed for the other and Cadence's check of the list blocked the first again (one pair of 1,099). People named together are now released together, someone blocked again that way is still listed, and so is anyone with an entry of that run left on the list.

## A Do not contact in Bellwether stays there, and any can be undone fully (owner, 31 December 2026)

The owner, on how one automation's list in Bellwether reached 1,099 people in the CRM: "Bellwether should never be talking to CRM and only talks to cadence when someone pushes a contact to cadence or cadence asks something." And: "I only care about DND when moving. Otherwise, that data can stay in bellwether."

- **The way in is closed.** `POST /contacts/suppress` (contract 14.15) answers 410 and changes nobody. A mark set in Bellwether stops a move to Cadence and does nothing else. Someone marked there who is already in Cadence is still worked until someone marks them here. This replaces B003 and the part of D4 about marks set in Bellwether.
- **An admin can undo any Do not contact**, from the person's or the cold contact's page ("Allow contact again"), whatever set it, with no reason asked. Before, only a post-call form's could be lifted. The confirm first says who else asked and when, which other records of the person come back with them, and what returns. An erasure is never undone, nor is anyone sharing a detail with someone erased.
- **All of it comes back:** Cadence's flag, their entries on the suppression list, what Bellwether reads, the next step it cancelled, and in the CRM Do Not Disturb (only where Cadence set it) and the Next Action. An opt-out now keeps in the log the CRM Next Action it clears; for older ones the CRM's timeline is asked. A newer next step is never written over. Campaigns do not restart.
- **Every record of one person together.** Two CRM records, or a CRM person and a cold contact, that share an email, LinkedIn, CRD or direct phone block each other again if one is left behind (seen on 30 December). When something else still holds them, nothing changes and the answer says what.
- **Biz Ops** still lift only a form opt-out, from its ticket; that gives the next step back too.
- **CRM writes that waited** (the CRM was down) are dropped when the person was undone, or blocked again, in the meantime.
- **Cleaned up:** the entries the 30 December run left on the suppression list, for addresses nobody in Cadence holds (migration `20261231120000_bellwether_marks_30dec`). Every other entry stays.
