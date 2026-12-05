// Live server for the Bottomline app. Serves the briefing (public/briefing.html) and details (public/details.html)
// with real data: Chase → offer rules → Claude email → Stripe test payment → invoice updates live.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, save, seed, type DB, type StoredInvoice, type StoredClient, type Act } from './store.ts';
import { env, modes, stripe, writeWithClaude, sendEmail } from './services.ts';
import { chooseOffer } from '../lib/agent/offers.ts';
import { decide } from '../lib/agent/policy.ts';
import { newCredit, settleCredit } from '../lib/agent/credits.ts';
import { formatMoney, formatDeadline, DAY_MS } from '../lib/agent/money.ts';
import { buildReminderPrompt, checkReminder, parseEmail, reminderSlotValues, templateReminder, type ReminderInput } from '../lib/agent/reminder.ts';
import { fillSlots } from '../lib/agent/reply.ts';
import { chat, type ChatTurn } from './chat.ts';

const here = dirname(fileURLToPath(import.meta.url));
const APP_PAGE = resolve(here, '..', process.env.APP_PAGE ?? 'public/details.html');
const BRIEFING_PAGE = join(here, '..', 'public', 'briefing.html');
let db: DB = load(env.demoEmail, env.publicUrl);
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
const balance = (i: StoredInvoice) => Math.max(0, i.amountCents - i.paidCents);
const lateDays = (i: StoredInvoice) => Math.floor((Date.now() - Date.parse(i.dueDate + 'T23:59:59Z')) / DAY_MS) + 1;
const clientOf = (i: StoredInvoice) => db.clients.find((c) => c.id === i.clientId)!;
const invoiceOf = (clientId: string) => db.invoices.find((i) => i.clientId === clientId);
const payLink = (id: string) => `${env.publicUrl}/pay/${id}`;
const tidy = (t: string) => t.replace(/\.\.(?!\.)/g, '.'); // "Harbor Coffee Co." + "."
const act = (a: Omit<Act, 'at'>) => db.activity.unshift({ ...a, feed: tidy(a.feed), reason: tidy(a.reason), at: now() });
const say = (clientId: string, m: Omit<DB['threads'][string][number], 'at'>) => (db.threads[clientId] ??= []).push({ ...m, at: now() });
const clearWaiting = (clientId: string) => { db.threads[clientId] = (db.threads[clientId] ?? []).filter((m) => !(m.k === 'sys' && /approval/.test(m.t))); };

function statusOf(i: StoredInvoice, c: StoredClient) {
  if (i.status === 'paid') {
    const last = db.payments.find((p) => p.invoiceId === i.id);
    return { status: `Paid ${last ? fmtDay(last.paidAt) : ''}`.trim(), st: 'paid' };
  }
  if (i.paidCents > 0) return { status: `Partly paid — ${formatMoney(balance(i))} left`, st: '' };
  const o = i.pendingOffer;
  if (o && Date.parse(o.deadline) > Date.now()) return { status: o.type === 'next_invoice_credit' ? `Credit offered — ${o.percent}% off next invoice` : `Offer sent — ${o.percent}% off`, st: '' };
  if (c.paused) return { status: i.disputed ? 'Disputed — chasing paused' : 'Chasing paused', st: 'paused' };
  if (i.statusNote) return { status: i.statusNote, st: '' };
  if (i.remindersSent === 0) return { status: lateDays(i) > 0 ? 'Not chased yet' : 'Not due', st: '' };
  return { status: `Reminder ${i.remindersSent} sent`, st: '' };
}

function creditNote(c: DB['credits'][number]) {
  if (c.status === 'earned') return 'Paid in full on time · applies to their next invoice';
  if (c.status === 'applied') return `Applied to ${c.appliedToInvoiceId}`;
  return Date.parse(c.deadline) > Date.now() ? `Earned if paid in full by ${formatDeadline(c.deadline, tz)}` : 'Deadline passed without full payment';
}

