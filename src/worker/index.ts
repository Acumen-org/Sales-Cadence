import 'dotenv/config';
import { backfillMeetingsToCrm, meetingSchemaShape, missingMeetingTags, missingTagsNowInCrm } from '../lib/meetings/crm';
import { backfillTeamsTranscripts } from '../lib/meetings/teams-transcript';
import { backfillTeamsAttendance } from '../lib/meetings/teams-attendance';
import { MEETINGS_CHANGED_KEY, checkMeetingsInCrm } from '../lib/meetings/crm-check';
import { backfillSharePointPlayers } from '../lib/meetings/sharepoint-player';
import { removeSpareCopies, runLibraryCopies } from '../lib/meetings/library';
import { runBaserowImport } from '../lib/baserow/import';
import { retryFailedWrites, sweepUnwrittenSyncs } from '../lib/engine/sync-retry';
import { pruneActivityEvents, sweepUnprocessedEvents } from '../lib/engine/ingest';
import { prisma } from '../lib/db';
import { env } from '../lib/env';
import { SYSTEM_ACTOR } from '../lib/audit';
import { pruneReadApiLog } from '../lib/public-api/keys';
import { purgeExpiredSessions } from '../lib/auth/session-purge';
import { runSchedulerTick } from '../lib/engine/tasks';
import { launchScheduledCampaigns } from '../lib/engine/campaigns';
import { syncContinuously } from '../lib/continuous-sync';
import { reconcile } from '../lib/engine/reconcile';
import { snapshotScorecard } from '../lib/enrichment-work';
import { getTwentyClient } from '../lib/twenty';
import { workspaceTimezone } from '../lib/workspace';
import { syncNextActions } from '../lib/next-actions';
import { runMoveQueue } from '../lib/sandbox/move';
import { CLEANUP_EVERY_MS, cleanupSandboxCrmPeople } from '../lib/sandbox/crm-cleanup';
import { cancelNonReplyTasks, closeOwnerlessFollowUps } from '../lib/linkedin/follow-ups';
import { syncH00ksNumbers } from '../lib/calls/h00ks';
import { runCrmCheck } from '../lib/sandbox/crm-check';
import { backfillPhoneE164, runSandboxRetention } from '../lib/sandbox/retention';
import { purgeOldPushes, sweepStuckPushes } from '../lib/sandbox/bellwether-api';
import { importTwilioCalls } from '../lib/calls/import';
import { runGraphMail } from '../lib/mail/graph-mail';
import { COLD_OUTREACH_BACKFILL, runColdOutreachBackfill } from '../lib/outreach/backfills';
import { runBellEmail } from '../lib/bell-email/run';
import { APPROVAL_BACKFILL, askForMeetingsSince, takeWaitingOutOfCrm, WAITING_OUT_OF_CRM } from '../lib/meetings/approval';
import { nightlyLookbackDays, nightlyLoop } from '../lib/nightly';
import { getSettings } from '../lib/settings';
import { ringHealth } from '../lib/outreach/health';
import { coldOutreachReleaseOnce } from '../lib/outreach/release';
import { runLinkedInPass } from '../lib/linkedin/pass';
import { beatWorker } from '../lib/worker-heartbeat';
import { setCrmRequestPriority } from '../lib/twenty/pace';
import { LEASE_RENEW_MS, newLeaseHolder, releaseWorkerLease, takeWorkerLease } from '../lib/worker-lease';

const config=env();
const log=(message:string,extra?:unknown)=>console.log('[worker '+new Date().toISOString()+'] '+message,extra??'');
let running=false;let lastSync=0;let lastPurge=0;let stopping=false;let unwrittenAt=0;
/**
 * The nightly catch-up, which the docs have always promised and nothing ran: continuous sync
 * follows a watermark, so an event Twenty never delivered is never noticed. Once a day, in the
 * small hours of the workspace's own clock, the last few days of activity are re-scanned and the
 * person cache is refreshed in full; then the cold outreach CRM check and retention run.
 *
 * N087: they run in a loop of their own (src/lib/nightly.ts), beside the tick, so imports, forms,
 * moves and launches keep their pace while a long CRM check runs. While the nightly talks to the CRM
 * (reconcile, cache refresh) the tick's continuous sync skips its turn rather than racing it. Each
 * run records its start, end and how long each job took under its own marker (B214), which a restart
 * reads, so a finished day is never repeated and a missed one runs at the next tick after the hour.
 */
