// Live server for the Bottomline app. Serves the briefing (public/briefing.html) and details (public/details.html)
// with real data: Chase → offer rules → Claude email → payment recorded by the owner → invoice updates live.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { connect, persist, dbName, type Data, type InvoiceDoc, type ClientDoc, type AuditDoc, type MessageDoc, type OfferDoc } from './db.ts';
import { seed } from './seed.ts';
import { makeAgent } from './agent.ts';
import { settlePayment, LIVE } from '../lib/agent/payments.ts';
import { TIERS, type Perk } from '../lib/agent/types.ts';
import { env, modes, writeWithClaude, sendEmail } from './services.ts';
import { chooseOffer } from '../lib/agent/offers.ts';
import { decide } from '../lib/agent/policy.ts';
import { formatMoney, formatDeadline, DAY_MS } from '../lib/agent/money.ts';
import { buildReminderPrompt, checkReminder, parseEmail, reminderSlotValues, templateReminder, type ReminderInput } from '../lib/agent/reminder.ts';
import { fillSlots } from '../lib/agent/reply.ts';
import { chat, type ChatTurn } from './chat.ts';

const here = dirname(fileURLToPath(import.meta.url));
const APP_PAGE = resolve(here, '..', process.env.APP_PAGE ?? 'public/details.html');
const BRIEFING_PAGE = join(here, '..', 'public', 'briefing.html');
const seedArgs = () => ({ demoEmail: env.demoEmail, demoPhone: env.demoPhone, publicUrl: env.publicUrl, timeZone: env.timeZone });
const db: Data = await connect();
if (!db.settings.length) { Object.assign(db, seed(seedArgs())); await persist(db); console.log('  Empty database: demo data loaded.'); }
const S = () => db.settings[0];
const listeners = new Set<ServerResponse>();

// ---------- formatting ----------
const tz = env.timeZone;
const dateKey = (d: Date) => d.toLocaleDateString('en-US', { timeZone: tz });
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: tz });
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
const stamp = (iso: string) => `${fmtDay(iso)}, ${fmtTime(iso)}`;
const rel = (iso: string) => {
  const d = new Date(iso), n = new Date();
  if (dateKey(d) === dateKey(n)) return `Today, ${fmtTime(iso)}`;
  if (dateKey(d) === dateKey(new Date(n.getTime() - DAY_MS))) return `Yesterday, ${fmtTime(iso)}`;
  return fmtDay(iso);
};
const dueFmt = (ymd: string) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const initials = (name: string) => name.split(/\s+/).filter((w) => /^[A-Z]/.test(w)).slice(0, 2).map((w) => w[0]).join('');
const now = () => new Date().toISOString();

// ---------- helpers ----------
const uid = () => randomUUID();
const balance = (i: InvoiceDoc) => Math.max(0, i.amountCents - i.paidCents);
const lateDays = (i: InvoiceDoc) => Math.floor((Date.now() - Date.parse(i.dueDate + 'T23:59:59Z')) / DAY_MS) + 1;
const clientOf = (i: InvoiceDoc) => db.clients.find((c) => c.id === i.clientId)!;
const payLink = (id: string) => `${env.publicUrl}/pay/${id}`;
const tidy = (t: string) => t.replace(/\.\.(?!\.)/g, '.'); // "Harbor Coffee Co." + "."
const act = (a: Omit<AuditDoc, 'id' | 'at'>) => { db.audit.push({ ...a, id: uid(), feed: tidy(a.feed), reason: tidy(a.reason), at: now() }); };
const say = (clientId: string, m: Omit<MessageDoc, 'id' | 'clientId' | 'at'>) => { db.messages.push({ ...m, id: uid(), clientId, at: now() }); };
const thread = (clientId: string) => db.messages.filter((m) => m.clientId === clientId).sort((a, b) => a.at.localeCompare(b.at));
const clearWaiting = (clientId: string) => { db.messages = db.messages.filter((m) => !(m.clientId === clientId && m.k === 'sys' && /approval/.test(m.t))); };
const agent = makeAgent({ db, tz, act, say, commit: () => commit() });
const ruleClient = (c: ClientDoc) => ({ id: c.id, name: c.name, contactName: c.contactName });
/** The offer the client has been told about on this invoice, if its deadline has not passed. */
const offerOn = (i: InvoiceDoc): OfferDoc | undefined => db.offers.find((o) => o.invoiceIds.includes(i.id) && LIVE.includes(o.status) && Date.parse(o.deadline) > Date.now());
const offerText = (o: OfferDoc) => o.kind === 'perk' ? `${o.perkName} for a payment of ${formatMoney(o.payCents)}` : o.kind === 'next_invoice_credit' ? `${o.percent}% next-invoice credit` : `${o.percent}% discount`;
/** The invoice as the email-offer rules see it: what is still owed, and the offers already made on it. */
const ruleInvoice = (i: InvoiceDoc) => ({ ...i, amountCents: balance(i), adjustments: db.offers.filter((o) => o.invoiceIds.includes(i.id) && o.status !== 'proposed' && o.kind !== 'perk').map((o) => ({ kind: o.kind, percent: o.percent ?? 0, status: 'offered' })) }) as any;
const cap = (r: string) => r[0].toUpperCase() + r.slice(1);

function statusOf(i: InvoiceDoc, c: ClientDoc) {
  if (i.status === 'paid') return { status: `Paid ${i.paidOn ? dueFmt(i.paidOn) : ''}`.trim(), st: 'paid' };
  if (i.paidCents > 0) return { status: `Partly paid — ${formatMoney(balance(i))} left`, st: '' };
  const o = offerOn(i);
  if (o) return { status: o.kind === 'perk' ? `Perk offered — ${o.perkName}` : o.kind === 'next_invoice_credit' ? `Credit offered — ${o.percent}% off next invoice` : `Offer sent — ${o.percent}% off`, st: '' };
  if (c.paused) return { status: i.disputed ? 'Disputed — chasing paused' : 'Chasing paused', st: 'paused' };
  if (i.statusNote) return { status: i.statusNote, st: '' };
  if (i.remindersSent === 0) return { status: lateDays(i) > 0 ? 'Not chased yet' : 'Not due', st: '' };
  return { status: `Reminder ${i.remindersSent} sent`, st: '' };
}

