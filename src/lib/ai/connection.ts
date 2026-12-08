import { env } from '../env';
import { getSettings } from '../settings';

/**
 * Where Cadence AI's model lives (owner, 8 Dec 2026: "the model is open source, we will provide the
 * API"). Any server that speaks the OpenAI chat completions API: vLLM, Ollama, LM Studio, llama.cpp,
 * text-generation-inference, or a hosted one such as OpenRouter, Together or Groq. An admin enters it in
 * Settings > Cadence AI; CADENCE_AI_URL, CADENCE_AI_KEY, CADENCE_AI_MODEL and CADENCE_AI_PICTURE_MODEL
 * win when the server sets them, like the Sales Portal's. The key never goes to a browser.
 */

export type AiConnection = { url: string; key: string | null; model: string; pictureModel: string | null };
type Source = 'server' | 'settings';
/** For Settings > Cadence AI: what is set, and where. Never the key itself. */
export type AiState = {
  url: { value: string; from: Source } | null;
  model: { value: string; from: Source } | null;
  pictureModel: { value: string; from: Source } | null;
  key: { from: Source } | null;
};

/** IPv4 ranges a team runs its own model server in: this machine, a private network, Tailscale. */
const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/**
 * A model server address as Cadence keeps it: https, or http for a server on the team's own network
 * (localhost, a private address, a one-word Docker or Nomad service name, *.internal, *.local), where
 * a self-hosted model usually has no certificate. No user, query or fragment; no trailing slash.
 * Null when it is not one.
 */
export function cleanAiUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ownNetwork = host === 'localhost' || host === '::1' || PRIVATE_V4.some((r) => r.test(host)) || !host.includes('.') || /\.(internal|local|lan)$/i.test(host);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && ownNetwork)) || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

export async function aiState(): Promise<AiState> {
  const e = env();
  const s = (await getSettings()).ai;
  const pick = (server: string | undefined, saved: string) => (server?.trim() ? { value: server.trim(), from: 'server' as const } : saved ? { value: saved, from: 'settings' as const } : null);
  return {
    url: pick(e.CADENCE_AI_URL, s.url),
    model: pick(e.CADENCE_AI_MODEL, s.model),
    pictureModel: pick(e.CADENCE_AI_PICTURE_MODEL, s.pictureModel),
    key: e.CADENCE_AI_KEY?.trim() ? { from: 'server' } : s.key ? { from: 'settings' } : null,
  };
}

/** The server, key and models to ask with, the server's own settings winning; null until an address and a model are set. */
export async function aiConnection(): Promise<AiConnection | null> {
  const e = env();
  const s = (await getSettings()).ai;
  const url = cleanAiUrl(e.CADENCE_AI_URL?.trim() || s.url);
  const model = e.CADENCE_AI_MODEL?.trim() || s.model;
  if (!url || !model) return null;
  return { url, key: e.CADENCE_AI_KEY?.trim() || s.key || null, model, pictureModel: e.CADENCE_AI_PICTURE_MODEL?.trim() || s.pictureModel || null };
}

export const AI_NOT_SET_UP = 'Cadence AI is not connected to a model yet. An admin connects one in Settings > Cadence AI.';
