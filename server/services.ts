// External services. Each one falls back to a safe local mode when its key is missing,
// so the demo runs end to end even before every account is set up.
import Anthropic from '@anthropic-ai/sdk';
import { Resend } from 'resend';
import { voiceProvider } from './voice.ts';
import { classifyNews, type SearchResult } from '../lib/agent/news.ts';
import { ANALYSIS_SCHEMA } from '../lib/agent/postcall.ts';
import type { Model } from '../lib/agent/negotiator.ts';
import type { NewsSignal } from '../lib/agent/types.ts';

export const env = {
  port: Number(process.env.PORT ?? 3000),
  publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, ''),
  demoEmail: process.env.DEMO_CLIENT_EMAIL ?? '',
  emailFrom: process.env.EMAIL_FROM ?? 'Fieldnote Studio <onboarding@resend.dev>',
  timeZone: process.env.TIME_ZONE ?? 'America/New_York',
  /** The only phone number the system may ever dial. */
  demoPhone: process.env.DEMO_CLIENT_PHONE ?? '',
  /** Shared secret the voice service and the external AI agent send as the x-agent-secret header. */
  agentSecret: process.env.AGENT_API_SECRET ?? '',
  callModel: process.env.CALL_MODEL ?? 'claude-haiku-5-5',
  cogneeUrl: (process.env.COGNEE_API_URL ?? '').replace(/\/$/, ''),
  cogneeKey: process.env.COGNEE_API_KEY ?? '',
  youKey: process.env.YOU_API_KEY ?? '',
};

const hasAnthropic = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
export const anthropic = hasAnthropic ? new Anthropic() : null;

export const resend = process.env.RESEND_API_KEY && env.demoEmail ? new Resend(process.env.RESEND_API_KEY) : null;

export const modes = () => ({
  claude: anthropic ? 'live' : 'template',
  email: resend ? 'Resend' : 'outbox only',
  db: 'MongoDB',
  memory: env.cogneeUrl ? 'Cognee' : 'MongoDB only',
  news: env.youKey ? 'You.com' : 'off',
  voice: voiceProvider()?.name ?? 'not connected',
});

/** Ask Claude for an email draft. Returns null if unavailable, refused or failed, so callers fall back to the template. */
export async function writeWithClaude(prompt: { system: string; user: string }): Promise<string | null> {
  if (!anthropic) return null;
  try {
    const msg = await anthropic.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      system: prompt.system,
      messages: [{ role: 'user', content: prompt.user }],
    } as any);
    if (msg.stop_reason === 'refusal') return null;
    const text = msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
    return text || null;
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) console.warn('[claude] rate limited, using template');
    else if (err instanceof Anthropic.APIError) console.warn(`[claude] API error ${err.status}: ${err.message}`);
    else console.warn('[claude] failed:', (err as Error).message);
    return null;
  }
}

export async function sendEmail(to: string, subject: string, text: string): Promise<{ ok: boolean; note?: string }> {
  if (!resend) return { ok: false, note: 'No RESEND_API_KEY / DEMO_CLIENT_EMAIL: saved to the outbox only.' };
  const html = `<div style="font:15px/1.6 -apple-system,Segoe UI,Arial,sans-serif;color:#1A1A1A;max-width:560px">${text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/(https?:\/\/[^\s]+)/g, '<a href="$1" style="display:inline-block;background:#2EAD6B;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600;margin:6px 0">View invoice</a>')
    .replace(/\n/g, '<br>')}</div>`;
  const { error } = await resend.emails.send({ from: env.emailFrom, to, subject, text, html });
  return error ? { ok: false, note: `Resend error: ${error.message}` } : { ok: true };
}

// ---------- the built-in reference agent's model (the real agent is a separate service, see README → AI agent) ----------
export const liveModel: Model | null = anthropic
  ? async (req) => (await anthropic.messages.create({ model: env.callModel, max_tokens: 1024, system: req.system, tools: req.tools as any, messages: req.messages })) as any
  : null;