function creditNote(o: OfferDoc) {
  if (o.status === 'earned') return 'Paid in full on time · applies to their next invoice';
  if (o.status === 'fulfilled') return 'Applied to their next invoice';
  return o.status !== 'expired' && Date.parse(o.deadline) > Date.now() ? `Earned if paid in full by ${formatDeadline(o.deadline, tz)}` : 'Deadline passed without full payment';
}

// ---------- payroll forecast (same model as the details page chart) ----------
const PAYROLL_CENTS = 16_000_00, CASH_AT_PAYROLL_CENTS = 12_200_00;
const collectedCents = () => db.payments.filter((p) => p.via !== 'seed').reduce((s, p) => s + p.amountCents, 0);
const payrollDate = () => fmtDay(new Date(Date.now() + 14 * DAY_MS).toISOString());
const shortfallCents = () => PAYROLL_CENTS - (CASH_AT_PAYROLL_CENTS + collectedCents());

// ---------- the daily briefing: headline + up to 3 next actions, chosen by code ----------
function previewOffer(inv: InvoiceDoc, c: ClientDoc): string {
  const live = offerOn(inv);
  if (live) return `Reminds them of the offer already made: ${offerText(live)}.`;
  if (inv.paidCents > 0) return `${formatMoney(inv.paidCents)} already paid. Friendly reminder for the rest.`;
  const client = ruleClient(c), history = agent.historyOf(c.id), ri = ruleInvoice(inv);
  const o = chooseOffer(client, ri, history, S().limits);
  if (o.type === 'none') return 'Friendly reminder, no discount.';
  const p = decide({ kind: o.type, percent: o.percent }, { client, invoice: ri, history }, S().limits);
  if (p.decision !== 'auto') return 'Friendly reminder. An offer would need your approval, so it’s left out.';
  return o.type === 'next_invoice_credit' ? `Includes ${o.percent}% off their next invoice if they pay in full within ${S().limits.nextInvoiceCredit.payWithinHours} hours.` : `Includes ${o.percent}% off if they pay within ${S().limits.earlyPayDiscount.payWithinHours} hours.`;
}
function briefing() {
  const hour = Number(new Date().toLocaleTimeString('en-US', { hour: 'numeric', hour12: false, timeZone: tz }));
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const actions: any[] = db.approvals.map((a) => {
    const c = db.clients.find((x) => x.id === a.clientId)!;
    return { kind: 'review', id: a.id, title: `Decide on ${c.name.replace(/\.$/, '')}’s request`, detail: `“${a.ask}” ${a.why}`, button: 'Review' };
  });
  const chaseable = db.invoices.filter((i) => i.status === 'open' && lateDays(i) > 0 && !clientOf(i).paused).sort((a, b) => balance(b) - balance(a));
  for (const i of chaseable) {
    if (actions.length >= 3) break;
    const c = clientOf(i);
    actions.push({ kind: 'chase', id: i.id, title: `Chase ${c.name} · ${formatMoney(balance(i))}, ${lateDays(i)} day${lateDays(i) === 1 ? '' : 's'} late`, detail: previewOffer(i, c), button: 'Do it' });
  }
  const sf = shortfallCents(), open = db.invoices.filter((i) => i.status === 'open');
  return {
    greeting: `${greeting}, ${S().owner.name}`,
    headline: sf > 0
      ? { tone: 'warn', text: `You’ll be ${formatMoney(sf)} short for payroll on ${payrollDate()} if late invoices stay unpaid.` }
      : { tone: 'good', text: `Payroll on ${payrollDate()} is covered, with ${formatMoney(-sf)} to spare.` },
    stats: { owed: formatMoney(open.reduce((s, i) => s + balance(i), 0)), overdue: formatMoney(open.filter((i) => lateDays(i) > 0).reduce((s, i) => s + balance(i), 0)), collected: formatMoney(collectedCents()) },
    actions: actions.slice(0, 3),
  };
}
/** Open invoices, plus ones paid in the last 30 days. Older paid invoices are history (see GET /api/clients/:id). */
const shown = () => db.invoices.filter((i) => i.status === 'open' || (i.status === 'paid' && i.paidOn && Date.now() - Date.parse(i.paidOn) < 30 * DAY_MS)).sort((a, b) => a.id.localeCompare(b.id));
function overview() {
  const sf = shortfallCents();
  return {
    owed: db.invoices.filter((i) => i.status === 'open').reduce((s, i) => s + balance(i), 0) / 100,
    collected: collectedCents() / 100,
    payroll: { date: payrollDate(), amount: PAYROLL_CENTS / 100, shortfall: sf / 100 },
    invoices: shown().map((i) => { const c = clientOf(i); return { id: i.id, client: c.name, amount: i.amountCents / 100, balance: balance(i) / 100, days_late: lateDays(i), status: statusOf(i, c).status, chasing_paused: c.paused, disputed: Boolean(i.disputed) }; }),
    approvals: db.approvals.map((a) => ({ id: a.id, client: db.clients.find((x) => x.id === a.clientId)!.name, ask: a.ask, why: a.why })),
    limits: { next_invoice_credit_percent: S().limits.nextInvoiceCredit.maxPercent, early_pay_discount_percent: S().limits.earlyPayDiscount.maxPercent },
  };
}
const chatDeps = () => ({
  overview, chase,
  approvals: () => db.approvals.map((a) => ({ id: a.id, client: db.clients.find((x) => x.id === a.clientId)!.name, ask: a.ask })),
  payLink: (id: string) => db.invoices.some((i) => i.id === id.toUpperCase()) ? payLink(id.toUpperCase()) : null,
  setPaused: (name: string, paused: boolean) => {
    const c = db.clients.find((x) => x.name.toLowerCase().includes(name.toLowerCase().split(' ')[0]));
    if (!c) throw new Error(`No client called ${name}.`);
    c.paused = paused;
    act({ label: 'Paused', action: paused ? 'Chasing paused' : 'Chasing resumed', client: c.name, reason: 'Asked in chat', dec: 'Asked', feed: `${paused ? 'Paused' : 'Resumed'} chasing for ${c.name}.` });
    commit(); return { toast: `${paused ? 'Paused' : 'Resumed'} chasing for ${c.name}.` };
  },
  recent: (n: number) => [...db.audit].sort((a, b) => b.at.localeCompare(a.at)).slice(0, n).map((a) => ({ time: stamp(a.at), feed: a.feed })),
  ownerName: S().owner.name, business: S().owner.business,
});

