import { NextResponse, type NextRequest } from 'next/server';
import { getCurrentUser } from '@/lib/auth/current-user';
import { env } from '@/lib/env';
import { afterResponse } from '@/lib/engine/sync-out';
import { aiConnection, AI_NOT_SET_UP } from '@/lib/ai/connection';
import { decodePasted, decodeUpload } from '@/lib/contact-import/files';
import { importRefusal } from '@/lib/contact-import/owners';
import { createImport, runRead } from '@/lib/contact-import/store';
import { IMPORT_MAX_BYTES } from '@/lib/contact-import/types';
import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * The import window's upload (owner, 8 Dec 2026): a file, or text pasted into the window. A route, not
 * a server action, because a spreadsheet or a photo can be larger than a server action takes. It opens
 * the file, keeps what it holds, answers at once with the import's id, and Cadence AI reads it after
 * the answer has gone; the window asks how it is going.
 *
 * POST only from Cadence's own pages (the session cookie is SameSite=Lax, and the Origin is checked too).
 */
export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Sign in again.' }, { status: 401 });
  const origin = req.headers.get('origin');
  if (origin && new URL(env().APP_URL).origin !== origin && req.nextUrl.origin !== origin) return NextResponse.json({ error: 'Not allowed.' }, { status: 403 });
  const refused = importRefusal(user);
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  if (!(await aiConnection())) return NextResponse.json({ error: AI_NOT_SET_UP }, { status: 409 });
  if (Number(req.headers.get('content-length') ?? 0) > IMPORT_MAX_BYTES + 1024 * 1024) return NextResponse.json({ error: `Files up to ${IMPORT_MAX_BYTES / 1024 / 1024} MB can be imported.` }, { status: 413 });

  let form: FormData;
  try { form = await req.formData(); } catch { return NextResponse.json({ error: 'The upload did not arrive whole. Try again.' }, { status: 400 }); }
  // A campaign's import goes to the campaign's pod, which the importer must be able to use.
  const campaignPod = String(form.get('campaignPodId') ?? '') || null;
  if (campaignPod && user.role !== 'ADMIN' && !user.podIds.includes(campaignPod)) return NextResponse.json({ error: 'You are not in this campaign\'s pod.' }, { status: 403 });
  if (campaignPod && !(await prisma.pod.count({ where: { id: campaignPod, archived: false } }))) return NextResponse.json({ error: 'That pod is no longer in Cadence.' }, { status: 400 });

  const file = form.get('file');
  const pasted = String(form.get('text') ?? '');
  let name = 'Pasted text';
  let decoded;
  if (file && typeof file === 'object' && 'arrayBuffer' in file) {
    name = (file as File).name || 'File';
    decoded = await decodeUpload(name, (file as File).type || '', Buffer.from(await (file as File).arrayBuffer()));
  } else if (pasted.trim()) {
    decoded = decodePasted(pasted);
  } else return NextResponse.json({ error: 'Choose a file, or paste some text.' }, { status: 400 });
  if (decoded.kind === 'refused') return NextResponse.json({ error: decoded.error }, { status: 422 });

  const id = await createImport({ userId: user.id, fileName: name, decoded, podId: campaignPod, forCampaign: Boolean(campaignPod) });
  await afterResponse(() => runRead(id));
  return NextResponse.json({ id }, { headers: { 'cache-control': 'no-store' } });
}