const nightly=nightlyLoop({hour:config.RECONCILE_HOUR,log,jobs:()=>{
 const now=new Date();
 return [
  // P31: back over every day since the last finished run, not only the fixed look-back, so a worker down for a week leaves no gap.
  {name:'nightly reconcile',crm:true,run:async()=>reconcile({actor:SYSTEM_ACTOR,now,days:await nightlyLookbackDays(now,(await getSettings()).rules.reconcileLookbackDays)})},
  // N13: no full cache listing here: the continuous sync makes its own once a day, resumably (N01).
  {name:'enrichment scorecard snapshot',run:()=>snapshotScorecard(now)},
  // Sandbox contacts Twenty gained after the push: flagged, outreach stopped (crm-check.ts).
  // Each run is recorded for Settings > Cold outreach (B168), failed or not; one an admin started is not run twice at once.
  {name:'sandbox crm check',run:async()=>{const result=await runCrmCheck({now,by:'nightly'});if(result.error)throw new Error(result.error);return result.stats;}},
  // Cold outreach retention, always on: contacts nobody works, moved contacts past the undo window, and
  // the record of what it would remove in the next 30 days (Settings > Cold outreach).
  {name:'sandbox retention',run:()=>runSandboxRetention(now)},
  {name:'bellwether push keys forgotten',run:()=>purgeOldPushes(now)},
  {name:'read api log pruned',run:()=>pruneReadApiLog(now)},
  // N21: CRM events past the retention (needs-review ones stay until someone looks).
  {name:'crm events pruned',run:()=>pruneActivityEvents(now)},
 ];
}});
/**
 * Every 2 minutes: reps' numbers copied from h00ks, then calls read from Twilio (read only), and the sales mailboxes read through Graph
 * when GRAPH_MAIL_ENABLED is set. Moves to the CRM go at every tick, paced under Twenty's limit.
 * Every 5 minutes: the sandbox CRM cleanup (src/lib/sandbox/crm-cleanup.ts).
 */