// ---------- the state the UI renders ----------
function publicState() {
  const m = modes();
  const lastContact = (cid: string) => { const t = thread(cid); return t.length ? rel(t[t.length - 1].at) : '—'; };
  return {
    live: true,
    modes: m,
    briefing: briefing(),
    today: new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: tz }),
    chartStart: now(),
    payrollLabel: fmtDay(new Date(Date.now() + 14 * DAY_MS).toISOString()),
    collected: collectedCents() / 100,
    limits: S().limits,
    invoices: shown().map((i) => {
      const c = clientOf(i);
      return { client: c.name, clientId: c.id, id: i.id, amount: i.amountCents / 100, balance: balance(i) / 100, due: dueFmt(i.dueDate), days: lateDays(i), risk: cap(agent.assessmentOf(c).risk), tip: c.tip, expect: c.expect, payUrl: payLink(i.id), ...statusOf(i, c) };
    }),
    clients: db.clients.map((c) => ({ id: c.id, name: c.name, contact: c.contactFull, email: c.displayEmail, last: lastContact(c.id), paused: c.paused })),
    threads: Object.fromEntries(db.clients.map((c) => [c.name, thread(c.id).map((t) => ({ k: t.k, w: `${t.k === 'agent' ? 'Agent' : t.who ?? c.contactFull} · ${rel(t.at)}`, t: t.t, q: t.q, t2: t.t2, ok: t.ok }))])),
    log: [...db.audit].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60).map((a) => ({ time: stamp(a.at), label: a.label, action: a.action, client: a.client, reason: a.reason, dec: a.dec, feed: a.feed })),
    approvals: db.approvals.map((a) => {
      const c = db.clients.find((x) => x.id === a.clientId)!, i = db.invoices.find((x) => x.id === a.invoiceId);
      return { id: a.id, client: c.name, ini: initials(c.name), inv: a.invoiceId, amount: (i ? balance(i) : 0) / 100, fromCall: Boolean(a.callId), ask: a.ask, askBy: `${a.askBy} · ${rel(a.askAt)}`, why: a.why, reply: a.reply,
        offer: { type: a.offer.type, percent: a.offer.percent, deadline: a.offer.deadline ? formatDeadline(a.offer.deadline, tz) : null, reason: a.offer.reason } };
    }),
    credits: db.offers.filter((o) => o.kind === 'next_invoice_credit' && o.status !== 'proposed').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((o) => ({ client: db.clients.find((x) => x.id === o.clientId)?.name ?? o.clientId, percent: o.percent, src: o.invoiceIds[0], status: o.status === 'earned' ? 'earned' : o.status === 'fulfilled' ? 'applied' : 'offered', note: creditNote(o) })),
    outbox: [...db.outbox].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10),
  };
}
function commit() {
  void persist(db);
  const payload = `data: ${JSON.stringify(publicState())}\n\n`;
  for (const res of listeners) res.write(payload);
}

// ---------- offers made by email ----------
function recordOffer(inv: InvoiceDoc, c: ClientDoc, offer: { type: 'next_invoice_credit' | 'early_pay_discount'; percent: number; deadline: string; payNowCents: number | null }, source: OfferDoc['source']) {
  // A credit is earned by paying the invoice in full; a discount by paying the discounted amount.
  const payCents = offer.type === 'next_invoice_credit' ? inv.amountCents : inv.paidCents + (offer.payNowCents ?? balance(inv));
  db.offers.push({ id: uid(), clientId: c.id, invoiceIds: [inv.id], kind: offer.type, status: 'approved', percent: offer.percent, payCents, deadline: offer.deadline, createdAt: now(), source });
}

