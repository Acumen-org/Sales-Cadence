import { NextResponse } from 'next/server';
import { getCurrentUser, toActor } from '@/lib/auth/current-user';
import { prisma } from '@/lib/db';
import { mayOpenDeclined, OPENABLE_MEETING } from '@/lib/meetings/approval';
import { libraryDownloadUrl } from '@/lib/meetings/library';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'private, no-store' };
const refuse = (status: number, error: string) => NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * A meeting's recording for Cadence's own player, so its transcript can follow it (2 December 2026).
 *
 * Only the company's copy in the Meeting Recordings library is served: the owner decided on
 * 19 November 2026 that everyone in the company may watch those. An original in its organizer's
 * OneDrive is not, and keeps playing in SharePoint's frame under the viewer's own Microsoft 365 access.
 *
 * Who may ask is who may open the meeting's page, by the same rule. The answer is a redirect to
 * Microsoft's short-lived address for the file: the file never passes through Cadence, Cadence's
 * token is never sent, and nothing Microsoft says is repeated to the browser.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return refuse(401, 'Sign in first.');
  const { id } = await params;
  const meeting = await prisma.meeting.findFirst({ where: { id, ...OPENABLE_MEETING }, select: { approval: true, bookedById: true, createdById: true, libraryStatus: true, libraryItemId: true } });
  // As the page: a meeting this reader may not open is not there.
  if (!meeting || (meeting.approval === 'DECLINED' && !(await mayOpenDeclined(toActor(user), meeting)))) return refuse(404, 'No such meeting.');
  if (meeting.libraryStatus !== 'DONE' || !meeting.libraryItemId) return refuse(404, 'This recording is not in the company library.');
  const found = await libraryDownloadUrl(meeting.libraryItemId).catch(() => null);
  if (found && 'gone' in found) return refuse(404, 'This recording is not in the company library.');
  if (!found) return refuse(502, 'The recording could not be fetched from the company library. Try again in a moment.');
  return new Response(null, { status: 302, headers: { location: found.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}
