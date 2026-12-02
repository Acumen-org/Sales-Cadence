import type { SessionUser } from '@/lib/auth/current-user';
import { isAdmin, isBizOps, isPodLeader, toActor } from '@/lib/auth/rbac';
import { prisma } from '@/lib/db';
import { formatInstant } from '@/lib/dates';
import { assignableOwners } from '@/lib/outreach/ownership';
import { refOf, subjectHref } from '@/lib/subject';
import { accountViews, needsOwnerItems } from '@/lib/linkedin/tasks-view';
import { followUpSubject, followUpWhy } from '@/components/tasks/linkedin-follow-ups';
import { LinkedInNeedsOwner } from './needs-owner';

/** Cold outreach: cold contacts who answered and have no owner, for whoever may take or give them (owner, 13 Nov 2026: Cold outreach only). */
export async function LinkedInNeedsOwnerSection({ user, scope = 'cold' }: { user: SessionUser; /** crm: the rare CRM person with nobody to give it to, for admins on Tasks. */ scope?: 'cold' | 'crm' }) {
  if (isBizOps(toActor(user))) return null;
  const items = await needsOwnerItems(user, 100, scope);
  if (!items.length) return null;
  const sources = items.flatMap((f) => (f.kind === 'EMAIL_REPLY' && f.sourceId ? [f.sourceId] : []));
  const [owners, accounts, touches] = await Promise.all([
    assignableOwners(user),
    accountViews(items.flatMap((f) => (f.accountId ? [f.accountId] : []))),
    // The reply's subject, so the reader sees what they wrote about before taking them.
    sources.length ? prisma.touch.findMany({ where: { externalId: { in: sources } }, select: { externalId: true, summary: true } }) : [],
  ]);
  const subjectOf = new Map(touches.map((t) => [t.externalId, t.summary.replace(/^(Reply|Auto-reply): /, '')]));
  const rows = items.map((f) => {
    const { name, who } = followUpSubject(f);
    const ref = refOf(f);
    const account = f.accountId ? accounts.get(f.accountId)?.name ?? f.accountId : null;
    const subject = f.sourceId ? subjectOf.get(f.sourceId) ?? null : null;
    // What they sent: an email's subject, or what happened on LinkedIn.
    const what = f.kind === 'EMAIL_REPLY' ? subject ?? 'An email with no subject' : f.kind === 'MESSAGE' ? (f.trigger === 'replied' ? 'Wrote to us on LinkedIn' : 'Accepted our connection request') : followUpWhy(f, user.timezone);
    const via = f.kind === 'EMAIL_REPLY' ? 'Email' : account ? `LinkedIn, ${account}'s account` : 'LinkedIn';
    const at = f.kind === 'MESSAGE' && f.trigger !== 'replied' ? f.link?.acceptedAt ?? f.triggeredAt : f.triggeredAt;
    return {
      id: f.id,
      // A contact saved with only an address is shown by it, as written.
      name: name.includes('@') ? name.toLowerCase() : name,
      href: ref ? subjectHref(ref) : null,
      why: followUpWhy(f, user.timezone),
      what,
      via,
      when: at ? formatInstant(at, user.timezone).split(',')[0] : '',
      company: who?.companyName ?? null,
      podIds: f.sandboxContact?.podId ? [f.sandboxContact.podId] : [],
    };
  });
  const actor = toActor(user);
  return <LinkedInNeedsOwner rows={rows} owners={owners} canTake canGive={isAdmin(actor) || isPodLeader(actor)} />;
}