// ---------- chase: offer → policy → Claude → email ----------
async function chase(invoiceId: string) {
  const inv = db.invoices.find((i) => i.id === invoiceId);
  if (!inv || inv.status !== 'open') throw new Error('That invoice is already paid.');
  const c = clientOf(inv);
  if (c.paused) throw new Error(`Chasing is paused for ${c.name.replace(/\.$/, '')}. Say “resume ${c.name.split(' ')[0]}” to turn it back on.`);
  const client = ruleClient(c), history = agent.historyOf(c.id), ri = ruleInvoice(inv);

  let offer: any = null, offerNote = '';
  const open = offerOn(inv);
  if (open && open.kind !== 'perk') offer = { type: open.kind, percent: open.percent, deadline: open.deadline, payNowCents: open.payCents - inv.paidCents, reason: 'Reminding them of the offer already made.' };
  else if (open) offerNote = `The perk offered on a call still stands (${offerText(open)}), so no new offer.`;
  else if (inv.paidCents > 0) offerNote = 'Already partly paid, so no new offer.';
  else {
    const o = chooseOffer(client, ri, history, S().limits);
    offerNote = o.reason;
    if (o.type !== 'none') {
      const p = decide({ kind: o.type, percent: o.percent }, { client, invoice: ri, history }, S().limits);
      if (p.decision === 'auto') offer = o;
      else act({ label: p.decision === 'blocked' ? 'Blocked' : 'Flagged', action: 'Offer left out', client: c.name, reason: p.reasons.join(' '), dec: p.decision === 'blocked' ? 'Blocked' : 'Asked', feed: `Left the ${o.percent}% offer out of the reminder to ${c.name}: ${p.reasons.join(' ')}` });
    }
  }

  const r: ReminderInput = { client, invoice: inv as any, amountDueCents: balance(inv), daysLate: Math.max(0, lateDays(inv)), remindersSent: inv.remindersSent, offer, ownerName: S().owner.name, businessName: S().owner.business };
  let raw = await writeWithClaude(buildReminderPrompt(r));
  let writtenBy: 'claude' | 'template' = 'claude';
  const problems = raw ? checkReminder(raw, r) : ['Claude not connected'];
  if (!raw || problems.length) { raw = templateReminder(r); writtenBy = 'template'; }
  const { subject, body } = parseEmail(fillSlots(raw, reminderSlotValues(r, payLink(inv.id), tz)));
  const sent = await sendEmail(c.email, subject, body);

  inv.remindersSent += 1; inv.statusNote = undefined;
  if (offer && !open) recordOffer(inv, c, offer, 'email');
  db.outbox.push({ id: uid(), at: now(), to: c.email || '(no DEMO_CLIENT_EMAIL set)', subject, body, invoiceId: inv.id, delivered: sent.ok ? 'resend' : 'outbox-only', writtenBy, note: [writtenBy === 'template' ? `Safe template used (${problems.join(', ')})` : '', sent.note ?? ''].filter(Boolean).join(' · ') || undefined });
  say(c.id, { k: 'agent', t: body });
  say(c.id, { k: 'sys', ok: sent.ok, t: `${sent.ok ? `Emailed to ${c.email}` : 'Not emailed (no email key): saved to outbox'} · ${writtenBy === 'claude' ? 'written by Claude' : 'safe template'}` });
  const offerTxt = offer ? (offer.type === 'next_invoice_credit' ? `${offer.percent}% next-invoice credit` : `${offer.percent}% early-pay discount`) : '';
  act({ label: 'Reminder', action: `Reminder ${inv.remindersSent} sent`, client: c.name, reason: offer ? `${offerTxt}: ${offer.reason}` : offerNote || 'No offer', dec: 'Auto',
    feed: `${sent.ok ? 'Emailed' : 'Drafted'} reminder ${inv.remindersSent} to ${c.name} for ${formatMoney(balance(inv))}${offer ? ` with a ${offerTxt}` : ''}.` });
  commit();
  return { toast: `${sent.ok ? 'Emailed' : 'Drafted'} a reminder to ${c.name}${writtenBy === 'claude' ? ' (written by Claude)' : ''}.` };
}

// ---------- approvals ----------
async function resolveApproval(id: string, action: string, reply: string) {
  const a = db.approvals.find((x) => x.id === id);
  if (!a) throw new Error('That approval was already handled.');
  db.approvals = db.approvals.filter((x) => x !== a);
  if (a.callId) { const r = agent.resolveCallApproval(a, action === 'approve', String(reply ?? '')); commit(); return r; }
  const inv = db.invoices.find((i) => i.id === a.invoiceId)!, c = clientOf(inv);
  clearWaiting(c.id);
  if (action !== 'approve') {
    say(c.id, { k: 'sys', t: 'Rejected by Maya · agent is holding' });
    act({ label: 'Flagged', action: 'Request rejected', client: c.name, reason: 'Maya rejected the suggested reply', dec: 'Asked', feed: `You rejected the reply to ${c.name}. The agent will hold until you decide what to say.` });
    commit();
    return { toast: `Rejected. Nothing was sent to ${c.name}.` };
  }
  const text = String(reply || a.reply).slice(0, 5000);
  const sent = await sendEmail(c.email, `Re: ${inv.id}`, text);
  const o = a.offer;
  if ((o.type === 'next_invoice_credit' || o.type === 'early_pay_discount') && o.deadline && inv.status === 'open') {
    recordOffer(inv, c, { type: o.type, percent: o.percent, deadline: o.deadline, payNowCents: o.payNowCents }, 'approval');
  } else inv.statusNote = 'Reply sent — full amount due';
  db.outbox.push({ id: uid(), at: now(), to: c.email || '(no DEMO_CLIENT_EMAIL set)', subject: `Re: ${inv.id}`, body: text, invoiceId: inv.id, delivered: sent.ok ? 'resend' : 'outbox-only', writtenBy: 'maya', note: sent.note });
  say(c.id, { k: 'agent', t: text });
  say(c.id, { k: 'sys', ok: true, t: `Approved by Maya · ${sent.ok ? 'emailed' : 'saved to outbox'}` });
  const what = o.type === 'next_invoice_credit' ? `${o.percent}% next-invoice credit offered` : o.type === 'early_pay_discount' ? `${o.percent}% discount offered` : 'Reply sent, no discount';
  act({ label: 'Reply', action: what, client: c.name, reason: `Approved by Maya${o.deadline ? `; pay by ${formatDeadline(o.deadline, tz)}` : '; full amount due'}`, dec: 'Asked', feed: `Sent your approved reply to ${c.name}${o.type === 'none' ? ': no discount, full amount due.' : `: ${what}.`}` });
  commit();
  return { toast: `Approved. Reply ${sent.ok ? 'emailed' : 'saved'} to ${c.name}.` };
}