let callsAt=0;let mailAt=0;let bellEmailAt=0;let crmCleanupAt=0;let healthAt=0;
/** M31: calls are read first in each pass, so forms open within the 2 minutes the screen promises whatever runs after. */
async function callsImport(now:number){
 if(now>=callsAt){callsAt=now+120_000;try{const synced=await syncH00ksNumbers();if(synced.ran&&(synced.changed.length||synced.identitiesAdded||synced.error))log('h00ks numbers',{changed:synced.changed.map((c)=>`${c.name}: ${c.from??'none'} -> ${c.to??'none'}`),identitiesAdded:synced.identitiesAdded,unmatched:synced.unmatched.length,error:synced.error});}catch(error){log('h00ks numbers failed',error);}try{const stats=await importTwilioCalls();if(stats.ran&&(stats.created||stats.forms||stats.recordings||stats.error))log('twilio import',stats);}catch(error){log('twilio import failed',error);}}
}
async function sandboxJobs(now:number){
 try{const moved=await runMoveQueue({pauseMs:1500,autoRetry:true});if(moved.done||moved.failed||moved.dryRun)log('moves to CRM',moved);}catch(error){log('moves to CRM failed',error);}
 // Every 5 minutes: people Twenty's mail or calendar sync created for sandbox contacts, removed when nobody worked them.
 // B012: a Bellwether push cut off part-way (a restart, the database gone) is marked failed; its retry runs it again.
 if(now>=crmCleanupAt){try{const swept=await sweepStuckPushes();if(swept)log('bellwether pushes swept',swept);}catch(error){log('bellwether push sweep failed',error);}}
 // Every 5 minutes: "Reply to their email" tasks that are not replies to us (newsletters, no-reply, never emailed) close.
 if(now>=crmCleanupAt){try{const n=await cancelNonReplyTasks();if(n)log('reply tasks that were not replies cancelled',n);}catch(error){log('reply task check failed',error);}}
 // Every 5 minutes: a follow-up nobody holds goes to the person's owner, else closes (owner, 4 Dec 2026: no replies waiting for an owner).
 if(now>=crmCleanupAt){try{const n=await closeOwnerlessFollowUps();if(n)log('follow-ups nobody owned cancelled',n);}catch(error){log('ownerless follow-up check failed',error);}}
 if(now>=crmCleanupAt){crmCleanupAt=now+CLEANUP_EVERY_MS;try{const stats=await cleanupSandboxCrmPeople();if(stats.removed||stats.kept||stats.dryRun||stats.errors)log('sandbox CRM cleanup',stats);}catch(error){log('sandbox CRM cleanup failed',error);}}
 // Every 5 minutes: the health card (PLAN 4.7); a line that turns amber rings the admins once.
 if(now>=healthAt){healthAt=now+300_000;try{const rang=await ringHealth(new Date(now));if(rang.length)log('health card amber',rang);}catch(error){log('health check failed',error);}}
 // Every minute: the bell by email (owner, 21 Nov 2026; off until Settings turns it on).
 if(now>=bellEmailAt){bellEmailAt=now+60_000;try{const stats=await runBellEmail(new Date(now));if(stats.instant||stats.digests||stats.failed)log('bell emails',stats);}catch(error){log('bell emails failed',error);}}
 if(now>=mailAt){mailAt=now+120_000;try{const stats=await runGraphMail();if(stats.ran&&(stats.sent||stats.replies||stats.bounces||stats.possibleBounces||stats.alerts||stats.resets||stats.errors.length))log('graph mail',stats);}catch(error){log('graph mail failed',error);}}
}
/** Once: E.164 copies of the phones already cached, so calls and pushes match CRM people by number. */
let phoneBackfillChecked=false;
async function phoneE164Backfill(){
 if(phoneBackfillChecked)return;phoneBackfillChecked=true;
 const key='phoneE164Backfill20261103';
 if(await prisma.setting.findUnique({where:{key}}))return;
 try{const updated=await backfillPhoneE164();log('phone numbers in E.164',updated);await prisma.setting.upsert({where:{key},create:{key,value:{at:new Date().toISOString(),updated}},update:{value:{at:new Date().toISOString(),updated}}});}catch(error){log('phone backfill failed',error);}
}
/**
 * Once, after the cold outreach release: old opt-outs re-hashed under the wider keys, and the
 * suppression list run again against the CRM copy in lower case (src/lib/outreach/backfills.ts). Each
 * step is idempotent, so a run that fails part way simply runs again at the next start.
 */
let coldOutreachBackfillChecked=false;
async function coldOutreachBackfill(){
 if(coldOutreachBackfillChecked)return;coldOutreachBackfillChecked=true;
 if(await prisma.setting.findUnique({where:{key:COLD_OUTREACH_BACKFILL}}))return;
 try{const stats=await runColdOutreachBackfill();log('cold outreach backfill',stats);const value={at:new Date().toISOString(),...stats};await prisma.setting.upsert({where:{key:COLD_OUTREACH_BACKFILL},create:{key:COLD_OUTREACH_BACKFILL,value},update:{value}});}catch(error){log('cold outreach backfill failed',error);}
}
/**
 * Once (owner, 21 Nov 2026): every meeting from 1 November with no recording link waits for its Sales
 * Leader's approval, those saved before approvals began too (src/lib/meetings/approval.ts). Idempotent,
 * so a run that fails part way runs again at the next start.
 */
