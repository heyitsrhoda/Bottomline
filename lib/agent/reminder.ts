// Reminder emails: the model writes the words, code writes every number and the link.
import type { Client, Invoice, Offer } from './types.ts';
import { formatDeadline, formatMoney } from './money.ts';

export const REMINDER_SLOTS = {
  amountDue: '[[AMOUNT_DUE]]',
  payLink: '[[PAY_LINK]]',
  dueDate: '[[DUE_DATE]]',
  percent: '[[OFFER_PERCENT]]',
  deadline: '[[OFFER_DEADLINE]]',
  payNow: '[[PAY_NOW_AMOUNT]]',
} as const;

export interface ReminderInput {
  client: Client;
  invoice: Invoice;
  amountDueCents: number;
  daysLate: number;
  remindersSent: number;
  offer: Offer | null; // only an offer the policy allowed without approval
  ownerName: string;
  businessName: string;
}

export function buildReminderPrompt(r: ReminderInput): { system: string; user: string } {
  const s = REMINDER_SLOTS;
  const offerText = !r.offer || r.offer.type === 'none' ? 'OFFER: none. Do not mention any discount or credit.'
    : r.offer.type === 'next_invoice_credit'
      ? `OFFER: if they pay the full ${s.amountDue} by ${s.deadline}, they get ${s.percent} off their NEXT invoice. Present it once, clearly.`
      : `OFFER: if they pay by ${s.deadline}, they pay ${s.payNow} instead of ${s.amountDue} (${s.percent} early-payment discount). Present it once, clearly.`;
  const system = [
    `You write short, warm payment reminder emails for ${r.ownerName} at ${r.businessName}, a small design studio.`,
    'Tone: friendly and professional, never guilt-tripping. Under 110 words in the body.',
    `Write every number, date and link by copying these placeholders exactly: ${Object.values(s).join(', ')}. Never write your own amounts, percentages, dates or links.`,
    'Never threaten legal action, collections or late fees, and never mention other clients.',
    'Output format: first line "Subject: <subject>", then a blank line, then the email body signed by the owner.',
  ].join('\n');
  const user = [
    `Client: ${r.client.name}, contact ${r.client.contactName ?? 'there'}`,
    `Invoice: ${r.invoice.id}, amount due ${s.amountDue}, due ${s.dueDate}`,
    r.daysLate > 0 ? `It is ${r.daysLate} days overdue. Reminders already sent: ${r.remindersSent}.` : 'It is not overdue yet; this is a friendly heads-up.',
    `Link to the invoice page with the balance and how to pay (must appear once): ${s.payLink}`,
    offerText,
  ].join('\n');
  return { system, user };
}

export function reminderSlotValues(r: ReminderInput, payLink: string, timeZone?: string): Record<string, string> {
  const s = REMINDER_SLOTS, o = r.offer;
  return {
    [s.amountDue]: formatMoney(r.amountDueCents),
    [s.payLink]: payLink,
    [s.dueDate]: new Date(r.invoice.dueDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
    [s.percent]: o ? `${o.percent}%` : '',
    [s.deadline]: o?.deadline ? formatDeadline(o.deadline, timeZone) : '',
    [s.payNow]: o?.payNowCents ? formatMoney(o.payNowCents) : '',
  };
}

/** Problems that make a model draft unsafe to send (empty = OK). */
export function checkReminder(raw: string, r: ReminderInput): string[] {
  const p: string[] = [];
  const stripped = Object.values(REMINDER_SLOTS).reduce((t, s) => t.split(s).join(''), raw);
  if (/\d+(?:\.\d+)?\s?%/.test(stripped)) p.push('wrote its own percentage');
  if (/\$\s?\d/.test(stripped)) p.push('wrote its own amount');
  if (/https?:\/\//i.test(stripped)) p.push('wrote its own link');
  if (!raw.includes(REMINDER_SLOTS.payLink)) p.push('payment link missing');
  if (r.offer && r.offer.type !== 'none' && !raw.includes(REMINDER_SLOTS.percent)) p.push('offer missing');
  if (!/^\s*Subject:/i.test(raw)) p.push('no subject line');
  return p;
}

export function parseEmail(text: string): { subject: string; body: string } {
  const m = text.match(/^\s*Subject:\s*(.+)\r?\n/i);
  return m ? { subject: m[1].trim(), body: text.slice(m[0].length).trim() } : { subject: 'Payment reminder', body: text.trim() };
}

/** Code-only email used when the model is unavailable or its draft fails the checks. */
export function templateReminder(r: ReminderInput): string {
  const s = REMINDER_SLOTS;
  const late = r.daysLate > 0 ? `was due on ${s.dueDate}` : `is due on ${s.dueDate}`;
  const offer = !r.offer || r.offer.type === 'none' ? ''
    : r.offer.type === 'next_invoice_credit'
      ? `\n\nAs a thank-you for working with us again: pay the full ${s.amountDue} by ${s.deadline} and we'll take ${s.percent} off your next invoice.`
      : `\n\nIf you pay by ${s.deadline}, it's just ${s.payNow} (${s.percent} off).`;
  return `Subject: ${r.invoice.id} from ${r.businessName}\n\nHi ${r.client.contactName ?? 'there'},\n\nA friendly reminder that ${r.invoice.id} for ${s.amountDue} ${late}. The balance and how to pay are here: ${s.payLink}${offer}\n\nThank you!\n${r.ownerName}`;
}