// ---------- payments ----------
const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tz }); // YYYY-MM-DD in the owner's time zone
function applyPayment(p: { invoiceId: string; amountCents: number; via: 'manual' | 'simulated'; receivedOn?: string }) {
  const inv = db.invoices.find((i) => i.id === p.invoiceId);
  if (!inv) return false;
  const c = clientOf(inv), receivedOn = p.receivedOn ?? ymd(new Date()), how = p.via === 'manual' ? `recorded by ${S().owner.name}` : 'simulated';
  const payment = { id: uid(), invoiceId: inv.id, clientId: c.id, amountCents: p.amountCents, via: p.via, receivedOn, recordedAt: now() };
  db.payments.push(payment);
  // One pure function decides what this payment does to the invoice and to every offer riding on it.
  const r = settlePayment(inv, payment, db.offers.filter((o) => o.clientId === c.id), db.payments.filter((y) => y.via !== 'seed'), tz);
  inv.paidCents = r.invoice.paidCents; inv.status = r.invoice.status;
  const full = inv.status === 'paid';
  if (full) inv.paidOn = receivedOn;
  if (r.discountApplied) act({ label: 'Payment', action: 'Discount applied', client: c.name, clientId: c.id, reason: `${r.discountApplied}% early-payment discount, paid in time`, dec: 'Auto', feed: `${r.discountApplied}% early-payment discount applied to ${inv.id}.` });
  say(c.id, { k: 'sys', ok: true, t: `Payment of ${formatMoney(p.amountCents)} received (${how})${full ? ' · paid in full' : ` · ${formatMoney(balance(inv))} left`}` });
  act({ label: 'Payment', action: full ? 'Paid in full' : 'Partial payment', client: c.name, clientId: c.id, reason: `${inv.id}: ${formatMoney(p.amountCents)} (${how})${full ? '' : `, ${formatMoney(balance(inv))} left`}`, dec: 'Auto',
    feed: `${c.name} paid ${formatMoney(p.amountCents)} on ${inv.id}. ${full ? 'Paid in full.' : `${formatMoney(balance(inv))} left.`}` });
  for (const u of r.offerUpdates) {
    const o = db.offers.find((x) => x.id === u.id)!;
    o.status = u.status;
    if (u.status === 'fulfilled') o.fulfilledAt = now();
    if (u.status !== 'earned') continue;
    o.earnedAt = now();
    if (o.kind === 'perk') act({ label: 'Payment', action: 'Perk earned', client: c.name, clientId: c.id, reason: `${formatMoney(o.payCents)} arrived by the deadline: ${o.perkName}`, dec: 'Auto', feed: `${c.name} earned ${o.perkName}. Deliver it, then mark it fulfilled.` });
    else act({ label: 'Payment', action: 'Credit earned', client: c.name, clientId: c.id, reason: `Paid ${inv.id} in full by the deadline: ${o.percent}% off their next invoice`, dec: 'Auto', feed: `${c.name} earned ${o.percent}% off their next invoice.` });
  }
  agent.sweep(); // a payment can keep a promise
  commit();      // payment, invoice and offers are written in one transaction
  return true;
}

/** The owner records money that arrived by bank transfer or cheque. */
function recordPayment(invoiceId: string, amount: unknown, receivedOn: unknown) {
  const inv = db.invoices.find((i) => i.id === invoiceId);
  if (!inv) throw new Error('No such invoice.');
  if (inv.status !== 'open') throw new Error(`${inv.id} is already paid.`);
  const cents = Math.round(Number(String(amount ?? '').replace(/[$,\s]/g, '')) * 100);
  if (!Number.isFinite(cents) || cents < 1) throw new Error('Enter the amount received.');
  if (cents > balance(inv)) throw new Error(`That’s more than the ${formatMoney(balance(inv))} balance.`);
  const today = ymd(new Date()), day = receivedOn == null || receivedOn === '' ? today : String(receivedOn);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw new Error('Enter the date the money arrived.');
  if (day > today) throw new Error('The date received can’t be in the future.');
  applyPayment({ invoiceId: inv.id, amountCents: cents, via: 'manual', receivedOn: day });
  return { toast: `Recorded ${formatMoney(cents)} from ${clientOf(inv).name}.` };
}

// ---------- client simulator ----------
async function simulate(kind: string) {
  const C = (id: string) => db.clients.find((c) => c.id === id)!;
  if (kind === 'never') {
    const c = C('lumen'), inv = db.invoices.find((i) => i.id === 'INV-1043')!;
    say(c.id, { k: 'client', who: c.contactFull, t: 'We never got the invoice.' });
    const text = `Sorry about that, ${c.contactName}! Here is ${inv.id} for ${formatMoney(balance(inv))} again, here: ${payLink(inv.id)}`;
    const sent = await sendEmail(c.email, `${inv.id} from ${S().owner.business} (resent)`, text);
    say(c.id, { k: 'agent', t: text });
    inv.statusNote = 'Invoice resent';
    act({ label: 'Reply', action: 'Invoice resent', client: c.name, reason: 'Client said “We never got the invoice”', dec: 'Auto', feed: `Lumen Health said they never got the invoice. ${sent.ok ? 'Emailed' : 'Drafted'} it again with the payment link.` });
    commit(); return { toast: `Agent ${sent.ok ? 'emailed' : 'drafted'} INV-1043 to Lumen Health again.` };
  }
  if (kind === 'revisions') {
    const c = C('harbor');
    say(c.id, { k: 'client', who: c.contactFull, t: 'We thought revisions were included.' });
    say(c.id, { k: 'agent', t: 'Two rounds are included, per the proposal:', q: 'Includes logo, brand guidelines and 2 rounds of revisions. Additional revisions billed at $150/hour.' });
    act({ label: 'Reply', action: 'Scope clarified', client: c.name, reason: 'Quoted the contract: 2 rounds included, extra at $150/hour', dec: 'Auto', feed: 'Harbor Coffee thought revisions were included. Replied quoting the contract.' });
    commit(); return { toast: 'Agent replied to Harbor Coffee with the contract terms.' };
  }
  if (kind === 'discount') {
    const c = C('brightside'), inv = db.invoices.find((i) => i.id === 'INV-1044')!;
    if (inv.status !== 'open') throw new Error('Brightside has already paid.');
    if (db.approvals.some((a) => a.clientId === c.id)) throw new Error('Brightside’s request is already waiting in Approvals.');
    const client = ruleClient(c), history = agent.historyOf(c.id), ri = ruleInvoice(inv);
    const askAt = now(), ask = 'Can we get 20% off? Things have been slow this quarter.';
    say(c.id, { k: 'client', who: c.contactFull, t: ask });
    const o = chooseOffer(client, ri, history, S().limits);
    let offer: any = { type: 'none', percent: 0, deadline: null, reason: o.reason, payNowCents: null };
    let why = `${c.contactName} asked for 20%, above your limits.`;
    let reply = `Hi ${c.contactName},\n\nThanks for being upfront, and sorry to hear things have been slow. We aren’t able to offer a discount on ${inv.id}, but you can pay whenever you’re ready here: ${payLink(inv.id)}\n\nThanks,\nMaya`;
    if (o.type !== 'none') {
      const p = decide({ kind: o.type, percent: o.percent, requestedPercent: 20 }, { client, invoice: ri, history, timeZone: tz }, S().limits);
      if (p.counteroffer) {
        offer = { ...p.counteroffer, reason: o.reason };
        why = `${p.reasons.join(' ')} The agent suggests your in-limit offer instead.`;
        reply = `${p.suggestedReply!.replace(/\n\nThank you!$/, '')}\n\nPay here: ${payLink(inv.id)}\n\nThanks,\nMaya`;
      }
    }
    db.approvals.push({ id: `brightside-${Date.now()}`, invoiceId: inv.id, clientId: c.id, ask, askBy: c.contactFull, askAt, why, reply, offer });
    say(c.id, { k: 'sys', t: 'Waiting for Maya’s approval.' });
    act({ label: 'Flagged', action: offer.type === 'none' ? 'Discount request sent to you' : 'Counteroffer sent to you', client: c.name, reason: `Asked for 20%; ${offer.type === 'none' ? o.reason : `suggested ${offer.percent}% ${offer.type === 'next_invoice_credit' ? 'next-invoice credit' : 'discount'}`}`, dec: 'Asked', feed: `Brightside Realty asked for 20% off. ${offer.type === 'none' ? 'Waiting for you.' : `Suggested a ${offer.percent}% ${offer.type === 'next_invoice_credit' ? 'next-invoice credit' : 'discount'} instead; waiting for you.`}` });
    commit(); return { toast: 'New approval: Brightside Realty asked for 20% off.' };
  }
  if (kind === 'pay') {
    const inv = db.invoices.find((i) => i.id === 'INV-1045')!;
    if (inv.status !== 'open') throw new Error('Oakline’s invoice is already paid.');
    applyPayment({ invoiceId: inv.id, amountCents: balance(inv), via: 'simulated' });
    return { toast: `Oakline Fitness paid ${formatMoney(inv.amountCents)}.` };
  }
  throw new Error('Unknown simulation.');
}