let meetingApprovalBackfillChecked=false;
async function meetingApprovalBackfill(){
 if(meetingApprovalBackfillChecked)return;meetingApprovalBackfillChecked=true;
 if(await prisma.setting.findUnique({where:{key:APPROVAL_BACKFILL}}))return;
 try{const stats=await askForMeetingsSince();log('meetings sent for approval',stats);const value={at:new Date().toISOString(),...stats};await prisma.setting.upsert({where:{key:APPROVAL_BACKFILL},create:{key:APPROVAL_BACKFILL,value},update:{value}});}catch(error){log('meeting approval backfill failed',error);}
}
/**
 * Once (owner, 21 Nov 2026): meetings waiting for approval leave the CRM and lose their number until
 * approved; their prospects' other meetings are numbered again. Runs after the approval backfill.
 */
let waitingOutOfCrmChecked=false;
async function waitingOutOfCrm(){
 if(waitingOutOfCrmChecked)return;waitingOutOfCrmChecked=true;
 if(await prisma.setting.findUnique({where:{key:WAITING_OUT_OF_CRM}}))return;
 try{const stats=await takeWaitingOutOfCrm();log('waiting meetings taken out of the CRM',stats);const value={at:new Date().toISOString(),...stats};await prisma.setting.upsert({where:{key:WAITING_OUT_OF_CRM},create:{key:WAITING_OUT_OF_CRM,value},update:{value}});}catch(error){log('waiting meetings out of the CRM failed',error);}
}
/**
 * Once, after the backfill: the rest of the release's clean-up of the data since 3 Nov (PLAN 9.7):
 * work given back to its owner, opt-outs and campaigns put right, the rest listed in Settings > Cold
 * outreach (src/lib/outreach/release.ts). A run cut short runs again at the next start.
 */
let coldOutreachReleaseChecked=false;
async function coldOutreachRelease(){
 if(coldOutreachReleaseChecked)return;coldOutreachReleaseChecked=true;
 try{const report=await coldOutreachReleaseOnce();if(report)log('cold outreach release clean-up',{drift:report.drift.contacts,optedOut:report.movedWhileOptedOut.count,ended:report.endedForInactive.count,duplicates:report.duplicates.count,bounces:report.doubtedBounces.count});}catch(error){log('cold outreach release clean-up failed',error);}
}
/**
 * Once: the last two weeks of notes and emails are read again. Logged calls and emails whose person
 * Twenty attached a moment late were set aside as "on no contact" and never read again; now they
 * are, and each closes the step that was open when it happened.
 */
let evidenceRescanChecked=false;
async function evidenceRescan(now:Date){
 if(evidenceRescanChecked)return;evidenceRescanChecked=true;
 const key='evidenceRescan20261009';
 if(await prisma.setting.findUnique({where:{key}}))return;
 try{const stats=await reconcile({days:14,only:['notes','messages'],reread:true,actor:SYSTEM_ACTOR,now});log('evidence rescan',stats);await prisma.setting.upsert({where:{key},create:{key,value:{at:now.toISOString(),stats}},update:{value:{at:now.toISOString(),stats}}});}catch(error){log('evidence rescan failed',error);}
}
/**
 * Every meeting already in Cadence is written to Twenty again whenever what Cadence writes changes:
 * a new release (the version below) or a field the CRM admin added to Meetings or Meeting contacts.
 * Checked at start and each hour, so a field added in Twenty fills in for old meetings within one.
 */
const MEETINGS_RELEASE='20261029';
let meetingsBackfillAt=0;
async function meetingsBackfill(now:number){
 if(now<meetingsBackfillAt)return;meetingsBackfillAt=now+3_600_000;
 const key='meetingsToTwentyShape';
 try{
  const schema=await (await getTwentyClient()).meetingSchema();
  if(!schema)return;
  const shape=`${MEETINGS_RELEASE}|${meetingSchemaShape(schema)}`;
  const row=await prisma.setting.findUnique({where:{key}});
  if((row?.value as {shape?:string}|null)?.shape===shape)return;
  const written=await backfillMeetingsToCrm({all:true,pauseMs:1000});if(written===null)return;
  log('meetings written to Twenty',written);
  const value={at:new Date().toISOString(),written,shape};
  await prisma.setting.upsert({where:{key},create:{key,value},update:{value}});
 }catch(error){log('meetings backfill failed',error);}
}
/**
 * Twenty holding every meeting as Cadence wrote it, numbered: every ten minutes, at the next tick
 * after Twenty reports a change to a meeting, and tick after tick while writes are still waiting
 * (src/lib/meetings/crm-check.ts).
 */
