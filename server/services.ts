// External services. Each one falls back to a safe local mode when its key is missing. MongoDB is the only one required.
import { Resend } from 'resend';

export const env = {
  port: Number(process.env.PORT ?? 3000),
  publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, ''),
  business: process.env.BUSINESS_NAME ?? 'Halden Supply Co.',
  /** Which demo data an empty database and "reset demo" load: 'construction' (db/seed-construction.sql) or 'design' (db/seed.sql). */
  seedData: process.env.SEED_DATA === 'design' ? 'design' as const : 'construction' as const,
  /** The only inbox and phone the system may ever reach. No real customer is ever contacted. */
  demoEmail: process.env.DEMO_CLIENT_EMAIL ?? '',
  demoPhone: process.env.DEMO_CLIENT_PHONE ?? '',
  emailFrom: process.env.EMAIL_FROM ?? 'Bottomline <onboarding@resend.dev>',
  /** Shared secret the AI agent and voice services send as the x-agent-secret header. */
  agentSecret: process.env.AGENT_API_SECRET ?? '',
  /** When set, the screens and every API call need this password (HTTP Basic, any user name). Set it before exposing the server. */
  appPassword: process.env.APP_PASSWORD ?? '',
  cogneeUrl: (process.env.COGNEE_API_URL ?? '').replace(/\/$/, ''),
  cogneeKey: process.env.COGNEE_API_KEY ?? '',
  youKey: process.env.YOU_API_KEY ?? '',
  /** voice-service/ (Plivo + Gemini Live): where it listens, and its bearer token. */
  voiceUrl: (process.env.VOICE_SERVICE_URL ?? '').replace(/\/$/, ''),
  voiceToken: process.env.VOICE_SERVICE_TOKEN ?? '',
};

const resend = process.env.RESEND_API_KEY && env.demoEmail ? new Resend(process.env.RESEND_API_KEY) : null;

export const modes = () => ({
  db: 'MongoDB',
  email: resend ? 'Resend' : 'stored only',
  memory: env.cogneeUrl ? 'Cognee' : 'MongoDB only',
  news: env.youKey ? 'You.com' : 'off',
  voice: env.voiceUrl && env.voiceToken ? 'voice-service' : 'not connected',
});

/** Sends an agent or human message of an email conversation. Always to DEMO_CLIENT_EMAIL, never to the customer's address. */
export async function sendEmail(subject: string, text: string): Promise<boolean> {
  if (!resend) return false;
  try { const { error } = await resend.emails.send({ from: env.emailFrom, to: env.demoEmail, subject, text }); if (error) console.warn('[resend]', error.message); return !error; }
  catch (e) { console.warn('[resend]', (e as Error).message); return false; }
}

const timed = (ms: number) => AbortSignal.timeout(ms);

// ---------- You.com: cited news about a customer, stored as news_flags ----------
const NEGATIVE = /\b(bankrupt\w*|insolven\w*|chapter (7|11)|receivership|liquidat\w*|lay-?offs?|laid off|job cuts|downsiz\w*|shut(s|ting)? down|going out of business|ceas\w+ operations|lawsuit|sued|fraud|indict\w*|default(s|ed)? on|evict\w*)\b/i;
const POSITIVE = /\b(series [a-e]|funding round|raises? \$|raised \$|secures? \$|acquires?|expand(s|ing|ed)|opens? (a |its )?(new|second|third)|record (revenue|sales|quarter))\b/i;
const nameKey = (name: string) => name.toLowerCase().replace(/[.,]/g, '').replace(/\b(co|inc|llc|ltd|corp|company|group|the)\b/g, '').replace(/\s+/g, ' ').trim();