// ---------- invoice page (what the client sees; read-only) ----------
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
function invoicePage(inv: InvoiceDoc) {
  const c = clientOf(inv), due = balance(inv), o = offerOn(inv), live = Boolean(o);
  const offerHtml = !live ? '' : o!.kind === 'perk'
    ? `<div class="offer">Pay at least <b>${formatMoney(o!.payCents)}</b> by ${esc(fmtDay(o!.deadline))} and get <b>${esc(o!.sayAs ?? o!.perkName ?? 'a perk')}</b>, free.</div>`
    : o!.kind === 'next_invoice_credit'
    ? `<div class="offer">Pay the full ${formatMoney(due)} by ${esc(formatDeadline(o!.deadline, tz))} and get <b>${o!.percent}% off your next invoice</b>.</div>`
    : `<div class="offer">Pay <b>${formatMoney(o!.payCents - inv.paidCents)}</b> by ${esc(formatDeadline(o!.deadline, tz))} (${o!.percent}% early-payment discount).</div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${inv.id} · ${esc(S().owner.business)}</title>
<style>body{margin:0;background:#F6F8FA;font:16px/1.55 -apple-system,Segoe UI,Arial,sans-serif;color:#1A1A1A;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}.c{background:#fff;border:1px solid #E5E7EB;border-radius:14px;padding:28px;max-width:420px;width:100%;box-shadow:0 8px 24px rgba(16,24,40,.08)}h1{color:#1F3A5F;font-size:20px;margin:0 0 4px}.m{color:#6B7280;font-size:14px}.big{font-size:40px;font-weight:700;color:#1F3A5F;margin:16px 0 4px;letter-spacing:-.02em}.offer{background:#E8F7EF;color:#1E7A4A;border-radius:10px;padding:12px 14px;margin:14px 0;font-size:14.5px}.t{font-size:12.5px;color:#6B7280;margin-top:12px;text-align:center}.paid{color:#1E7A4A;font-weight:700;font-size:18px;margin:0 0 12px}</style></head><body><div class="c">
<h1>${esc(S().owner.business)}</h1><div class="m">${inv.id} · ${esc(c.name)}</div>
${inv.status === 'paid' ? `<p class="paid" style="margin-top:16px">Paid in full. Thank you!</p>` : `<div class="big">${formatMoney(due)}</div><div class="m">Balance due${inv.paidCents ? ` (${formatMoney(inv.paidCents)} already paid)` : ''}</div>${offerHtml}
<div class="t">Please pay by bank transfer using the details on your invoice. This page updates once your payment arrives.</div>`}
</div></body></html>`;
}

