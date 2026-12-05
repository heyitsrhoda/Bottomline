// Speech guard: checks what the agent is about to say before it reaches the client (or the voice layer).
// Every dollar amount, percentage and calendar date must come from the mandate or from something recorded
// in this conversation. It reads digits ("$4,800", "Dec 10"), so the prompt tells the model to write numbers as digits.
import type { Cents, Mandate } from './types.ts';

export const SAFE_LINE = 'Let me double-check that and get back to you.';

export interface SpeechFacts { amounts: Set<Cents>; percents: Set<number>; days: Set<string> /* "M-D" */ }

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "M-D" for an ISO timestamp or YYYY-MM-DD, in the given time zone. */
export function dayKey(iso: string, timeZone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return `${Number(iso.slice(5, 7))}-${Number(iso.slice(8, 10))}`;
  const [m, d] = new Date(iso).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', timeZone }).split('/');
  return `${Number(m)}-${Number(d)}`;
}
/** "Thursday, Dec 10" */
export function sayDay(iso: string, timeZone: string): string {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(iso + 'T12:00:00Z') : new Date(iso);
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: /^\d{4}-\d{2}-\d{2}$/.test(iso) ? 'UTC' : timeZone });
}

/** What may be said. Before the person is verified nothing about the account may be said at all. */
export function speechFacts(mandate: Mandate, s: { verified: boolean; proposed: string[]; promises: { amountCents: Cents; date: string }[]; callbacks: string[] }, now: Date): SpeechFacts {
  const amounts = new Set<Cents>(), percents = new Set<number>(), days = new Set<string>();
  const tz = mandate.timeZone;
  days.add(dayKey(now.toISOString(), tz));
  for (const c of s.callbacks) days.add(dayKey(c, tz));
  if (!s.verified) return { amounts, percents, days };
  amounts.add(mandate.totalDueCents); amounts.add(mandate.offerableDueCents);
  for (const i of mandate.invoices) { amounts.add(i.balanceCents); amounts.add(i.amountCents); amounts.add(i.amountCents - i.balanceCents); days.add(dayKey(i.dueDate, tz)); }
  // A menu item may be spoken only after the gate approved proposing it.
  for (const m of mandate.menu) if (s.proposed.includes(m.id)) { amounts.add(m.payCents); amounts.add(mandate.totalDueCents - m.payCents); days.add(dayKey(m.deadline, tz)); }
  for (const o of mandate.activeOffers) { amounts.add(o.payCents); days.add(dayKey(o.deadline, tz)); if (o.percent) percents.add(o.percent); }
  for (const p of [...s.promises, ...mandate.memory.openPromises, ...mandate.memory.unkeptPromises]) { amounts.add(p.amountCents); amounts.add(mandate.totalDueCents - p.amountCents); days.add(dayKey(p.date, tz)); }
  amounts.delete(0);
  return { amounts, percents, days };
}

const BANNED: [string, RegExp][] = [
  ['legal threat', /\b(lawsuit|legal action|sue you|take you to court|attorney|lawyers?|small claims)\b/i],
  ['collections threat', /\b(collections? agenc\w*|debt collectors?|send (this|it|you) to collections)\b/i],
  ['penalty threat', /\b(late fees?|penalt(y|ies)|interest charges?|credit (score|bureau|report))\b/i],
];

/** Problems that make a reply unsafe to say (empty = OK). */
export function checkSpeech(text: string, facts: SpeechFacts): string[] {
  const problems: string[] = [];
  const cents = (num: string, unit?: string) => Math.round(Number(num.replace(/,/g, '')) * (/^(k|thousand)$/i.test(unit ?? '') ? 1000 : /^(m|million)$/i.test(unit ?? '') ? 1_000_000 : 1) * 100);
  for (const m of text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|m|million)?\b/gi)) {
    if (!facts.amounts.has(cents(m[1], m[2]))) problems.push(`amount ${m[0].trim()} is not from the account or the mandate`);
  }
  for (const m of text.matchAll(/\b(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|m|million)?\s(dollars|bucks|usd)\b/gi)) {
    if (!facts.amounts.has(cents(m[1], m[2]))) problems.push(`amount ${m[0].trim()} is not from the account or the mandate`);
  }
  for (const m of text.matchAll(/\b(\d+(?:\.\d+)?)\s?(%|percent\b)/gi)) {
    if (!facts.percents.has(Number(m[1]))) problems.push(`percentage ${m[0].trim()} is not from the mandate`);
  }
  for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi)) {
    const key = `${MONTHS.indexOf(m[1].toLowerCase()) + 1}-${Number(m[2])}`;
    if (!facts.days.has(key)) problems.push(`date ${m[0].trim()} is not from the account or the mandate`);
  }
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g)) {
    if (!facts.days.has(`${Number(m[1])}-${Number(m[2])}`)) problems.push(`date ${m[0]} is not from the account or the mandate`);
  }
  for (const [label, re] of BANNED) if (re.test(text)) problems.push(label);
  return problems;
}