export interface NewsItem { flag: 'positive' | 'negative'; headline: string; url: string; published_on: string | null }
/** Sorts headlines by keyword rules; a headline counts only if it names the customer. Pure, so it is tested. */
export function classifyNews(results: { title: string; url: string; description?: string; published?: string }[], customerName: string): NewsItem[] {
  const key = nameKey(customerName), out: NewsItem[] = [];
  for (const r of results) {
    if (!/^https?:\/\//.test(r.url ?? '')) continue;
    const text = `${r.title} ${r.description ?? ''}`;
    if (!key || !text.toLowerCase().replace(/[.,]/g, '').includes(key)) continue;
    const flag = NEGATIVE.test(text) ? 'negative' : POSITIVE.test(text) ? 'positive' : null;
    if (flag) out.push({ flag, headline: r.title.slice(0, 200), url: r.url, published_on: r.published && !Number.isNaN(Date.parse(r.published)) ? new Date(r.published).toISOString().slice(0, 10) : null });
  }
  return out.slice(0, 5);
}
/** null = You.com is off or failed (keep what is stored). */
export async function searchNews(customerName: string): Promise<NewsItem[] | null> {
  if (!env.youKey) return null;
  try {
    const res = await fetch('https://ydc-index.io/v1/search', { method: 'POST', signal: timed(6000), headers: { 'X-API-Key': env.youKey, 'content-type': 'application/json' }, body: JSON.stringify({ query: `"${customerName}" news`, count: 10, freshness: 'year' }) });
    if (!res.ok) { console.warn(`[you.com] ${res.status}`); return null; }
    const data: any = await res.json();
    const web: any[] = [...(data?.results?.web ?? []), ...(data?.results?.news ?? [])];
    return classifyNews(web.map((r) => ({ title: String(r.title ?? ''), url: String(r.url ?? ''), description: [r.description, ...(r.snippets ?? [])].filter(Boolean).join(' '), published: r.page_age })), customerName);
  } catch (err) { console.warn('[you.com] failed:', (err as Error).message); return null; }
}

// ---------- Cognee: long-term memory, one dataset per customer ----------
const cogneeHeaders = (): Record<string, string> => (env.cogneeKey ? { 'X-Api-Key': env.cogneeKey, authorization: `Bearer ${env.cogneeKey}` } : {});
const dataset = (customerId: string) => `bottomline_${customerId.replace(/[^a-z0-9_]/gi, '_')}`;

/** Stores one paragraph about a customer and rebuilds their graph. Never throws: MongoDB already has the record. */
export async function cogneeRemember(customerId: string, text: string): Promise<boolean> {
  if (!env.cogneeUrl) return false;
  try {
    const form = new FormData();
    form.append('datasetName', dataset(customerId));
    form.append('data', new Blob([text], { type: 'text/plain' }), `note-${Date.now()}.txt`);
    const add = await fetch(`${env.cogneeUrl}/api/v1/add`, { method: 'POST', signal: timed(30_000), headers: cogneeHeaders(), body: form });
    if (!add.ok) throw new Error(`add ${add.status} ${(await add.text()).slice(0, 200)}`);
    const cog = await fetch(`${env.cogneeUrl}/api/v1/cognify`, { method: 'POST', signal: timed(120_000), headers: { ...cogneeHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ datasets: [dataset(customerId)] }) });
    if (!cog.ok) throw new Error(`cognify ${cog.status}`);
    return true;
  } catch (err) { console.warn('[cognee] remember failed:', (err as Error).message); return false; }
}
/** Free-text recall about a customer. Context for the agent only: never a source of numbers. */
export async function cogneeRecall(customerId: string, query: string): Promise<string[]> {
  if (!env.cogneeUrl) return [];
  try {
    const res = await fetch(`${env.cogneeUrl}/api/v1/search`, { method: 'POST', signal: timed(8000), headers: { ...cogneeHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ query, search_type: 'GRAPH_COMPLETION', datasets: [dataset(customerId)] }) });
    if (!res.ok) return []; // 404 = nothing stored for this customer yet
    const out: string[] = [];
    const walk = (v: unknown) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { const o = v as any; walk(o.search_result ?? o.result ?? o.text ?? o.answer ?? []); } };
    walk(await res.json());
    return out.slice(0, 5);
  } catch (err) { console.warn('[cognee] recall failed:', (err as Error).message); return []; }
}