// ---------- payroll forecast (same model as the details page chart) ----------
const PAYROLL_CENTS = 16_000_00, CASH_AT_PAYROLL_CENTS = 12_200_00;
const collectedCents = () => db.payments.reduce((s, p) => s + p.amountCents, 0);
const payrollDate = () => fmtDay(new Date(Date.now() + 14 * DAY_MS).toISOString());
const shortfallCents = () => PAYROLL_CENTS - (CASH_AT_PAYROLL_CENTS + collectedCents());

// ---------- the daily briefing: headline + up to 3 next actions, chosen by code ----------
function previewOffer(inv: StoredInvoice, c: StoredClient): string {
  if (inv.pendingOffer && Date.parse(inv.pendingOffer.deadline) > Date.now()) return `Reminds them of the ${inv.pendingOffer.percent}% ${inv.pendingOffer.type === 'next_invoice_credit' ? 'next-invoice credit' : 'discount'} already offered.`;
  if (inv.paidCents > 0) return `${formatMoney(inv.paidCents)} already paid. Friendly reminder for the rest.`;
  const client = { id: c.id, name: c.name, contactName: c.contactName }, history = { clientId: c.id, source: 'mongo' as const, ...c.history };
  const ruleInvoice = { ...inv, amountCents: balance(inv) } as any;
  const o = chooseOffer(client, ruleInvoice, history, db.limits);
  if (o.type === 'none') return 'Friendly reminder, no discount.';
  const p = decide({ kind: o.type, percent: o.percent }, { client, invoice: ruleInvoice, history }, db.limits);
  if (p.decision !== 'auto') return 'Friendly reminder. An offer would need your approval, so it’s left out.';
  return o.type === 'next_invoice_credit' ? `Includes ${o.percent}% off their next invoice if they pay in full within ${db.limits.nextInvoiceCredit.payWithinHours} hours.` : `Includes ${o.percent}% off if they pay within ${db.limits.earlyPayDiscount.payWithinHours} hours.`;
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
    greeting: `${greeting}, ${db.owner.name}`,
    headline: sf > 0
      ? { tone: 'warn', text: `You’ll be ${formatMoney(sf)} short for payroll on ${payrollDate()} if late invoices stay unpaid.` }
      : { tone: 'good', text: `Payroll on ${payrollDate()} is covered, with ${formatMoney(-sf)} to spare.` },
    stats: { owed: formatMoney(open.reduce((s, i) => s + balance(i), 0)), overdue: formatMoney(open.filter((i) => lateDays(i) > 0).reduce((s, i) => s + balance(i), 0)), collected: formatMoney(collectedCents()) },
    actions: actions.slice(0, 3),
  };
}
function overview() {
  const sf = shortfallCents();
  return {
    owed: db.invoices.filter((i) => i.status === 'open').reduce((s, i) => s + balance(i), 0) / 100,
    collected: collectedCents() / 100,
    payroll: { date: payrollDate(), amount: PAYROLL_CENTS / 100, shortfall: sf / 100 },
    invoices: db.invoices.map((i) => { const c = clientOf(i); return { id: i.id, client: c.name, amount: i.amountCents / 100, balance: balance(i) / 100, days_late: lateDays(i), status: statusOf(i, c).status, chasing_paused: c.paused, disputed: Boolean(i.disputed) }; }),
    approvals: db.approvals.map((a) => ({ id: a.id, client: db.clients.find((x) => x.id === a.clientId)!.name, ask: a.ask, why: a.why })),
    limits: { next_invoice_credit_percent: db.limits.nextInvoiceCredit.maxPercent, early_pay_discount_percent: db.limits.earlyPayDiscount.maxPercent },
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
  recent: (n: number) => [...db.activity].sort((a, b) => b.at.localeCompare(a.at)).slice(0, n).map((a) => ({ time: stamp(a.at), feed: a.feed })),
  ownerName: db.owner.name, business: db.owner.business,
});

