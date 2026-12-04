import { prisma } from './db';
import { workTaskWhere, workWhere } from './subject';
import { effectiveDate, WORKABLE, type TaskChannel } from './tasks-query';
import { followUpScopeWhere } from './linkedin/tasks-view';
import type { LocalDate } from './dates';

export type PersonOverdue = { overdue: number; oldest: LocalDate | null; byChannel: Record<TaskChannel, number> };

const channelOf = (action: string): TaskChannel => (action === 'EMAIL' ? 'EMAIL' : action === 'CALL' ? 'CALL' : 'LINKEDIN');

/**
 * Each person's overdue work as of today, counted exactly as their Overdue tab counts it with them
 * picked and every pod: a campaign step once, on its earliest open action (listTaskGroups), a next
 * step once, a LinkedIn task once. Paused campaigns hold their steps, so those are not counted.
 * For Tasks' "Overdue by person" and the "Overdue now" figure in Reports (owner, 4 Dec 2026).
 */
export async function overdueByPerson(today: LocalDate, foUserIds?: string[]): Promise<Map<string, PersonOverdue>> {
  const who = foUserIds ? { foUserId: { in: foUserIds } } : {};
  const [tasks, nexts, followUps] = await Promise.all([
    prisma.task.findMany({
      where: { AND: [workTaskWhere('all'), WORKABLE, who, { state: 'PENDING' }, { OR: [{ snoozedTo: null, dueDate: { lt: today } }, { snoozedTo: { not: null, lt: today } }] }] },
      select: { foUserId: true, enrollmentId: true, stepId: true, action: true, dueDate: true, snoozedTo: true },
      // A step's actions in their own order, so two due the same day count as the first, every time.
      orderBy: [{ enrollmentId: 'asc' }, { stepIndex: 'asc' }, { actionIndex: 'asc' }],
    }),
    prisma.nextAction.findMany({ where: { AND: [workWhere('all'), who, { state: 'OPEN', dueDate: { lt: today } }] }, select: { foUserId: true, action: true, dueDate: true } }),
    prisma.linkedInFollowUp.findMany({ where: { AND: [followUpScopeWhere({ audience: 'all' }), who, { state: 'OPEN', foUserId: { not: null }, dueDate: { lt: today } }] }, select: { foUserId: true, kind: true, dueDate: true } }),
  ]);
  // A step is one, on the channel and day of its earliest open action.
  const steps = new Map<string, { fo: string; day: LocalDate; action: string }>();
  for (const t of tasks) {
    const key = `${t.enrollmentId}:${t.stepId}`;
    const day = effectiveDate(t);
    const seen = steps.get(key);
    if (!seen || day < seen.day) steps.set(key, { fo: t.foUserId, day, action: t.action });
  }
  const out = new Map<string, PersonOverdue>();
  const add = (fo: string | null, day: LocalDate | null, channel: TaskChannel) => {
    if (!fo || !day) return;
    const p = out.get(fo) ?? { overdue: 0, oldest: null, byChannel: { CALL: 0, EMAIL: 0, LINKEDIN: 0 } };
    p.overdue += 1;
    p.byChannel[channel] += 1;
    if (!p.oldest || day < p.oldest) p.oldest = day;
    out.set(fo, p);
  };
  for (const s of steps.values()) add(s.fo, s.day, channelOf(s.action));
  for (const n of nexts) add(n.foUserId, n.dueDate, channelOf(n.action));
  for (const f of followUps) add(f.foUserId, f.dueDate, f.kind === 'EMAIL_REPLY' ? 'EMAIL' : 'LINKEDIN');
  return out;
}
