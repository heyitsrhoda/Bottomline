// When the agent may phone a client. Plain code: hours, days and frequency are never left to a prompt.
import type { CallRules, Cents, Risk } from './types.ts';
import { DAY_MS } from './money.ts';

export interface CallableClient { paused: boolean; doNotCall: boolean; consent: { calls: boolean }; timeZone: string }
export interface CallStamp { startedAt: string; outcome?: string }

/** Local weekday (0 = Sunday), hour and date in a time zone. */
export function localParts(now: Date, timeZone: string): { weekday: number; hour: number; date: string } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string) => f.find((p) => p.type === t)!.value;
  return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')), hour: Number(get('hour')), date: `${get('year')}-${get('month')}-${get('day')}` };
}

export function canCall(client: CallableClient, calls: CallStamp[], now: Date, rules: CallRules): { ok: boolean; reason: string; final?: boolean } {
  if (client.doNotCall) return { ok: false, reason: 'The client asked not to be called.', final: true };
  if (!client.consent.calls) return { ok: false, reason: 'No consent to phone calls on file.', final: true };
  if (client.paused) return { ok: false, reason: 'Chasing is paused for this client.', final: true };
  const local = localParts(now, client.timeZone);
  if (local.weekday === 0 || local.weekday === 6) return { ok: false, reason: 'It is the weekend where the client is.' };
  if (local.hour < rules.startHour || local.hour >= rules.endHour) return { ok: false, reason: `Outside calling hours (${rules.startHour}:00–${rules.endHour}:00 client time).` };
  const sorted = [...calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const today = sorted.filter((c) => localParts(new Date(c.startedAt), client.timeZone).date === local.date).length;
  if (today >= rules.maxPerDay) return { ok: false, reason: `Already called ${today} time${today === 1 ? '' : 's'} today.` };
  const week = sorted.filter((c) => now.getTime() - Date.parse(c.startedAt) < 7 * DAY_MS).length;
  if (week >= rules.maxPerWeek) return { ok: false, reason: `Already called ${week} times in the last 7 days.` };
  let unanswered = 0;
  for (const c of sorted) { if (c.outcome === 'no_answer' || c.outcome === 'voicemail') unanswered++; else break; }
  if (unanswered >= rules.maxUnansweredInRow) return { ok: false, reason: `${unanswered} unanswered calls in a row. Try another channel.`, final: true };
  return { ok: true, reason: 'Within calling rules.' };
}

/** Who to call first: more money and longer overdue first, nudged by risk. */
export function priority(dueCents: Cents, daysOverdue: number, risk: Risk): number {
  return Math.round((dueCents / 100) * Math.max(1, daysOverdue) * (risk === 'high' ? 1.5 : risk === 'medium' ? 1.2 : 1));
}