/** Post-call analysis as schema-shaped JSON, or null (the caller then uses the summary written by code). */
export async function analyseCall(prompt: { system: string; user: string }): Promise<unknown | null> {
  if (!anthropic || !prompt.user.trim()) return null;
  try {
    const msg = await anthropic.messages.create({ model: 'claude-opus-5-5', max_tokens: 2000, system: prompt.system, messages: [{ role: 'user', content: prompt.user }], output_config: { effort: 'low', format: { type: 'json_schema', schema: ANALYSIS_SCHEMA } } } as any);
    if (msg.stop_reason === 'refusal') return null;
    return JSON.parse(msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(''));
  } catch (err) { console.warn('[claude] call analysis failed:', (err as Error).message); return null; }
}

const timed = (ms: number) => AbortSignal.timeout(ms);

// ---------- You.com: cited news about a client, for the Assessor ----------
/** Returns null when You.com is off or failed (keep what is cached), else the classified signals (possibly none). */
export async function searchNews(clientName: string, now: Date): Promise<NewsSignal[] | null> {
  if (!env.youKey) return null;
  try {
    const res = await fetch('https://ydc-index.io/v1/search', { method: 'POST', signal: timed(6000), headers: { 'X-API-Key': env.youKey, 'content-type': 'application/json' }, body: JSON.stringify({ query: `"${clientName}" news`, count: 10, freshness: 'year' }) });
    if (!res.ok) { console.warn(`[you.com] ${res.status}`); return null; }
    const data: any = await res.json();
    const web: any[] = [...(data?.results?.web ?? []), ...(data?.results?.news ?? [])];
    const results: SearchResult[] = web.map((r) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: [r.description, ...(r.snippets ?? [])].filter(Boolean).join(' '), publishedAt: r.page_age || undefined }));
    return classifyNews(results, clientName, now);
  } catch (err) { console.warn('[you.com] failed:', (err as Error).message); return null; }
}

// ---------- Cognee: long-term memory of conversations, one dataset per client ----------
const cogneeHeaders = (): Record<string, string> => (env.cogneeKey ? { 'X-Api-Key': env.cogneeKey, authorization: `Bearer ${env.cogneeKey}` } : {});
const dataset = (clientId: string) => `bottomline_client_${clientId.replace(/[^a-z0-9_]/gi, '_')}`;

/** Stores one paragraph about a client and rebuilds their graph. Never throws: MongoDB already has the record. */
export async function cogneeRemember(clientId: string, text: string): Promise<boolean> {
  if (!env.cogneeUrl) return false;
  try {
    const form = new FormData();
    form.append('datasetName', dataset(clientId));
    form.append('data', new Blob([text], { type: 'text/plain' }), `call-${Date.now()}.txt`);
    const add = await fetch(`${env.cogneeUrl}/api/v1/add`, { method: 'POST', signal: timed(30_000), headers: cogneeHeaders(), body: form });
    if (!add.ok) throw new Error(`add ${add.status} ${(await add.text()).slice(0, 200)}`);
    const cog = await fetch(`${env.cogneeUrl}/api/v1/cognify`, { method: 'POST', signal: timed(120_000), headers: { ...cogneeHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ datasets: [dataset(clientId)] }) });
    if (!cog.ok) throw new Error(`cognify ${cog.status}`);
    return true;
  } catch (err) { console.warn('[cognee] remember failed:', (err as Error).message); return false; }
}

/** Free-text recall about a client. Context for the agent only: never a source of numbers. */
export async function cogneeRecall(clientId: string, query: string): Promise<string[]> {
  if (!env.cogneeUrl) return [];
  try {
    const res = await fetch(`${env.cogneeUrl}/api/v1/search`, { method: 'POST', signal: timed(8000), headers: { ...cogneeHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ query, search_type: 'GRAPH_COMPLETION', datasets: [dataset(clientId)] }) });
    if (!res.ok) return []; // 404 = nothing stored for this client yet
    const out: string[] = [];
    const walk = (v: unknown) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { const o = v as any; walk(o.search_result ?? o.result ?? o.text ?? o.answer ?? []); } };
    walk(await res.json());
    return out.slice(0, 5);
  } catch (err) { console.warn('[cognee] recall failed:', (err as Error).message); return []; }
}