let meetingsTwentyAt=0;let meetingsTwentyRan=0;
async function meetingsWithTwenty(now:number){
 const flagged=await prisma.setting.findUnique({where:{key:MEETINGS_CHANGED_KEY}});
 const changedAt=Date.parse(String((flagged?.value as {at?:string}|null)?.at??''));
 if(now<meetingsTwentyAt&&!(changedAt>=meetingsTwentyRan))return;
 // S22: a change reported by Twenty (often Cadence's own write coming back) or writes still waiting
 // bring the full check forward, but never closer than two minutes after the last one.
 if(now-meetingsTwentyRan<120_000)return;
 meetingsTwentyRan=now;meetingsTwentyAt=now+600_000;
 try{const stats=await checkMeetingsInCrm();if(stats&&(stats.linked||stats.written))log('meetings checked in Twenty',stats);if(stats?.waiting)meetingsTwentyAt=0;}catch(error){log('meetings check in Twenty failed',error);}
}
/** Each hour: recent Teams recordings without a transcript ask Microsoft for theirs. */
let teamsTranscriptsAt=0;
async function teamsTranscripts(now:number){
 if(now<teamsTranscriptsAt)return;teamsTranscriptsAt=now+3_600_000;
 try{const found=await backfillTeamsTranscripts();if(found)log('Teams transcripts fetched',found);}catch(error){log('Teams transcripts failed',error);}
 // Then Who was there from Teams' attendance lists, for the last thirty days' recordings.
 try{const filled=await backfillTeamsAttendance();if(filled)log('Teams attendance added to meetings',filled);}catch(error){log('Teams attendance failed',error);}
}
// While some tag is missing in Twenty, look each hour whether an admin has added one by hand; when
// one has, write the meetings again so it fills in without anyone asking (N14: not every hour regardless).
let meetingTagsRetryAt=Date.now()+3_600_000;
async function meetingTagsRetry(now:number){
 if(now<meetingTagsRetryAt)return;meetingTagsRetryAt=now+3_600_000;
 const missing=await missingMeetingTags();if(!missing.length)return;
 try{
  const schema=await (await getTwentyClient()).meetingSchema();
  if(!schema||!missingTagsNowInCrm(schema,missing))return;
  // S09: paced under Twenty's 100 requests a minute.
  const written=await backfillMeetingsToCrm({all:true,pauseMs:1000});if(written!==null)log('meetings written again for missing tags',written);
 }catch(error){log('meetings tag retry failed',error);}
}
/**
 * Once Microsoft lets Cadence read the team's files: meetings saved earlier with a SharePoint sharing
 * link get SharePoint's player and play in Cadence too. Asked each hour until it does.
 */
let sharePointPlayersAt=0;
async function sharePointPlayers(now:number){
 if(now<sharePointPlayersAt)return;sharePointPlayersAt=now+3_600_000;
 const key='sharePointPlayers20261029';
 if(await prisma.setting.findUnique({where:{key}})){sharePointPlayersAt=Infinity;return;}
 try{const played=await backfillSharePointPlayers();if(played===null)return;log('SharePoint recordings that now play',played);await prisma.setting.upsert({where:{key},create:{key,value:{at:new Date().toISOString(),played}},update:{value:{at:new Date().toISOString(),played}}});sharePointPlayersAt=Infinity;}catch(error){log('SharePoint players failed',error);}
}
/**
 * Meeting recordings copied into the company's Meeting Recordings library (src/lib/meetings/library.ts):
 * each tick follows the copies Microsoft is making and starts the next ones; once a day a spare copy of a
 * recording a meeting plays is taken out (owner, 22 Dec 2026: no duplicates).
 */