// ---------- the state the UI renders ----------
function publicState() {
  const m = modes();
  const lastContact = (cid: string) => { const t = db.threads[cid] ?? []; return t.length ? rel(t[t.length - 1].at) : '—'; };
  return {
    live: true,
    modes: m,
    briefing: briefing(),
    today: new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: tz }),
    chartStart: now(),
    payrollLabel: fmtDay(new Date(Date.now() + 14 * DAY_MS).toISOString()),
    collected: db.payments.reduce((s, p) => s + p.amountCents, 0) / 100,
    limits: db.limits,
    invoices: db.invoices.map((i) => {
      const c = clientOf(i);
      return { client: c.name, clientId: c.id, id: i.id, amount: i.amountCents / 100, balance: balance(i) / 100, due: dueFmt(i.dueDate), days: lateDays(i), risk: c.risk, tip: c.tip, expect: c.expect, payUrl: payLink(i.id), ...statusOf(i, c) };
    }),
    clients: db.clients.map((c) => ({ id: c.id, name: c.name, contact: c.contactFull, email: c.displayEmail, last: lastContact(c.id), paused: c.paused })),
    threads: Object.fromEntries(db.clients.map((c) => [c.name, (db.threads[c.id] ?? []).map((t) => ({ k: t.k, w: `${t.k === 'agent' ? 'Agent' : t.who ?? c.contactFull} · ${rel(t.at)}`, t: t.t, q: t.q, t2: t.t2, ok: t.ok }))])),
    log: [...db.activity].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60).map((a) => ({ time: stamp(a.at), label: a.label, action: a.action, client: a.client, reason: a.reason, dec: a.dec, feed: a.feed })),
    approvals: db.approvals.map((a) => {
      const c = db.clients.find((x) => x.id === a.clientId)!, i = db.invoices.find((x) => x.id === a.invoiceId)!;
      return { id: a.id, client: c.name, ini: initials(c.name), inv: a.invoiceId, amount: balance(i) / 100, ask: a.ask, askBy: `${a.askBy} · ${rel(a.askAt)}`, why: a.why, reply: a.reply,
        offer: { type: a.offer.type, percent: a.offer.percent, deadline: a.offer.deadline ? formatDeadline(a.offer.deadline, tz) : null, reason: a.offer.reason } };
    }),
    credits: db.credits.map((c) => ({ client: c.label ?? db.clients.find((x) => x.id === c.clientId)?.name ?? c.clientId, percent: c.percent, src: c.sourceInvoiceId, status: c.status, note: creditNote(c) })),
    outbox: db.outbox.slice(0, 10),
  };
}
function commit() {
  save(db);
  const payload = `data: ${JSON.stringify(publicState())}\n\n`;
  for (const res of listeners) res.write(payload);
}

// ---------- offers ----------
function recordOffer(inv: StoredInvoice, c: StoredClient, offer: { type: 'next_invoice_credit' | 'early_pay_discount'; percent: number; deadline: string; payNowCents: number | null }) {
  inv.pendingOffer = { type: offer.type, percent: offer.percent, deadline: offer.deadline, payNowCents: offer.payNowCents ?? inv.amountCents };
  inv.adjustments = [...(inv.adjustments ?? []), { kind: offer.type, percent: offer.percent, status: 'offered' }];
  c.history.lastOfferAt = now();
  if (offer.type === 'next_invoice_credit') {
    db.credits.unshift(newCredit({ ...offer, reason: '', payNowCents: offer.payNowCents ?? inv.amountCents }, inv as any));
    c.history.creditsReceived += 1;
  }
}

