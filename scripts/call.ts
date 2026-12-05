// npm run call -- <clientId>   A text conversation with the built-in reference agent, against the running server.
// You type what the client says. This is the same call API the voice service and the AI agent use.
import { createInterface } from 'node:readline/promises';

const base = (process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, '');
const headers = { 'content-type': 'application/json', 'x-agent-secret': process.env.AGENT_API_SECRET ?? '' };
const post = async (path: string, body: unknown) => {
  const res = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const data: any = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
};

const clientId = process.argv[2];
if (!clientId) { console.error('Usage: npm run call -- <clientId>   (for example: oakline)'); process.exit(1); }
const call = await post('/api/calls', { clientId });
console.log(`\n[May offer: ${call.mandate.menu.map((m: any) => `${m.perkName} for $${m.payCents / 100}`).join('; ') || 'nothing'}]\n\nAGENT: ${call.say}`);
const rl = createInterface({ input: process.stdin, output: process.stdout });
for (;;) {
  const text = (await rl.question('CLIENT: ')).trim();
  if (!text) break;
  const r = await post(`/api/calls/${call.callId}/turn`, { text });
  for (const a of r.actions) console.log(`   · ${a.tool} → ${a.decision}${a.decision === 'approved' ? '' : `: ${a.reasons.join(' ')}`}`);
  console.log(`AGENT: ${r.say}`);
  if (r.end) break;
}
rl.close();
const done = await post(`/api/calls/${call.callId}/end`, {});
console.log(`\n[Outcome: ${done.outcome}] ${done.summary}`);