async function libraryCopies(now:number){
 try{const r=await runLibraryCopies(now);if(r&&(r.started||r.copied||r.failed))log('meeting recordings library',r);}catch(error){log('meeting recordings library failed',error);}
 try{const removed=await removeSpareCopies(now);if(removed)log('meeting recordings library: spare copies removed',removed);}catch(error){log('meeting recordings library clean-up failed',error);}
}
/**
 * Every 5 minutes: meetings from the Baserow table an n8n workflow fills (src/lib/baserow/import.ts; owner, 2 Dec 2026).
 * Off until Settings > Meetings and email turns it on. What Baserow does wrong (a timeout, a refused token, a missing
 * table) is kept as the connection's last error for Settings, never thrown; a line is logged only when a row moved or
 * the error changed.
 */
let baserowAt=0;
async function baserowMeetings(now:number){
 if(now<baserowAt)return;baserowAt=now+300_000;
 try{const r=await runBaserowImport({now:new Date(now)});if(r.ran&&r.changed)log('meetings from Baserow',{read:r.read,imported:r.imported,duplicates:r.duplicates,skipped:r.skipped,held:r.held,waiting:r.waiting,error:r.error});}catch(error){log('meetings from Baserow failed',error);}
}
/**
 * N18: the CRM sync, the meeting checks and the meeting rewrites run in a loop of their own beside the
 * tick, as the nightly does, so a long one (a full listing, a rewrite of every meeting) never holds
 * up the scheduler, the write retries, moves, call import or mailbox reading.
 */
let crmRunning=false;
async function crmJobs(now:number){
 if(now-lastSync>=config.CRM_SYNC_SECONDS*1000&&!nightly.crmBusy){
   try{await syncContinuously();lastSync=now;}catch(error){log('CRM sync failed',error);}
 }
 // N03: CRM events saved but cut off before processing (a restart, a deploy) are processed now.
 try{const swept=await sweepUnprocessedEvents();if(swept)log('unprocessed CRM events swept',swept);}catch(error){log('event sweep failed',error);}
 await evidenceRescan(new Date(now));
 await meetingsWithTwenty(now);
 await meetingsBackfill(now);
 await meetingTagsRetry(now);
}
function startCrmJobs(now:number){
 if(crmRunning||stopping)return;crmRunning=true;
 void crmJobs(now).catch((error)=>log('CRM jobs failed',error)).finally(()=>{crmRunning=false;});
}
async function tick(){
 if(running||stopping)return;running=true;
 try{
   const now=Date.now();
   // P01: the heartbeat Nomad checks (/api/health/worker). Stamped as each pass starts, so a pass that hangs goes stale.
   try{await beatWorker(new Date(now));}catch(error){log('heartbeat failed',error);}
    await callsImport(now);
    startCrmJobs(now);
   await nightly.poke(new Date(now)).catch((error)=>log('nightly failed to start',error));
   await sharePointPlayers(now);
   await teamsTranscripts(now);
   await libraryCopies(now);
   await baserowMeetings(now);
   await phoneE164Backfill();
   await coldOutreachBackfill();
   await meetingApprovalBackfill();
   await waitingOutOfCrm();
   await coldOutreachRelease();
   await sandboxJobs(now);
   try{const retried=await retryFailedWrites();if(retried.retried)log('twenty write retry',retried);}catch(error){log('twenty write retry failed',error);}
   // N09: CRM writes a click caused that a restart cut off (neither done nor queued) are made now.
   if(now>=unwrittenAt){unwrittenAt=now+300_000;try{const swept=await sweepUnwrittenSyncs(new Date(now));if(swept.tasks||swept.optOuts)log('unwritten CRM writes swept',swept);}catch(error){log('unwritten CRM writes sweep failed',error);}}
   // LinkedIn, as the LinkedIn Console saw it: events in, tasks closed and opened (src/lib/linkedin).
   try{const li=await runLinkedInPass();if(Object.keys(li).length)log('linkedin',li);}catch(error){log('linkedin failed',error);}
   // Next actions: what has not reached Twenty yet, and what people changed there.
   try{const na=await syncNextActions();if(na.pushed||na.failed||na.followed||na.closed)log('next actions',na);}catch(error){log('next actions failed',error);}
   if(now-lastPurge>=3600000){await purgeExpiredSessions();lastPurge=now;}
 }catch(error){log('tick failed',error);}finally{running=false;}
}
/**
 * P03: campaign launch and step generation in a loop of their own, beside the tick, so a long CRM
 * sync, mailbox read, Twilio import or meetings rewrite never holds back a campaign start or a step.
 */