// ---------- chase: offer → policy → Claude → email ----------
async function chase(invoiceId: string) {
  const inv = db.invoices.find((i) => i.id === invoiceId);
  if (!inv || inv.status !== 'open') throw new Error('That invoice is already paid.');
  const c = clientOf(inv);
  if (c.paused) throw new Error(`Chasing is paused for ${c.name.replace(/\.$/, '')}. Say “resume ${c.name.split(' ')[0]}” to turn it back on.`);
  const client = { id: c.id, name: c.name, contactName: c.contactName };
  const history = { clientId: c.id, source: 'mongo' as const, ...c.history };
  const ruleInvoice = { ...inv, amountCents: balance(inv) } as any;

  let offer: any = null, offerNote = '';
  const open = inv.pendingOffer && Date.parse(inv.pendingOffer.deadline) > Date.now();
  if (open) offer = { ...inv.pendingOffer, reason: 'Reminding them of the offer already made.' };
  else if (inv.paidCents > 0) offerNote = 'Already partly paid, so no new offer.';
  else {
    const o = chooseOffer(client, ruleInvoice, history, db.limits);
    offerNote = o.reason;
    if (o.type !== 'none') {
      const p = decide({ kind: o.type, percent: o.percent }, { client, invoice: ruleInvoice, history }, db.limits);
      if (p.decision === 'auto') offer = o;
      else act({ label: p.decision === 'blocked' ? 'Blocked' : 'Flagged', action: 'Offer left out', client: c.name, reason: p.reasons.join(' '), dec: p.decision === 'blocked' ? 'Blocked' : 'Asked', feed: `Left the ${o.percent}% offer out of the reminder to ${c.name}: ${p.reasons.join(' ')}` });
    }
  }

  const r: ReminderInput = { client, invoice: inv as any, amountDueCents: balance(inv), daysLate: Math.max(0, lateDays(inv)), remindersSent: inv.remindersSent, offer, ownerName: db.owner.name, businessName: db.owner.business };
  let raw = await writeWithClaude(buildReminderPrompt(r));
  let writtenBy: 'claude' | 'template' = 'claude';
  const problems = raw ? checkReminder(raw, r) : ['Claude not connected'];
  if (!raw || problems.length) { raw = templateReminder(r); writtenBy = 'template'; }
  const { subject, body } = parseEmail(fillSlots(raw, reminderSlotValues(r, payLink(inv.id), tz)));
  const sent = await sendEmail(c.email, subject, body);

  inv.remindersSent += 1; inv.statusNote = undefined;
  if (offer && !open) recordOffer(inv, c, offer);
  db.outbox.unshift({ at: now(), to: c.email || '(no DEMO_CLIENT_EMAIL set)', subject, body, invoiceId: inv.id, delivered: sent.ok ? 'resend' : 'outbox-only', writtenBy, note: [writtenBy === 'template' ? `Safe template used (${problems.join(', ')})` : '', sent.note ?? ''].filter(Boolean).join(' · ') || undefined });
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
  const inv = db.invoices.find((i) => i.id === a.invoiceId)!, c = clientOf(inv);
  db.approvals = db.approvals.filter((x) => x !== a);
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
    recordOffer(inv, c, { type: o.type, percent: o.percent, deadline: o.deadline, payNowCents: o.payNowCents });
  } else inv.statusNote = 'Reply sent — full amount due';
  db.outbox.unshift({ at: now(), to: c.email || '(no DEMO_CLIENT_EMAIL set)', subject: `Re: ${inv.id}`, body: text, invoiceId: inv.id, delivered: sent.ok ? 'resend' : 'outbox-only', writtenBy: 'maya', note: sent.note });
  say(c.id, { k: 'agent', t: text });
  say(c.id, { k: 'sys', ok: true, t: `Approved by Maya · ${sent.ok ? 'emailed' : 'saved to outbox'}` });
  const what = o.type === 'next_invoice_credit' ? `${o.percent}% next-invoice credit offered` : o.type === 'early_pay_discount' ? `${o.percent}% discount offered` : 'Reply sent, no discount';
  act({ label: 'Reply', action: what, client: c.name, reason: `Approved by Maya${o.deadline ? `; pay by ${formatDeadline(o.deadline, tz)}` : '; full amount due'}`, dec: 'Asked', feed: `Sent your approved reply to ${c.name}${o.type === 'none' ? ': no discount, full amount due.' : `: ${what}.`}` });
  commit();
  return { toast: `Approved. Reply ${sent.ok ? 'emailed' : 'saved'} to ${c.name}.` };
}

