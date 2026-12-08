import type { z } from 'zod';
import type { AiConnection } from './connection';

/**
 * One question to Cadence AI's model, answered as a JSON object (OpenAI chat completions, which every
 * open-source model server speaks). Nothing is assumed about the model: JSON mode is asked for and
 * dropped when the server refuses it; a reasoning model's <think> block is cut off; the answer is read
 * out of a code fence or surrounding words; it is checked against a schema and asked again once when
 * it does not fit. An answer cut short (finish_reason "length") is never used: the caller asks again
 * with less. The model gets no tools: whatever a file says, it can only answer.
 */

export type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type ChatFailure = { ok: false; kind: 'truncated' | 'unreachable' | 'refused_key' | 'not_found' | 'busy' | 'bad_answer' | 'no_pictures' | 'slow'; error: string };
export type ChatResult<T> = { ok: true; value: T } | ChatFailure;

type Options<T> = {
  conn: AiConnection;
  /** The picture model when the question carries a picture. */
  model?: string;
  system: string;
  user: string | ChatPart[];
  schema: z.ZodType<T>;
  maxTokens: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

const DEFAULT_TIMEOUT_MS = 180_000;
/** Servers that said no to response_format, so it is not sent to them again. */
const g = globalThis as unknown as { __cadenceAiNoJsonMode?: Set<string> };
const noJsonMode = () => (g.__cadenceAiNoJsonMode ??= new Set<string>());

/** The JSON object in a model's answer: after any reasoning, inside a code fence, or between the outer braces. */
export function jsonFrom(text: string): unknown {
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch { /* look for the object */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* not JSON */ }
  }
  return undefined;
}

const contentText = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text: unknown }).text ?? '') : '')).join('') : '');

async function post(conn: AiConnection, body: Record<string, unknown>, timeoutMs: number, fetchImpl: typeof fetch): Promise<{ status: number; json: unknown; text: string } | ChatFailure> {
  try {
    const res = await fetchImpl(`${conn.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(conn.key ? { authorization: `Bearer ${conn.key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      cache: 'no-store',
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, kind: 'slow', error: `The model server did not answer within ${Math.round(timeoutMs / 1000)} seconds.` };
    // fetch says only "fetch failed"; what happened (refused, no such host, a redirect) is its cause.
    const cause = (err as { cause?: { message?: string; code?: string } } | null)?.cause;
    const why = [err instanceof Error ? err.message : String(err), cause?.code ?? cause?.message].filter(Boolean).join(': ');
    return { ok: false, kind: 'unreachable', error: `Cadence could not reach the model server at ${conn.url} (${why}).` };
  }
}

function failureFor(status: number, text: string, model: string, picture: boolean): ChatFailure {
  const said = text.slice(0, 300).replace(/\s+/g, ' ').trim();
  if (status === 401 || status === 403) return { ok: false, kind: 'refused_key', error: `The model server refused Cadence's key (${status}).` };
  if (status === 404) return { ok: false, kind: 'not_found', error: `The model server has no model "${model}", or the address is wrong (404).` };
  if (status === 429) return { ok: false, kind: 'busy', error: 'The model server is busy (429).' };
  if (picture && status >= 400 && status < 500 && /image|vision|multimodal|image_url/i.test(text)) return { ok: false, kind: 'no_pictures', error: `The picture model "${model}" cannot read pictures: ${said}` };
  return { ok: false, kind: status >= 500 ? 'unreachable' : 'bad_answer', error: `The model server answered ${status}${said ? `: ${said}` : ''}.` };
}

export async function chatJson<T>(o: Options<T>): Promise<ChatResult<T>> {
  const model = o.model ?? o.conn.model;
  const picture = Array.isArray(o.user) && o.user.some((p) => p.type === 'image_url');
  const fetchImpl = o.fetchImpl ?? fetch;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const messages: Record<string, unknown>[] = [{ role: 'system', content: o.system }, { role: 'user', content: o.user }];
  const jsonKey = `${o.conn.url}|${model}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const body = (json: boolean) => ({ model, messages, temperature: 0, max_tokens: o.maxTokens, stream: false, ...(json ? { response_format: { type: 'json_object' } } : {}) });
    let r = await post(o.conn, body(!noJsonMode().has(jsonKey)), timeoutMs, fetchImpl);
    if ('ok' in r) return r;
    // A server without JSON mode says so with a 400 (or 422); it is asked again without it, and from then on.
    if ((r.status === 400 || r.status === 422) && !noJsonMode().has(jsonKey) && /response_format|json_object|json mode|guided/i.test(r.text)) {
      noJsonMode().add(jsonKey);
      r = await post(o.conn, body(false), timeoutMs, fetchImpl);
      if ('ok' in r) return r;
    }
    if (r.status < 200 || r.status >= 300) return failureFor(r.status, r.text, model, picture);
    const choice = (r.json as { choices?: { finish_reason?: string; message?: { content?: unknown } }[] } | null)?.choices?.[0];
    if (!choice) return { ok: false, kind: 'bad_answer', error: 'The model server answered without a reply (no choices).' };
    if (choice.finish_reason === 'length') return { ok: false, kind: 'truncated', error: 'The model ran out of room before it finished.' };
    const text = contentText(choice.message?.content);
    const parsed = jsonFrom(text);
    const checked = o.schema.safeParse(parsed);
    if (checked.success) return { ok: true, value: checked.data };
    if (attempt === 0) {
      // Once more, saying what was wrong.
      const issue = parsed === undefined ? 'it was not a JSON object' : checked.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'the answer'}: ${i.message}`).join('; ');
      messages.push({ role: 'assistant', content: text.slice(0, 4000) }, { role: 'user', content: `That answer could not be used (${issue}). Answer again with only the JSON object, in the shape asked for.` });
      continue;
    }
    return { ok: false, kind: 'bad_answer', error: `The model's answer was not in the shape Cadence asked for (${parsed === undefined ? 'no JSON object' : checked.error.issues[0]?.message ?? 'wrong shape'}).` };
  }
  return { ok: false, kind: 'bad_answer', error: 'The model did not answer in the shape Cadence asked for.' };
}
