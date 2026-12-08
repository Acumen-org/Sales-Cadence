import { crc32, deflateSync } from 'node:zlib';
import { z } from 'zod';
import { chatJson, type ChatResult } from './chat';
import type { AiConnection } from './connection';

/**
 * "Test the connection" in Settings > Cadence AI: one short question to the model, and one with a test
 * picture to the picture model, each answered as JSON. What a model server supports is found out, not
 * assumed: JSON mode, pictures, and how long it takes.
 */

const OK = z.object({ ok: z.literal(true) });
const SYSTEM = 'You check that a connection works. Answer with one JSON object and nothing else.';

/** A small grey PNG (48 by 48), made here so no file ships for it. Some vision models refuse a picture of one pixel. */
export function testPicture(size = 48): string {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows = Buffer.alloc(size * (size + 1), 0xb0);
  for (let y = 0; y < size; y++) rows[y * (size + 1)] = 0;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  return png.toString('base64');
}

export type AiCheck = { text: ChatResult<{ ok: true }> & { ms: number }; picture: (ChatResult<{ ok: true }> & { ms: number }) | null };

export async function checkAi(conn: AiConnection, fetchImpl?: typeof fetch): Promise<AiCheck> {
  const t0 = Date.now();
  const text = await chatJson({ conn, system: SYSTEM, user: 'Answer with {"ok":true}', schema: OK, maxTokens: 1000, timeoutMs: 90_000, fetchImpl });
  const t1 = Date.now();
  if (!conn.pictureModel) return { text: { ...text, ms: t1 - t0 }, picture: null };
  const picture = await chatJson({ conn, model: conn.pictureModel, system: SYSTEM, user: [{ type: 'text', text: 'This is a test picture. Answer with {"ok":true}' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${testPicture()}` } }], schema: OK, maxTokens: 1000, timeoutMs: 90_000, fetchImpl });
  return { text: { ...text, ms: t1 - t0 }, picture: { ...picture, ms: Date.now() - t1 } };
}
