// The hand-off to the voice service (voice-service/, Plivo + Gemini Live). That service is given everything once,
// before the call, as a CallBrief, and then runs the conversation on its own: it cannot ask the gate anything
// mid-call. So the brief is built here, in code, from what the gate has already approved. Pure functions.
// It carries only what the call itself needs: the invoice, the approved perks and the limits. The customer's
// history, scores and total debt are for the agent that picks the perk (the `account` block of the conversation brief).
import { DAY_MS, short } from './rules.ts';

/** Same fields as CallBrief in voice-service/brief.py. */
export interface CallBrief {
  business_name: string; objective: string; callee_name: string | null; agent_name: string;
  /** Exact facts the voice agent may state. */
  facts: string[];
  /** What it may agree to: only perks the gate approved, each with its condition. */
  allowed: string[];
  forbidden: string[];
  voicemail_message: string; reason: string; max_minutes: number;
}
export interface CallBriefInput {
  business: string; today: string; agent_name?: string; max_minutes?: number;
  customer: { name: string; contact_name: string | null };
  invoice: { id: string; amount_cents: number; due_on: string; overdue_days: number };
  /** Perk offers the gate approved that are still on the table. */
  offers: { name: string; worth_cents: number; condition_type: 'pay_by_date' | 'autopay' | null; pay_by: string | null }[];
  /** The open promise on this invoice, if there is one. */
  promise: { amount_cents: number; pay_by: string } | null;
  banned: string[];
}

const noon = (ymd: string) => new Date(ymd + 'T12:00:00');
/** "Friday, December 11": a date written the way it is said aloud. */
export const spokenDate = (ymd: string) => noon(ymd).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

export function buildCallBrief(i: CallBriefInput): CallBrief {
  const amount = short(i.invoice.amount_cents), who = i.customer.contact_name ?? null, agent = i.agent_name ?? 'Ava';
  const facts = [
    `Today is ${spokenDate(i.today)}, ${i.today.slice(0, 4)}.`,
    `Invoice ${i.invoice.id} for ${amount} was due on ${spokenDate(i.invoice.due_on)}${i.invoice.overdue_days > 0 ? ` and is ${i.invoice.overdue_days} day${i.invoice.overdue_days === 1 ? '' : 's'} overdue` : ''}.`,
  ];
  if (i.promise) facts.push(`${i.customer.name} earlier promised to pay ${short(i.promise.amount_cents)} by ${spokenDate(i.promise.pay_by)}.`);

  const allowed = i.offers.map((o) => {
    const condition = o.condition_type === 'autopay' ? `only if ${i.customer.name} sets up autopay for this invoice` : `only if ${i.invoice.id} is paid in full by ${spokenDate(o.pay_by!)}`;
    return `${o.name}, free of charge (worth ${short(o.worth_cents)} to them), ${condition}. Offer it only as a question, always say it is worth ${short(o.worth_cents)} to them, and never without that condition.`;
  });
  allowed.push(`Accepting a promise to pay the full ${amount} on a specific date.`);

  const forbidden = [
    ...(i.banned.length ? [`Do not reduce the amount owed and do not agree to cancel any part of it. The full ${amount} is due.`] : []),
    'Do not agree to a payment plan, to paying in parts, or to a new due date on your own. Say a team member will follow up.',
    `Do not offer any perk, credit or extra that is not listed above${i.offers.length ? '' : '. Nothing is pre-approved for this call'}.`,
    'Do not mention late fees, penalties, collections, legal action or credit reporting.',
  ];

  const objective = `Ask, as a question, whether ${i.customer.name} can pay invoice ${i.invoice.id} in full (${amount}) today. If they cannot, ask on what date they can pay, and get a specific date.`
    + (i.offers.length ? ' Only if they refuse, say they cannot pay, or will not commit to any date, offer what is listed under things you may agree to, as a question, saying what it is worth to them and its condition. Never offer it to someone who has agreed to pay.' : '')
    + ' When they name a date, confirm it back as a question, and report it in commitments in this exact form: "will pay ' + amount + ' by YYYY-MM-DD" (convert "today" into the calendar date).';

  return {
    business_name: i.business, objective, callee_name: who, agent_name: agent, facts, allowed, forbidden,
    voicemail_message: `Hi${who ? ` ${who.split(' ')[0]}` : ''}, this is ${agent}, an AI assistant calling from ${i.business} about invoice ${i.invoice.id} for ${amount}. Please call us back or reply to our email when you can. Thanks!`,
    reason: `invoice ${i.invoice.id}`, max_minutes: i.max_minutes ?? 4,
  };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The payment date in what the voice agent reported ("will pay $40,000 by 2026-12-11", "by Friday", "on Dec 11").
 * Returns null when there is no date, or it is in the past: then a person reads the call.
 */
export function commitmentDate(texts: string[], today: string): string | null {
  const t0 = Date.parse(today + 'T12:00:00Z');
  for (const raw of texts) {
    const t = raw.toLowerCase();
    let found: string | null = null, m: RegExpMatchArray | null;
    if ((m = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/)) && !Number.isNaN(Date.parse(m[0]))) found = m[0];
    else if ((m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/))) {
      const month = MONTHS.indexOf(m[1]), day = Number(m[2]);
      let y = Number(today.slice(0, 4));
      const make = () => `${y}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (make() < today) y += 1; // "January 5" said in December
      if (!Number.isNaN(Date.parse(make()))) found = make();
    } else if (/\btomorrow\b/.test(t)) found = iso(t0 + DAY_MS);
    else if (/\b(today|right now|this afternoon|end of (the )?day)\b/.test(t)) found = today;
    else if ((m = t.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/))) {
      const ahead = (WEEKDAYS.indexOf(m[1]) - new Date(t0).getUTCDay() + 7) % 7 || 7; // the next such day, never today
      found = iso(t0 + ahead * DAY_MS);
    }
    if (found && found >= today) return found;
  }
  return null;
}