// ---------- http ----------
const readBody = (req: IncomingMessage) => new Promise<Buffer>((ok, bad) => { const ch: Buffer[] = []; req.on('data', (d) => ch.push(d)); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', bad); });
const readJson = async (req: IncomingMessage) => { try { return JSON.parse((await readBody(req)).toString() || '{}'); } catch { return {}; } };
const send = (res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
const json = (res: ServerResponse, status: number, data: any) => send(res, status, JSON.stringify(data && typeof data.toast === 'string' ? { ...data, toast: tidy(data.toast) } : data && typeof data.error === 'string' ? { ...data, error: tidy(data.error) } : data), 'application/json');

const num = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
/** Checks and fills a perk from the catalog form. Money comes in as dollars. */
function perkFrom(b: any, old?: Perk): Perk {
  const name = String(b.name ?? old?.name ?? '').trim().slice(0, 80);
  if (!name) throw new Error('A perk needs a name.');
  const cost = b.cost !== undefined ? Math.round(Number(b.cost) * 100) : old?.costCents;
  if (!Number.isFinite(cost) || cost! <= 0) throw new Error('Enter what the perk costs you, above zero.');
  const tiers = (Array.isArray(b.tiers) ? b.tiers : old?.tiers ?? ['watch']).filter((t: any) => (TIERS as readonly string[]).includes(t));
  if (!tiers.length) throw new Error(`Tiers must be from: ${TIERS.join(', ')}.`);
  return {
    id: old?.id ?? uid(), name, description: String(b.description ?? old?.description ?? '').slice(0, 300),
    sayAs: String(b.sayAs ?? old?.sayAs ?? `a ${name.toLowerCase()}`).trim().slice(0, 120), costCents: cost!,
    minPayCents: b.minPay !== undefined ? Math.round(num(b.minPay, 0, 1e9, 0) * 100) : old?.minPayCents ?? 0,
    minPayPercentOfDebt: num(b.minPayPercentOfDebt, 0, 100, old?.minPayPercentOfDebt ?? 0),
    tiers, maxPerClient: Math.round(num(b.maxPerClient, 1, 100, old?.maxPerClient ?? 1)), active: b.active !== undefined ? Boolean(b.active) : old?.active ?? true,
  };
}
/** The AI agent and voice services identify themselves with a shared secret, when one is set. */
const agentOk = (req: IncomingMessage) => !env.agentSecret || req.headers['x-agent-secret'] === env.agentSecret;

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', env.publicUrl);
  const path = url.pathname;
  try {
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) return send(res, 200, readFileSync(BRIEFING_PAGE, 'utf8'));
    if (req.method === 'GET' && path === '/details') return send(res, 200, readFileSync(APP_PAGE, 'utf8'));
    if (req.method === 'GET' && path === '/api/state') return json(res, 200, publicState());
    if (req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(publicState())}\n\n`);
      listeners.add(res); req.on('close', () => listeners.delete(res));
      return;
    }
    let m = path.match(/^\/api\/invoices\/([\w-]+)\/chase$/);
    if (req.method === 'POST' && m) return json(res, 200, await chase(m[1]));
    m = path.match(/^\/api\/invoices\/([\w-]+)\/payments$/);
    if (req.method === 'POST' && m) { const b = await readJson(req); return json(res, 200, recordPayment(m[1], b.amount, b.receivedOn)); }
    m = path.match(/^\/api\/approvals\/([\w-]+)$/);
    if (req.method === 'POST' && m) { const b = await readJson(req); return json(res, 200, await resolveApproval(m[1], b.action, b.reply)); }
    m = path.match(/^\/api\/clients\/([\w-]+)\/pause$/);
    if (req.method === 'POST' && m) {
      const c = db.clients.find((x) => x.id === m![1]); if (!c) return json(res, 404, { error: 'No such client' });
      c.paused = Boolean((await readJson(req)).paused);
      act({ label: 'Paused', action: c.paused ? 'Chasing paused' : 'Chasing resumed', client: c.name, reason: 'Changed by Maya', dec: 'Asked', feed: `${c.paused ? 'Paused' : 'Resumed'} chasing for ${c.name}.` });
      commit(); return json(res, 200, { toast: c.paused ? `Chasing paused for ${c.name}.` : `Chasing resumed for ${c.name}.` });
    }
    if (req.method === 'POST' && path === '/api/limits') {
      const b = await readJson(req), L = S().limits;
      L.nextInvoiceCredit.enabled = b.creditOn !== false; L.nextInvoiceCredit.maxPercent = num(b.creditMax, 0, 5, L.nextInvoiceCredit.maxPercent); L.nextInvoiceCredit.payWithinHours = num(b.creditHours, 1, 336, L.nextInvoiceCredit.payWithinHours);
      L.earlyPayDiscount.enabled = b.discOn !== false; L.earlyPayDiscount.maxPercent = num(b.discMax, 0, 5, L.earlyPayDiscount.maxPercent); L.earlyPayDiscount.payWithinHours = num(b.discHours, 1, 336, L.earlyPayDiscount.payWithinHours);
      if (b.perksOn !== undefined) L.perks.enabled = Boolean(b.perksOn);
      L.perks.budgetPercent = num(b.perkBudgetPercent, 0, 20, L.perks.budgetPercent); L.perks.payWithinDays = num(b.perkPayWithinDays, 1, 30, L.perks.payWithinDays);
      L.maxPromiseDays = num(b.maxPromiseDays, 1, 120, L.maxPromiseDays); L.autoApproveUnderCents = Math.round(num(b.autoApproveUnder, 0, 1e7, L.autoApproveUnderCents / 100) * 100);
      L.calls.startHour = num(b.callStartHour, 0, 23, L.calls.startHour); L.calls.endHour = num(b.callEndHour, 1, 24, L.calls.endHour);
      L.calls.maxPerDay = num(b.callsPerDay, 0, 5, L.calls.maxPerDay); L.calls.maxPerWeek = num(b.callsPerWeek, 0, 14, L.calls.maxPerWeek);
      act({ label: 'Reply', action: 'Limits updated', client: '—', reason: `Credit ${L.nextInvoiceCredit.enabled ? `${L.nextInvoiceCredit.maxPercent}% within ${L.nextInvoiceCredit.payWithinHours}h` : 'off'}; discount ${L.earlyPayDiscount.enabled ? `${L.earlyPayDiscount.maxPercent}% within ${L.earlyPayDiscount.payWithinHours}h` : 'off'}`, dec: 'Asked', feed: 'You updated the agent’s limits.' });
      commit(); return json(res, 200, { toast: 'Limits saved. The agent uses them from the next message.' });
    }
    if (req.method === 'POST' && path === '/api/chat') {
      const b = await readJson(req);
      const history: ChatTurn[] = Array.isArray(b.history) ? b.history.filter((t: any) => (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string').map((t: any) => ({ role: t.role, content: t.content.slice(0, 2000) })) : [];
      const message = String(b.message ?? '').slice(0, 1000).trim();
      if (!message) return json(res, 400, { error: 'Type a message first.' });
      return json(res, 200, await chat(chatDeps(), history, message));
    }
    m = path.match(/^\/api\/simulate\/(\w+)$/);
    if (req.method === 'POST' && m) return json(res, 200, await simulate(m[1]));
    if (req.method === 'POST' && path === '/api/reset') { Object.assign(db, seed(seedArgs())); agent.sweep(); commit(); return json(res, 200, { toast: 'Demo reset.' }); }

    // ----- JSON API for the web UI (see README → API) -----
    if (req.method === 'GET' && path === '/api/clients') return json(res, 200, db.clients.map((c) => agent.clientRow(c)));
    m = path.match(/^\/api\/clients\/([\w-]+)$/);
    if (req.method === 'GET' && m) return json(res, 200, agent.clientCard(m[1]));
    m = path.match(/^\/api\/clients\/([\w-]+)\/mandate$/);
    if (req.method === 'GET' && m) return json(res, 200, agent.mandateOf(agent.client(m[1])));
    m = path.match(/^\/api\/clients\/([\w-]+)\/news$/);
    if (req.method === 'POST' && m) { const c = agent.client(m[1]); const signals = await agent.refreshNews(c, new Date(), true); return json(res, 200, { source: modes().news, signals, assessment: agent.assessmentOf(c) }); }
    m = path.match(/^\/api\/clients\/([\w-]+)\/call$/);
    if (req.method === 'POST' && m) return json(res, 200, await agent.placeCall(m[1]));
    if (req.method === 'GET' && path === '/api/perks') return json(res, 200, db.perks);
    if (req.method === 'POST' && path === '/api/perks') { const perk = perkFrom(await readJson(req)); db.perks.push(perk); commit(); return json(res, 200, { perk, toast: `Added ${perk.name}.` }); }
    m = path.match(/^\/api\/perks\/([\w-]+)$/);
    if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
      const i = db.perks.findIndex((x) => x.id === m![1]); if (i < 0) return json(res, 404, { error: 'No such perk.' });
      if (req.method === 'DELETE') { const [gone] = db.perks.splice(i, 1); commit(); return json(res, 200, { toast: `Removed ${gone.name}.` }); }
      db.perks[i] = perkFrom(await readJson(req), db.perks[i]); commit(); return json(res, 200, { perk: db.perks[i], toast: `Saved ${db.perks[i].name}.` });
    }
    if (req.method === 'GET' && path === '/api/offers') return json(res, 200, [...db.offers].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((o) => ({ ...o, client: db.clients.find((c) => c.id === o.clientId)?.name, label: agent.offerLabel(o) })));
    m = path.match(/^\/api\/offers\/([\w-]+)\/fulfil$/);
    if (req.method === 'POST' && m) {
      const o = db.offers.find((x) => x.id === m![1]); if (!o) return json(res, 404, { error: 'No such offer.' });
      if (o.status !== 'earned') throw new Error('Only an earned offer can be marked fulfilled.');
      o.status = 'fulfilled'; o.fulfilledAt = now(); const c = agent.client(o.clientId);
      act({ label: 'Reply', action: 'Perk delivered', client: c.name, clientId: c.id, reason: agent.offerLabel(o), dec: 'Asked', feed: `You delivered ${o.perkName ?? agent.offerLabel(o)} to ${c.name}.` });
      commit(); return json(res, 200, { toast: 'Marked as delivered.' });
    }
    if (req.method === 'GET' && path === '/api/queue') return json(res, 200, { voice: modes().voice, queue: agent.queueView() });
    if (req.method === 'GET' && path === '/api/metrics') return json(res, 200, agent.metrics(num(url.searchParams.get('days'), 1, 365, 30)));
    if (req.method === 'GET' && path === '/api/audit') {
      const cid = url.searchParams.get('clientId'), call = url.searchParams.get('callId');
      return json(res, 200, db.audit.filter((a) => (!cid || a.clientId === cid) && (!call || a.callId === call)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, num(url.searchParams.get('limit'), 1, 1000, 200)));
    }

    // ----- calls: the plug point for the AI agent and the voice layer (see README) -----
    if (req.method === 'GET' && path === '/api/calls') return json(res, 200, [...db.calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(agent.publicCall));
    m = path.match(/^\/api\/calls\/([\w-]+)$/);
    if (req.method === 'GET' && m) return json(res, 200, agent.publicCall(agent.callDoc(m[1])));
    if (req.method === 'POST' && path.startsWith('/api/calls')) {
      if (!agentOk(req)) return json(res, 401, { error: 'Missing or wrong x-agent-secret header.' });
      const b = await readJson(req);
      if (path === '/api/calls') return json(res, 200, await agent.startCall(String(b.clientId ?? ''), b.channel === 'voice' ? 'voice' : 'simulator'));
      m = path.match(/^\/api\/calls\/([\w-]+)\/(actions|heard|say|turn|end)$/);
      if (m) {
        const [, id, what] = m;
        if (what === 'actions') return json(res, 200, agent.action(id, b.tool, b.input));
        if (what === 'heard') return json(res, 200, agent.heard(id, b.text ?? ''));
        if (what === 'say') return json(res, 200, agent.speak(id, b.text ?? ''));
        if (what === 'turn') return json(res, 200, await agent.turn(id, b.text ?? ''));
        return json(res, 200, await agent.endCall(id, { recordingUrl: b.recordingUrl, answeredBy: b.answeredBy }));
      }
    }

    m = path.match(/^\/pay\/([\w-]+)$/);
    if (req.method === 'GET' && m) {
      const inv = db.invoices.find((i) => i.id === m![1]);
      return inv ? send(res, 200, invoicePage(inv)) : send(res, 404, 'Invoice not found');
    }
    send(res, 404, 'Not found');
  } catch (err) {
    console.error(err);
    if (path.startsWith('/api/')) return json(res, 400, { error: (err as Error).message });
    send(res, 500, `Something went wrong: ${esc((err as Error).message)}`);
  }
}).listen(env.port, () => {
  console.log(`\n  Bottomline is live:  ${env.publicUrl}`);
  console.log(`  Details page:    ${env.publicUrl}/details  (${APP_PAGE})`);
  console.log(`  Database:        MongoDB “${dbName()}”`);
  console.log(`  Modes:           ${JSON.stringify(modes())}\n`);
});

// The scheduler: once a minute, expire offers, settle promises, refresh the call queue, and place the next call if a voice service is connected.
agent.sweep();
setInterval(() => { agent.tick().catch((e) => console.warn('[scheduler]', (e as Error).message)); }, 60_000).unref();