// ---------- payments ----------
function applyPayment(p: { sessionId: string; invoiceId: string; amountCents: number; via: 'stripe' | 'simulated' }) {
  if (db.payments.some((x) => x.sessionId === p.sessionId)) return false; // webhook + return page can both report one payment
  const inv = db.invoices.find((i) => i.id === p.invoiceId);
  if (!inv) return false;
  const c = clientOf(inv), paidAt = now();
  db.payments.unshift({ ...p, paidAt });
  inv.paidCents += p.amountCents;

  const o = inv.pendingOffer, inTime = o && Date.parse(paidAt) <= Date.parse(o.deadline);
  if (o?.type === 'early_pay_discount' && inTime && inv.paidCents >= o.payNowCents) {
    inv.paidCents = inv.amountCents;
    inv.adjustments = (inv.adjustments ?? []).map((a) => a.kind === 'early_pay_discount' ? { ...a, status: 'applied' } : a);
    act({ label: 'Payment', action: 'Discount applied', client: c.name, reason: `${o.percent}% early-payment discount, paid in time`, dec: 'Auto', feed: `${o.percent}% early-payment discount applied to ${inv.id}.` });
  }
  const full = inv.paidCents >= inv.amountCents;
  if (full) { inv.status = 'paid'; inv.pendingOffer = null; }
  say(c.id, { k: 'sys', ok: true, t: `Payment of ${formatMoney(p.amountCents)} received${p.via === 'stripe' ? ' via Stripe (test mode)' : ' (simulated)'}${full ? ' · paid in full' : ` · ${formatMoney(balance(inv))} left`}` });
  act({ label: 'Payment', action: full ? 'Paid in full' : 'Partial payment', client: c.name, reason: `${inv.id}: ${formatMoney(p.amountCents)}${p.via === 'stripe' ? ' via Stripe test mode' : ' (simulated)'}${full ? '' : `, ${formatMoney(balance(inv))} left`}`, dec: 'Auto',
    feed: `${c.name} paid ${formatMoney(p.amountCents)} on ${inv.id}. ${full ? 'Paid in full.' : `${formatMoney(balance(inv))} left.`}` });

  const credit = db.credits.find((x) => x.sourceInvoiceId === inv.id && x.status === 'offered');
  if (credit) {
    const r = settleCredit(credit, { amountCents: inv.amountCents, paidTotalCents: inv.paidCents, paidAt });
    if (r.earned) { Object.assign(credit, r.credit); act({ label: 'Payment', action: 'Credit earned', client: c.name, reason: `Paid ${inv.id} in full by the deadline: ${credit.percent}% off their next invoice`, dec: 'Auto', feed: `${c.name} earned ${credit.percent}% off their next invoice.` }); }
  }
  commit();
  return true;
}

