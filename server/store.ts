// JSON-file store for the live demo. Seeds Fieldnote Studio's clients, conversations,
// approvals and history relative to "now", so the demo always looks current.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientHistory, Limits, OfferType } from '../lib/agent/types.ts';
import type { Credit } from '../lib/agent/credits.ts';
import { DEFAULT_LIMITS } from '../lib/agent/limits.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const DB_PATH = join(here, '..', 'data', 'db.json');

export interface StoredInvoice {
  id: string; clientId: string; amountCents: number; dueDate: string;
  status: 'open' | 'paid' | 'void'; disputed?: boolean;
  paidCents: number;
  remindersSent: number;
  statusNote?: string;
  pendingOffer: null | { type: 'next_invoice_credit' | 'early_pay_discount'; percent: number; deadline: string; payNowCents: number };
  adjustments?: { kind: 'early_pay_discount' | 'next_invoice_credit'; percent: number; status: 'offered' | 'accepted' | 'applied' }[];
}
export interface StoredClient {
  id: string; name: string; contactName: string; contactFull: string;
  displayEmail: string; // shown in the UI
  email: string;        // where demo emails really go (DEMO_CLIENT_EMAIL)
  paused: boolean; risk: 'High' | 'Medium' | 'Low'; tip: string; expect: boolean;
  history: Omit<ClientHistory, 'clientId' | 'source'>;
}
export interface Msg { k: 'agent' | 'client' | 'sys'; at: string; who?: string; t: string; q?: string; t2?: string; ok?: boolean }
export interface Act { at: string; label: string; action: string; client: string; reason: string; dec: 'Auto' | 'Asked' | 'Blocked'; feed: string }
export interface Approval {
  id: string; invoiceId: string; clientId: string;
  ask: string; askBy: string; askAt: string; why: string; reply: string;
  offer: { type: OfferType; percent: number; deadline: string | null; reason: string; payNowCents: number | null };
}
export interface OutboxEmail { at: string; to: string; subject: string; body: string; invoiceId: string; delivered: 'resend' | 'outbox-only'; writtenBy: 'claude' | 'template' | 'maya'; note?: string }
/** receivedOn is the day the money arrived (YYYY-MM-DD); recordedAt is when the owner entered it. */
export interface Payment { invoiceId: string; amountCents: number; receivedOn: string; recordedAt: string; via: 'manual' | 'simulated' }
export type StoredCredit = Credit & { label?: string };
export interface DB {
  owner: { name: string; business: string };
  limits: Limits;
  clients: StoredClient[];
  invoices: StoredInvoice[];
  payments: Payment[];
  credits: StoredCredit[];
  activity: Act[];
  threads: Record<string, Msg[]>;
  approvals: Approval[];
  outbox: OutboxEmail[];
}

