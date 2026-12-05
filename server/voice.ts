// The client for voice-service/ (Plivo + Gemini Live, built by another team member).
// That service takes one brief before the call (POST /calls) and then runs the conversation alone;
// when the call ends we read the result (GET /calls/{id}) and core.recordCall() writes it down.
// Nothing here decides anything: the brief comes from core.callBrief(), which only lists what the gate approved.
import type { CallBrief } from '../lib/callbrief.ts';
import type { Core } from './core.ts';
import { env } from './services.ts';

const ACTIVE = ['queued', 'dialing', 'in_progress'];
export const voiceConnected = () => Boolean(env.voiceUrl && env.voiceToken);

async function request(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 20_000): Promise<{ status: number; data: any }> {
  const res = await fetch(env.voiceUrl + path, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${env.voiceToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* an empty or non-JSON answer */ }
  return { status: res.status, data };
}

/** Sends the brief and starts the call. Always to DEMO_CLIENT_PHONE: no real customer is ever dialled. */
export async function placeCall(brief: CallBrief): Promise<{ call_id: string; status: string }> {
  if (!voiceConnected()) throw new Error('The voice service is not connected. Set VOICE_SERVICE_URL and VOICE_SERVICE_TOKEN in .env.');
  if (!env.demoPhone) throw new Error('Calls only go to DEMO_CLIENT_PHONE. Set it in .env.');
  let r: { status: number; data: any };
  try { r = await request('POST', '/calls', { to: env.demoPhone, brief }); }
  catch (e) { throw new Error(`Cannot reach the voice service at VOICE_SERVICE_URL: ${(e as Error).message}`); }
  if (r.status !== 202 || !r.data?.call_id) throw new Error(`The voice service refused the call (${r.status}): ${r.data?.detail ?? r.data?.error ?? 'no reason given'}`);
  return { call_id: String(r.data.call_id), status: String(r.data.status ?? 'dialing') };
}

/** Waits for the call to end (long-polling the voice service), then records the result. Never throws. */
export async function followCall(core: Core, conversationId: string, callId: string, maxMinutes: number): Promise<void> {
  const deadline = Date.now() + (maxMinutes + 4) * 60_000;
  let rec: any = null, failures = 0;
  while (Date.now() < deadline) {
    try {
      const r = await request('GET', `/calls/${encodeURIComponent(callId)}?wait=30`, undefined, 45_000);
      if (r.status === 404) { rec = { status: 'failed', error: 'The voice service no longer knows this call.' }; break; }
      if (r.status === 200 && r.data) { rec = r.data; failures = 0; if (!ACTIVE.includes(rec.status)) break; }
      else failures++;
    } catch { failures++; }
    if (failures >= 5) break;
    if (failures) await new Promise((ok) => setTimeout(ok, 3000));
  }
  const done = rec && !ACTIVE.includes(rec.status);
  try {
    core.recordCall(conversationId, done ? { call_id: callId, status: rec.status, error: rec.error, result: rec.result } : { call_id: callId, status: 'failed', error: 'The voice service did not report how the call ended.' });
  } catch (e) { console.error('[voice] could not record the call:', (e as Error).message); }
}