// ---------- client simulator ----------
async function simulate(kind: string) {
  const C = (id: string) => db.clients.find((c) => c.id === id)!;
  if (kind === 'never') {
    const c = C('lumen'), inv = invoiceOf('lumen')!;
    say(c.id, { k: 'client', who: c.contactFull, t: 'We never got the invoice.' });
    const text = `Sorry about that, ${c.contactName}! Here is ${inv.id} for ${formatMoney(balance(inv))} again, with the payment link: ${payLink(inv.id)}`;
    const sent = await sendEmail(c.email, `${inv.id} from ${db.owner.business} (resent)`, text);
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
    const c = C('brightside'), inv = invoiceOf('brightside')!;
    if (inv.status !== 'open') throw new Error('Brightside has already paid.');
    if (db.approvals.some((a) => a.clientId === c.id)) throw new Error('Brightside’s request is already waiting in Approvals.');
    const client = { id: c.id, name: c.name, contactName: c.contactName }, history = { clientId: c.id, source: 'mongo' as const, ...c.history };
    const ruleInvoice = { ...inv, amountCents: balance(inv) } as any;
    const askAt = now(), ask = 'Can we get 20% off? Things have been slow this quarter.';
    say(c.id, { k: 'client', who: c.contactFull, t: ask });
    const o = chooseOffer(client, ruleInvoice, history, db.limits);
    let offer: any = { type: 'none', percent: 0, deadline: null, reason: o.reason, payNowCents: null };
    let why = `${c.contactName} asked for 20%, above your limits.`;
    let reply = `Hi ${c.contactName},\n\nThanks for being upfront, and sorry to hear things have been slow. We aren’t able to offer a discount on ${inv.id}, but you can pay whenever you’re ready here: ${payLink(inv.id)}\n\nThanks,\nMaya`;
    if (o.type !== 'none') {
      const p = decide({ kind: o.type, percent: o.percent, requestedPercent: 20 }, { client, invoice: ruleInvoice, history, timeZone: tz }, db.limits);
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
    applyPayment({ sessionId: `sim_${Date.now()}`, invoiceId: inv.id, amountCents: balance(inv), via: 'simulated' });
    return { toast: `Oakline Fitness paid ${formatMoney(inv.amountCents)}.` };
  }
  throw new Error('Unknown simulation.');
}

// ---------- pay page (what the client sees) ----------
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
function payPage(inv: StoredInvoice, msg = '', thanks = false) {
  const c = clientOf(inv), due = balance(inv), o = inv.pendingOffer, live = o && Date.parse(o.deadline) > Date.now();
  const offerHtml = !live ? '' : o!.type === 'next_invoice_credit'
    ? `<div class="offer">Pay the full ${formatMoney(due)} by ${esc(formatDeadline(o!.deadline, tz))} and get <b>${o!.percent}% off your next invoice</b>.</div>`
    : `<div class="offer">Pay <b>${formatMoney(o!.payNowCents - inv.paidCents)}</b> by ${esc(formatDeadline(o!.deadline, tz))} (${o!.percent}% early-payment discount).</div>`;
  const suggested = live && o!.type === 'early_pay_discount' ? o!.payNowCents - inv.paidCents : due;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pay ${inv.id} · ${esc(db.owner.business)}</title>
<style>body{margin:0;background:#F6F8FA;font:16px/1.55 -apple-system,Segoe UI,Arial,sans-serif;color:#1A1A1A;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}.c{background:#fff;border:1px solid #E5E7EB;border-radius:14px;padding:28px;max-width:420px;width:100%;box-shadow:0 8px 24px rgba(16,24,40,.08)}h1{color:#1F3A5F;font-size:20px;margin:0 0 4px}.m{color:#6B7280;font-size:14px}.big{font-size:40px;font-weight:700;color:#1F3A5F;margin:16px 0 4px;letter-spacing:-.02em}.offer{background:#E8F7EF;color:#1E7A4A;border-radius:10px;padding:12px 14px;margin:14px 0;font-size:14.5px}label{display:block;font-weight:600;font-size:14px;margin:16px 0 6px}input{width:100%;box-sizing:border-box;height:48px;border:1px solid #E5E7EB;border-radius:10px;padding:0 14px;font-size:18px}button{width:100%;height:50px;margin-top:14px;border:0;border-radius:10px;background:#2EAD6B;color:#fff;font-weight:600;font-size:16px;cursor:pointer}.err{color:#B42318;font-size:14px}.t{font-size:12.5px;color:#6B7280;margin-top:12px;text-align:center}.paid{color:#1E7A4A;font-weight:700;font-size:18px;margin:0 0 12px}</style></head><body><div class="c">
${thanks ? '<p class="paid">Payment received. Thank you!</p>' : ''}
<h1>${esc(db.owner.business)}</h1><div class="m">${inv.id} · ${esc(c.name)}</div>
${inv.status === 'paid' ? `<p class="paid" style="margin-top:16px">Paid in full. Thank you!</p>` : `<div class="big">${formatMoney(due)}</div><div class="m">Balance due${inv.paidCents ? ` (${formatMoney(inv.paidCents)} already paid)` : ''}</div>${offerHtml}
<form method="post" action="/pay/${inv.id}"><label for="amt">Amount to pay (USD)</label><input id="amt" name="amount" inputmode="decimal" value="${(suggested / 100).toFixed(2)}">
${msg ? `<p class="err">${esc(msg)}</p>` : ''}<button>${stripe ? 'Pay with Stripe' : 'Simulate payment'}</button></form>
<div class="t">${stripe ? 'Stripe test mode: card 4242 4242 4242 4242, any future date, any CVC.' : 'Stripe is not connected yet, so this payment is simulated.'}</div>`}
</div></body></html>`;
}

// ---------- http ----------
const readBody = (req: IncomingMessage) => new Promise<Buffer>((ok, bad) => { const ch: Buffer[] = []; req.on('data', (d) => ch.push(d)); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', bad); });
const readJson = async (req: IncomingMessage) => { try { return JSON.parse((await readBody(req)).toString() || '{}'); } catch { return {}; } };
const send = (res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
const json = (res: ServerResponse, status: number, data: any) => send(res, status, JSON.stringify(data && typeof data.toast === 'string' ? { ...data, toast: tidy(data.toast) } : data && typeof data.error === 'string' ? { ...data, error: tidy(data.error) } : data), 'application/json');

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
      const b = await readJson(req), L = db.limits;
      const num = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
      L.nextInvoiceCredit.enabled = b.creditOn !== false; L.nextInvoiceCredit.maxPercent = num(b.creditMax, 0, 5, L.nextInvoiceCredit.maxPercent); L.nextInvoiceCredit.payWithinHours = num(b.creditHours, 1, 336, L.nextInvoiceCredit.payWithinHours);
      L.earlyPayDiscount.enabled = b.discOn !== false; L.earlyPayDiscount.maxPercent = num(b.discMax, 0, 5, L.earlyPayDiscount.maxPercent); L.earlyPayDiscount.payWithinHours = num(b.discHours, 1, 336, L.earlyPayDiscount.payWithinHours);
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
    if (req.method === 'POST' && path === '/api/reset') { db = seed(env.demoEmail, env.publicUrl); commit(); return json(res, 200, { toast: 'Demo reset.' }); }

    m = path.match(/^\/pay\/([\w-]+)$/);
    if (m) {
      const inv = db.invoices.find((i) => i.id === m![1]);
      if (!inv) return send(res, 404, 'Invoice not found');
      if (req.method === 'GET') return send(res, 200, payPage(inv));
      const form = new URLSearchParams((await readBody(req)).toString());
      const cents = Math.round(Number(String(form.get('amount') ?? '').replace(/[$,\s]/g, '')) * 100);
      if (!Number.isFinite(cents) || cents < 50) return send(res, 400, payPage(inv, 'Enter an amount of at least $0.50.'));
      if (cents > balance(inv)) return send(res, 400, payPage(inv, `That’s more than the ${formatMoney(balance(inv))} balance.`));
      if (!stripe) { applyPayment({ sessionId: `sim_${Date.now()}`, invoiceId: inv.id, amountCents: cents, via: 'simulated' }); res.writeHead(303, { location: `/paid?inv=${inv.id}` }); return res.end(); }
      const c = clientOf(inv);
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: cents, product_data: { name: `${inv.id} · ${db.owner.business}`, description: `Payment from ${c.name}` } } }],
        metadata: { invoiceId: inv.id },
        payment_intent_data: { metadata: { invoiceId: inv.id } },
        success_url: `${env.publicUrl}/paid?inv=${inv.id}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.publicUrl}/pay/${inv.id}`,
      });
      res.writeHead(303, { location: session.url! }); return res.end();
    }
    if (req.method === 'GET' && path === '/paid') {
      const sid = url.searchParams.get('session_id');
      if (stripe && sid) { // confirm with Stripe directly in case the webhook isn't forwarding
        const s = await stripe.checkout.sessions.retrieve(sid);
        if (s.payment_status === 'paid' && s.metadata?.invoiceId) applyPayment({ sessionId: s.id, invoiceId: s.metadata.invoiceId, amountCents: s.amount_total ?? 0, via: 'stripe' });
      }
      const inv = db.invoices.find((i) => i.id === url.searchParams.get('inv'));
      return send(res, 200, inv ? payPage(inv, '', true) : 'Thank you!');
    }
    if (req.method === 'POST' && path === '/webhooks/stripe') {
      if (!stripe || !env.stripeWebhookSecret) return send(res, 400, 'Webhook not configured');
      const raw = await readBody(req);
      let event;
      try { event = stripe.webhooks.constructEvent(raw, String(req.headers['stripe-signature'] ?? ''), env.stripeWebhookSecret); }
      catch { return send(res, 400, 'Bad signature'); }
      if (event.type === 'checkout.session.completed') {
        const s = event.data.object as any;
        if (s.payment_status === 'paid' && s.metadata?.invoiceId) applyPayment({ sessionId: s.id, invoiceId: s.metadata.invoiceId, amountCents: s.amount_total ?? 0, via: 'stripe' });
      }
      return json(res, 200, { received: true });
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
  console.log(`  Modes:           ${JSON.stringify(modes())}\n`);
});