const DAY = 86_400_000, MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const day = (offset: number) => { const d = new Date(); d.setUTCHours(17, 0, 0, 0); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
const short = (ymd: string) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const past = (id: string, dueOffset: number, lateDays: number | null) => ({ invoiceId: id, amountCents: 3_000_00, dueDate: day(dueOffset), paidDate: lateDays === null ? null : day(dueOffset + lateDays) });

export function seed(demoEmail: string, publicUrl: string): DB {
  const link = (id: string) => `${publicUrl}/pay/${id}`;
  const inv = (id: string, clientId: string, dollars: number, dueOffset: number, extra: Partial<StoredInvoice> = {}): StoredInvoice =>
    ({ id, clientId, amountCents: dollars * 100, dueDate: day(dueOffset), status: 'open', paidCents: 0, remindersSent: dueOffset < -7 ? 2 : dueOffset < 0 ? 1 : 0, pendingOffer: null, ...extra });
  const invoices = [
    inv('INV-1041', 'harbor', 18000, -45, { disputed: true }),
    inv('INV-1043', 'lumen', 6500, -14, { statusNote: 'Invoice resent' }),
    inv('INV-1044', 'brightside', 3200, -8),
    inv('INV-1045', 'oakline', 4800, -1),
    inv('INV-1046', 'nova', 2400, 10),
  ];
  const due = (id: string) => short(invoices.find((i) => i.id === id)!.dueDate);
  const c = (id: string, name: string, first: string, full: string, displayEmail: string, risk: StoredClient['risk'], tip: string, expect: boolean, history: StoredClient['history'], paused = false): StoredClient =>
    ({ id, name, contactName: first, contactFull: full, displayEmail, email: demoEmail, paused, risk, tip, expect, history });

  return {
    owner: { name: 'Maya', business: 'Fieldnote Studio' },
    limits: structuredClone(DEFAULT_LIMITS),
    clients: [
      c('harbor', 'Harbor Coffee Co.', 'Dana', 'Dana Ortiz', 'dana@harborcoffee.co', 'High', 'Paid 14+ days late on 3 of the last 4 invoices. Now disputing scope.', false,
        { pastInvoices: [past('INV-0911', -300, 14), past('INV-0950', -240, 16), past('INV-0990', -180, 0), past('INV-1012', -120, 20)], creditsReceived: 0, lastOfferAt: null }, true),
      c('lumen', 'Lumen Health', 'Priya', 'Priya Shah', 'ap@lumenhealth.com', 'Medium', 'New client. First invoice bounced from their billing inbox.', true,
        { pastInvoices: [], creditsReceived: 0, lastOfferAt: null }),
      c('brightside', 'Brightside Realty', 'Tom', 'Tom Becker', 'tom@brightside.realty', 'Low', 'Paid within 10 days of the due date on 5 of the last 5 invoices.', true,
        { pastInvoices: [past('B1', -400, 3), past('B2', -320, 0), past('B3', -250, 5), past('B4', -160, 0), past('B5', -90, 2)], creditsReceived: 0, lastOfferAt: null }),
      c('oakline', 'Oakline Fitness', 'Jess', 'Jess Alvarez', 'jess@oaklinefit.com', 'Low', 'Paid on time on 6 of the last 6 invoices.', false,
        { pastInvoices: [past('O1', -360, 0), past('O2', -300, 0), past('O3', -240, 0), past('O4', -180, 0), past('O5', -120, 0), past('O6', -60, 0)], creditsReceived: 0, lastOfferAt: null }),
      c('nova', 'Nova Books', 'Sam', 'Sam Lee', 'sam@novabooks.store', 'Low', 'Paid early on the last 2 invoices.', false,
        { pastInvoices: [past('N1', -150, -3), past('N2', -70, -1)], creditsReceived: 0, lastOfferAt: null }),
    ],
    invoices,
    payments: [],
    credits: [{ clientId: 'pinecrest', label: 'Pinecrest Dental', percent: 2, sourceInvoiceId: 'INV-1039', status: 'earned', offeredAt: ago(8 * DAY), deadline: ago(7 * DAY), earnedAt: ago(7.5 * DAY) }],
    threads: {
      harbor: [
        { k: 'agent', at: ago(17 * DAY), t: `Hi Dana, a friendly reminder that INV-1041 for $18,000 was due on ${due('INV-1041')}. You can pay by card or bank transfer here: ${link('INV-1041')}. Thanks!` },
        { k: 'client', at: ago(15 * DAY), who: 'Dana Ortiz', t: 'Hi, we’re holding payment because we expected more revisions on the menu boards. The last round didn’t feel finished.' },
        { k: 'agent', at: ago(15 * DAY - 2 * 3600_000), t: 'Thanks for explaining, Dana. For reference, the signed proposal says:', q: 'Includes logo, brand guidelines and 2 rounds of revisions. Additional revisions billed at $150/hour.', t2: 'Both rounds were delivered on schedule. Maya is happy to quote any further changes separately.' },
        { k: 'client', at: ago(5 * MIN), who: 'Dana Ortiz', t: 'Given the delay on our side, could you do 20% off if we pay this week?' },
        { k: 'sys', at: ago(4 * MIN), t: 'Waiting for Maya’s approval.' },
      ],
      lumen: [
        { k: 'agent', at: ago(13 * DAY), t: `Hi Priya, INV-1043 for $6,500 was due on ${due('INV-1043')}. Here’s the payment link: ${link('INV-1043')}.` },
        { k: 'client', at: ago(6 * DAY), who: 'Priya Shah', t: 'Sorry, we don’t have this invoice in our system.' },
        { k: 'agent', at: ago(6 * DAY - 3600_000), t: 'No problem. I’ve attached INV-1043 as a PDF and sent a copy to your AP inbox. Let me know if anything else is needed to process it.' },
      ],
      brightside: [
        { k: 'agent', at: ago(5 * DAY), t: `Hi Tom, a quick reminder that INV-1044 for $3,200 was due on ${due('INV-1044')}.` },
        { k: 'agent', at: ago(2 * DAY), t: `Following up on INV-1044 ($3,200). Payment link: ${link('INV-1044')}. Thank you!` },
      ],
      oakline: [{ k: 'agent', at: ago(1 * DAY), t: `Hi Jess, INV-1045 for $4,800 was due yesterday. Here’s the link whenever you’re ready: ${link('INV-1045')}.` }],
      nova: [
        { k: 'agent', at: ago(24 * DAY), t: `Hi Sam, here’s INV-1046 for $2,400, due ${due('INV-1046')}. Thanks for the project!` },
        { k: 'sys', at: ago(24 * DAY), t: 'Next: a friendly reminder 3 days before the due date.' },
      ],
    },
    approvals: [{
      id: 'harbor-discount', invoiceId: 'INV-1041', clientId: 'harbor',
      ask: 'Given the delay on our side, could you do 20% off if we pay this week?', askBy: 'Dana Ortiz, Accounts', askAt: ago(5 * MIN),
      why: '20% is above your 2% limit, and INV-1041 is disputed.',
      offer: { type: 'none', percent: 0, deadline: null, reason: 'Repeat client, but only 1 of 4 invoices were paid on time or under 10 days late.', payNowCents: null },
      reply: `Hi Dana,\n\nThanks for getting back to us, and for being open about the delay.\n\nWe aren’t able to offer a discount on INV-1041. The project covered the logo, brand guidelines and 2 rounds of revisions, so the full $18,000 is due. If you’d like more changes to the menu boards, Maya is happy to quote them separately.\n\nYou can pay here: ${link('INV-1041')}\n\nThanks,\nMaya`,
    }],
    activity: [
      { at: ago(4 * MIN), label: 'Flagged', action: 'Discount request sent to you', client: 'Harbor Coffee Co.', reason: '20% is above your 2% limit; invoice is disputed', dec: 'Asked', feed: 'Harbor Coffee asked for 20% off. Sent to you for approval.' },
      { at: ago(5 * MIN), label: 'Paused', action: 'Chasing paused', client: 'Harbor Coffee Co.', reason: 'Client disputed the scope of work', dec: 'Auto', feed: 'Paused reminders on INV-1041 while the scope question is open.' },
      { at: ago(1 * DAY - 2 * 3600_000), label: 'Blocked', action: 'Draft blocked', client: 'Harbor Coffee Co.', reason: 'Draft mentioned “collections agency” — blocked by policy.', dec: 'Blocked', feed: 'Blocked a draft that mentioned a collections agency.' },
      { at: ago(1 * DAY), label: 'Reminder', action: 'Reminder 1 sent', client: 'Oakline Fitness', reason: '1 day after the due date', dec: 'Auto', feed: 'Reminder 1 sent to Oakline Fitness for $4,800.' },
      { at: ago(6 * DAY - 3600_000), label: 'Reply', action: 'Invoice resent', client: 'Lumen Health', reason: 'Client said the invoice never arrived', dec: 'Auto', feed: 'Lumen Health couldn’t find the invoice. Resent the PDF to their AP inbox.' },
      { at: ago(2 * DAY), label: 'Reminder', action: 'Reminder 2 sent', client: 'Brightside Realty', reason: '7 days late, your reminder schedule', dec: 'Auto', feed: 'Reminder 2 sent to Brightside Realty.' },
      { at: ago(7.5 * DAY), label: 'Payment', action: 'Credit earned', client: 'Pinecrest Dental', reason: 'Paid INV-1039 in full within 24 hours: 2% off their next invoice', dec: 'Auto', feed: 'Pinecrest Dental earned a 2% credit on their next invoice.' },
      { at: ago(7.5 * DAY + MIN), label: 'Payment', action: 'Payment received', client: 'Pinecrest Dental', reason: 'INV-1039 paid in full, $2,750', dec: 'Auto', feed: 'Pinecrest Dental paid $2,750.' },
      { at: ago(8 * DAY), label: 'Reply', action: 'Extension granted', client: 'Pinecrest Dental', reason: '5 days, within your 7-day limit', dec: 'Auto', feed: 'Gave Pinecrest Dental 5 more days.' },
    ],
    outbox: [],
  };
}

export function load(demoEmail: string, publicUrl: string): DB {
  if (existsSync(DB_PATH)) {
    const db = JSON.parse(readFileSync(DB_PATH, 'utf8'));
    if (db.threads && db.approvals) return db; // older demo files get re-seeded
  }
  const db = seed(demoEmail, publicUrl); save(db); return db;
}
export function save(db: DB) {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}