let engineRunning=false;
async function engineTick(){
 if(engineRunning||stopping)return;engineRunning=true;
 try{
   try{await launchScheduledCampaigns({actor:SYSTEM_ACTOR});}catch(error){log('campaign launch failed',error);}
   // P02: a scheduler failure is logged and the rest of the pass still runs.
   try{const stats=await runSchedulerTick({actor:SYSTEM_ACTOR});if(stats.generated||stats.completed)log('scheduler',stats);}catch(error){log('scheduler failed',error);}
 }finally{engineRunning=false;}
}
/** P14: how long a stop waits for the passes in progress; Nomad's kill_timeout (nomad/cadence.hcl) is longer. */
const STOP_WAIT_MS=20_000;
const leaseHolder=newLeaseHolder();
async function main(){
 // N12: the worker's CRM requests are background work: they leave room in the minute for reps' clicks.
 setCrmRequestPriority('background');
 log('Continuous sync every '+config.CRM_SYNC_SECONDS+' seconds; nightly reconcile after '+config.RECONCILE_HOUR+':00 '+workspaceTimezone());
 const every=Math.min(config.WORKER_TICK_SECONDS,config.CRM_SYNC_SECONDS,120)*1000;
 const timers:{list:NodeJS.Timeout[];renew?:NodeJS.Timeout}={list:[]};
 // P14, T35: the stop is heard from the start, also while waiting for the lease or during a long first
 // pass. It waits a bounded time for the passes in progress, gives a nightly run back rather than wait
 // for it, and hands the lease on; the next worker picks everything up.
 const stop=async()=>{
  if(stopping)return;stopping=true;for(const t of timers.list)clearInterval(t);clearInterval(timers.renew);
  log('stopping: waiting for the current pass to finish');
  const until=Date.now()+STOP_WAIT_MS;
  while((running||engineRunning||crmRunning)&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,100));
  await nightly.release().catch(error=>log('nightly release failed',error));
  await releaseWorkerLease(leaseHolder).catch((error)=>log('worker lease release failed',error));
  await prisma.$disconnect().catch(()=>undefined);process.exit(0);
 };
 process.on('SIGTERM',stop);process.on('SIGINT',stop);
 // T19: one worker only. A second copy waits here until the first stops (or its lease runs out).
 let waiting=false;
 while(!stopping){
  try{if(await takeWorkerLease(leaseHolder))break;}catch(error){log('worker lease check failed',error);}
  if(!waiting){log('another worker holds the lease; waiting until it stops');waiting=true;}
  await new Promise(resolve=>setTimeout(resolve,15_000));
 }
 if(stopping)return;
 timers.renew=setInterval(()=>{void takeWorkerLease(leaseHolder).then((held)=>{if(!held){log('another worker took the lease; stopping');void stop();}}).catch((error)=>log('worker lease renewal failed',error));},LEASE_RENEW_MS);
 timers.list=[setInterval(tick,every),setInterval(engineTick,every)];
 void engineTick();await tick();
}
main().catch(error=>{console.error('[worker] fatal',error);process.exit(1);});
