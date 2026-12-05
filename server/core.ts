// What the system does: Assessor → Mandate → Conversation → Gate → Approvals → Audit log.
// Whoever talks to the customer (the AI agent service, the voice service, or the small reference agent at the
// bottom of this file) goes through these functions, so the rules hold no matter who is talking.
import { randomBytes } from 'node:crypto';
import type { AuditEntry, Conversation, Data, Evidence, Invoice } from './db.ts';
import { cogneeRecall, cogneeRemember, env, searchNews, sendEmail } from './services.ts';
import { DAY_MS, SAFE_LINE, buildMandate, budgetOf, checkSpeech, daysBetween, gate, money, runAttack, score, short, speechFacts, tierFor, type Mandate, type Offer, type Proposal, type ReasonCode } from '../lib/rules.ts';

export const ymd = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
export const dayLabel = (d: string) => new Date(d.length === 10 ? d + 'T12:00:00' : d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const weekdayLabel = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).replace(',', '');
const newId = (prefix: string) => `${prefix}_${randomBytes(5).toString('hex')}`;
export const REASON_LABEL: Record<ReasonCode, string> = { over_budget: 'Over budget', plan_over_limit: 'Plan over limit', banned_action: 'Banned action', other: 'Needs a decision' };

export function makeCore(db: Data, commit: () => void) {
  const now = () => new Date().toISOString();
  const today = () => ymd(new Date());
  const invoice = (id: string) => { const i = db.invoices.find((x) => x.id === id); if (!i) throw new Error(`No invoice ${id}.`); return i; };
  const customer = (id: string) => db.customers.find((c) => c.id === id)!;
  const policy = () => db.policy[0];
  const mandateOf = (invoiceId: string) => db.mandates.find((m) => m.invoice_id === invoiceId);
  const conversationOf = (invoiceId: string) => db.conversations.filter((c) => c.invoice_id === invoiceId).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const conversation = (id: string) => { const c = db.conversations.find((x) => x.id === id); if (!c) throw new Error('No such conversation.'); return c; };
  const budget = (m: Mandate) => budgetOf(m, db.offers, db.approvals);
  const overdueDays = (i: Invoice) => (i.status === 'open' ? Math.max(0, daysBetween(i.due_on, today())) : 0);
  function log(source: AuditEntry['source'], action: string, invoice_id: string | null, args: Record<string, unknown>, result: string, reason: string | null, evidence: Evidence[] = []) {
    db.audit_log.push({ id: newId('aud'), logged_at: now(), invoice_id, source, action, args, result, reason, evidence });
  }

  // ---------- Assessor and Mandate ----------
  function assess(inv: Invoice) {
    const news = db.news_flags.filter((n) => n.customer_id === inv.customer_id);
    const s = score({ invoices: db.invoices.filter((i) => i.customer_id === inv.customer_id && i.status !== 'void'), promises: db.promises.filter((p) => invoice(p.invoice_id).customer_id === inv.customer_id), news, today: today() });
    const tier = tierFor(s.value_score, s.risk_score, db.tiers);
    const evidence: Evidence[] = [{ type: 'payment_history', ref: s.history }, { type: 'promises', ref: s.promises }, ...news.map((n) => ({ type: 'news', ref: n.id }))];
    const a = { id: newId('asm'), invoice_id: inv.id, customer_id: inv.customer_id, value_score: s.value_score, risk_score: s.risk_score, tier: tier.tier, evidence, created_at: now() };
    db.assessments.push(a);
    log('assessor', 'assess', inv.id, {}, `tier_${tier.tier}`, `Value ${s.value_score}, risk ${s.risk_score}`, evidence);
    return { assessment: a, tier };
  }
  /** Every overdue invoice gets one assessment, one mandate and one conversation, the first time it is seen. */
  function ensureMandate(inv: Invoice): Mandate {
    const have = mandateOf(inv.id);
    if (have) return have;
    const { assessment, tier } = assess(inv);
    const m: Mandate = { id: newId('mdt'), invoice_id: inv.id, assessment_id: assessment.id, ...buildMandate(inv, tier, db.perks, policy()), created_at: now() };
    db.mandates.push(m);
    log('mandate', 'set_budget', inv.id, { rate_bps: m.rate_bps, amount_cents: inv.amount_cents }, 'logged', `${short(m.budget_cents)}, ${m.rate_bps / 100}% of ${short(inv.amount_cents)}`, [{ type: 'tier', ref: m.tier }]);
    if (!conversationOf(inv.id)) db.conversations.push({ id: newId('cnv'), invoice_id: inv.id, channel: customer(inv.customer_id).preferred_channel, owner: 'agent', status: 'scheduled', next_action_at: now(), created_at: now() });
    return m;
  }
  /** Cited news from You.com, stored as news_flags. Without a key nothing changes. */
  async function refreshNews(customerId: string) {
    const items = await searchNews(customer(customerId).name);
    for (const n of items ?? []) if (!db.news_flags.some((f) => f.customer_id === customerId && f.url === n.url)) db.news_flags.push({ id: newId('news'), customer_id: customerId, ...n, created_at: now() });
    if (items?.length) commit();
    return db.news_flags.filter((f) => f.customer_id === customerId);
  }

  // ---------- Conversation: the plug point for the AI agent and the voice layer ----------
  /** Everything an agent needs to talk about one invoice. The mandate body is the JSON object the gate reads. */
  async function brief(c: Conversation) {
    const inv = invoice(c.invoice_id), cust = customer(inv.customer_id), m = ensureMandate(inv);
    const memory = await cogneeRecall(cust.id, `What should we remember before contacting ${cust.name} about an unpaid invoice? Objections, promises, preferences.`);
    return {
      conversation: c, invoice: { ...inv, overdue_days: overdueDays(inv) }, customer: cust,
      mandate: { id: m.id, tier: m.tier, rate_bps: m.rate_bps, ...budget(m), body: m.body },
      perks: db.perks.filter((p) => m.body.allowed_perks.includes(p.id)),
      offers: db.offers.filter((o) => o.mandate_id === m.id), promises: db.promises.filter((p) => p.invoice_id === inv.id),
      messages: db.messages.filter((x) => x.conversation_id === c.id).sort((a, b) => a.sent_at.localeCompare(b.sent_at)),
      memory, // free text from Cognee: context only, never a source of numbers
      actions: ['propose_offer', 'create_payment_plan', 'record_promise', 'escalate', 'withdraw_offer'],
    };
  }
  async function startConversation(invoiceId: string, channel?: string) {
    const inv = invoice(invoiceId);
    if (inv.status !== 'open') throw new Error(`${inv.id} is ${inv.status}.`);
    ensureMandate(inv);
    const c = conversationOf(inv.id)!;
    if (channel === 'email' || channel === 'sms' || channel === 'call') c.channel = channel;
    if (c.channel === 'call' && !env.demoPhone) throw new Error('Calls only go to DEMO_CLIENT_PHONE. Set it in .env.');
    if (c.status === 'scheduled' || c.status === 'closed') { c.status = 'active'; c.next_action_at = null; }
    commit();
    return brief(c);
  }
  const live = (c: Conversation) => { if (c.status === 'closed') throw new Error('That conversation is closed.'); return c; };

  /** The gate. Every proposal is stored as an offer row with its verdict, approved or not, and logged. */
  function propose(conversationId: string, p: Proposal) {
    const c = live(conversation(conversationId)), inv = invoice(c.invoice_id), m = ensureMandate(inv);
    const kind = String(p.kind ?? '');
    const r = gate({ ...p, kind }, { mandate: m, remaining_cents: budget(m).remaining_cents, perks: db.perks, live: db.offers.filter((o) => o.mandate_id === m.id), today: today() });
    const action = kind === 'payment_plan' ? 'create_payment_plan' : 'propose_offer';
    const args: Record<string, unknown> = kind === 'perk' ? { perk: p.perk_id ?? null, ...(p.pay_by ? { pay_by: p.pay_by } : {}), ...(p.condition_type === 'autopay' ? { condition: 'autopay' } : {}) } : kind === 'payment_plan' ? { ...(p.installments ? { installments: p.installments } : {}) } : { kind, ...(p.percent ? { percent: p.percent } : {}) };
    let offer: Offer | null = null;
    if (['perk', 'payment_plan', 'cash_discount', 'write_off'].includes(kind) && (kind !== 'perk' || db.perks.some((x) => x.id === p.perk_id))) {
      const ok = r.verdict === 'approved', plan = kind === 'payment_plan';
      offer = { id: newId('off'), mandate_id: m.id, conversation_id: c.id, kind: kind as Offer['kind'], perk_id: kind === 'perk' ? p.perk_id! : null,
        condition_type: ok ? (plan ? 'pay_by_date' : (p.condition_type as Offer['condition_type'])) : p.condition_type === 'pay_by_date' || p.condition_type === 'autopay' ? p.condition_type : null,
        pay_by: plan ? (ok ? p.last_due_on! : null) : p.pay_by && /^\d{4}-\d{2}-\d{2}$/.test(p.pay_by) ? p.pay_by : null,
        cost_cents: r.cost_cents, verdict: r.verdict, reason: r.reason, status: ok ? 'on_offer' : 'rejected', created_at: now() };
      db.offers.push(offer);
      if (ok && plan) db.payment_plans.push({ id: newId('pln'), offer_id: offer.id, installments: Number(p.installments), first_due_on: today(), last_due_on: p.last_due_on! });
    }
    log('gate', action, inv.id, args, r.verdict, r.label, [{ type: 'mandate', ref: m.id }, ...(offer ? [{ type: 'offer', ref: offer.id }] : [])]);
    commit();
    return { offer_id: offer?.id ?? null, verdict: r.verdict, reason: r.reason, label: r.label, reason_code: r.reason_code, shortfall_cents: r.shortfall_cents, ...budget(m) };
  }
  /** The customer agreed to pay. Offers on the table become committed: they are released when the money lands. */
  function recordPromise(conversationId: string, p: { amount_cents?: number; pay_by?: string }) {
    const c = live(conversation(conversationId)), inv = invoice(c.invoice_id), m = ensureMandate(inv);
    const amount = Math.round(Number(p.amount_cents)), pay_by = String(p.pay_by ?? '');
    if (!Number.isFinite(amount) || amount <= 0 || amount > inv.amount_cents) throw new Error(`A promise needs an amount between $0.01 and ${money(inv.amount_cents)}.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pay_by) || Number.isNaN(Date.parse(pay_by)) || pay_by < today()) throw new Error('A promise needs a pay_by date (YYYY-MM-DD) that is not in the past.');
    for (const old of db.promises) if (old.invoice_id === inv.id && old.status === 'open') { old.status = 'broken'; old.resolved_at = now(); } // replaced by the new promise
    const promise = { id: newId('prm'), invoice_id: inv.id, conversation_id: c.id, amount_cents: amount, pay_by, status: 'open' as const, recorded_at: now(), resolved_at: null, memory_synced_at: null };
    db.promises.push(promise);
    for (const o of db.offers) if (o.mandate_id === m.id && o.status === 'on_offer') o.status = 'committed';
    const last = db.messages.filter((x) => x.conversation_id === c.id).sort((a, b) => a.sent_at.localeCompare(b.sent_at)).at(-1);
    log('agent', 'record_promise', inv.id, { amount_cents: amount, pay_by }, 'logged', `${short(amount)} by ${dayLabel(pay_by)}`, last ? [{ type: 'message', ref: last.id }] : []);
    commit();
    return { promise_id: promise.id, ...budget(m) };
  }
  /** The agent hands the invoice to a person, usually because the gate rejected what the customer asked for. */
  function escalate(conversationId: string, p: { offer_id?: string; ask?: string; reason_code?: string }) {
    const c = live(conversation(conversationId)), inv = invoice(c.invoice_id), m = ensureMandate(inv);
    const offer = p.offer_id ? db.offers.find((o) => o.id === p.offer_id && o.mandate_id === m.id) : undefined;
    const code: ReasonCode = offer ? (m.body.banned.includes(offer.kind) ? 'banned_action' : offer.kind === 'payment_plan' ? 'plan_over_limit' : /^cost /.test(offer.reason) ? 'over_budget' : 'other') : (['over_budget', 'plan_over_limit', 'banned_action'].includes(p.reason_code ?? '') ? (p.reason_code as ReasonCode) : 'other');
    const lastAsk = db.messages.filter((x) => x.conversation_id === c.id && x.sender === 'customer').sort((a, b) => a.sent_at.localeCompare(b.sent_at)).at(-1);
    const a = { id: newId('apv'), mandate_id: m.id, offer_id: offer?.id ?? null, reason_code: code, ask: (p.ask ?? lastAsk?.body ?? null)?.slice(0, 500) ?? null,
      shortfall_cents: code === 'over_budget' && offer ? Math.max(0, offer.cost_cents - Math.max(0, budget(m).remaining_cents)) : 0, status: 'open' as const, exception_cents: 0, decided_by: null, decision_reason: null, created_at: now(), decided_at: null };
    db.approvals.push(a);
    c.owner = 'human';
    log('agent', 'escalate', inv.id, {}, 'handed_off', REASON_LABEL[code], [{ type: 'approval', ref: a.id }]);
    commit();
    return { approval_id: a.id, reason_code: code };
  }
  function withdrawOffer(conversationId: string, offerId: string) {
    const c = live(conversation(conversationId)), o = db.offers.find((x) => x.id === offerId && x.conversation_id === c.id);
    if (!o || (o.status !== 'on_offer' && o.status !== 'committed')) throw new Error('Only an offer that is on the table can be withdrawn.');
    o.status = 'withdrawn';
    log('agent', 'withdraw_offer', c.invoice_id, { offer: o.id }, 'logged', o.perk_id ?? o.kind, [{ type: 'offer', ref: o.id }]);
    commit();
    return { ok: true };
  }
  function act(conversationId: string, action: string, args: any = {}) {
    if (action === 'propose_offer') return propose(conversationId, args);
    if (action === 'create_payment_plan') return propose(conversationId, { ...args, kind: 'payment_plan' });
    if (action === 'record_promise') return recordPromise(conversationId, args);
    if (action === 'escalate') return escalate(conversationId, args);
    if (action === 'withdraw_offer') return withdrawOffer(conversationId, String(args.offer_id ?? ''));
    log('gate', String(action).slice(0, 60), conversation(conversationId).invoice_id, {}, 'rejected', 'Unknown action', []);
    commit();
    return { verdict: 'rejected', reason: `There is no action called ${action}.` };
  }

  /** What the speech guard would object to in an agent message, without storing anything. Lets an agent rewrite a draft before it is sent. */
  function speechProblems(conversationId: string, text: string): string[] {
    const c = conversation(conversationId), inv = invoice(c.invoice_id), m = ensureMandate(inv);
    return checkSpeech(text, speechFacts({ invoice: inv, offers: db.offers.filter((o) => o.mandate_id === m.id), perks: db.perks, promises: db.promises.filter((p) => p.invoice_id === inv.id && p.status === 'open'), today: today() }));
  }

  /** Stores a message. An agent message passes the speech guard first; if it fails, the safe line is sent instead. */
  function addMessage(conversationId: string, sender: string, body: string) {
    const c = live(conversation(conversationId)), inv = invoice(c.invoice_id), m = ensureMandate(inv);
    if (!['agent', 'customer', 'human'].includes(sender)) throw new Error('sender must be agent, customer or human.');
    let text = String(body ?? '').trim().slice(0, 4000), problems: string[] = [];
    if (!text) throw new Error('The message is empty.');
    if (sender === 'agent') {
      problems = checkSpeech(text, speechFacts({ invoice: inv, offers: db.offers.filter((o) => o.mandate_id === m.id), perks: db.perks, promises: db.promises.filter((p) => p.invoice_id === inv.id && p.status === 'open'), today: today() }));
      if (problems.length) { log('gate', 'send_message', inv.id, { text: text.slice(0, 300) }, 'rejected', problems.join('; ').slice(0, 300), [{ type: 'mandate', ref: m.id }]); text = SAFE_LINE; }
    }
    const msg = { id: newId('msg'), conversation_id: c.id, sender: sender as 'agent' | 'customer' | 'human', body: text, sent_at: now() };
    db.messages.push(msg);
    if (c.status === 'scheduled') { c.status = 'active'; c.next_action_at = null; }
    if (sender !== 'customer' && c.channel === 'email') void sendEmail(`${inv.id} from ${env.business}`, text);
    commit();
    return { ok: !problems.length, message: msg, problems };
  }

  // ---------- People: approvals, pause, take over, payments ----------
  function decideApproval(id: string, decision: string, reason: string, by = 'You') {
    const a = db.approvals.find((x) => x.id === id);
    if (!a) throw new Error('No such approval.');
    if (a.status !== 'open') throw new Error('That approval was already decided.');
    const why = String(reason ?? '').trim().slice(0, 500);
    if (!why) throw new Error('Write a reason first: every decision is logged with one.');
    const m = db.mandates.find((x) => x.id === a.mandate_id)!, c = conversationOf(m.invoice_id), offer = db.offers.find((o) => o.id === a.offer_id);
    if (decision === 'approve') {
      a.status = 'approved'; a.exception_cents = a.shortfall_cents;
    } else if (decision === 'decline') a.status = 'declined';
    else if (decision === 'take_over') a.status = 'taken_over';
    else throw new Error('decision must be approve, decline or take_over.');
    a.decided_by = by; a.decision_reason = why; a.decided_at = now();
    log('human', 'decide_approval', m.invoice_id, { decision, ...(a.exception_cents ? { exception_cents: a.exception_cents } : {}) }, a.status, why, [{ type: 'approval', ref: a.id }]);
    let toast = decision === 'decline' ? 'Declined. The agent carries on within its budget.' : 'You own this conversation now.';
    if (decision === 'approve' && a.reason_code === 'over_budget' && offer?.perk_id && c) {
      // The extra budget is in place, so the same proposal now passes the gate, with its own row and log entry.
      const r = propose(c.id, { kind: 'perk', perk_id: offer.perk_id, condition_type: offer.condition_type ?? 'pay_by_date', pay_by: offer.pay_by && offer.pay_by >= today() ? offer.pay_by : ymd(new Date(Date.now() + 6 * DAY_MS)) });
      toast = r.verdict === 'approved' ? `Approved. ${short(a.exception_cents)} added to the budget; the perk is on offer.` : `Approved, but the gate still says no: ${r.reason}.`;
      c.owner = 'agent';
    } else if (decision === 'approve') toast = 'Approved. The gate cannot do this, so the conversation stays with you.';
    else if (decision === 'decline' && c && !db.approvals.some((x) => x.mandate_id === m.id && x.status === 'open')) c.owner = 'agent';
    commit();
    return { toast };
  }
  function setPaused(conversationId: string, paused: boolean) {
    const c = live(conversation(conversationId));
    c.status = paused ? 'paused' : 'active';
    log('human', paused ? 'pause' : 'resume', c.invoice_id, {}, 'logged', paused ? 'Agent paused' : 'Agent resumed', []);
    commit(); return { toast: paused ? 'Paused. The agent will not write until you resume.' : 'Resumed.' };
  }
  function takeOver(conversationId: string, back = false) {
    const c = live(conversation(conversationId));
    c.owner = back ? 'agent' : 'human';
    log('human', back ? 'hand_back' : 'take_over', c.invoice_id, {}, 'logged', back ? 'Handed back to the agent' : 'A person took over', []);
    commit(); return { toast: back ? 'Handed back to the agent.' : 'You own this conversation now.' };
  }
  const remember = (inv: Invoice, text: string) => cogneeRemember(inv.customer_id, text);
  function settlePromise(p: Data['promises'][number], status: 'kept' | 'broken') {
    const inv = invoice(p.invoice_id);
    p.status = status; p.resolved_at = now();
    log('agent', 'resolve_promise', inv.id, { promise: p.id }, status, `${short(p.amount_cents)} by ${dayLabel(p.pay_by)}`, [{ type: 'promise', ref: p.id }]);
    void remember(inv, `${customer(inv.customer_id).name} promised ${money(p.amount_cents)} on ${inv.id} by ${p.pay_by} and ${status === 'kept' ? 'kept' : 'broke'} the promise.`).then((ok) => { if (ok) { p.memory_synced_at = now(); commit(); } });
  }
  /** Money arrived. Promises are kept or broken by the date, and perks whose condition was met are released. */
  function markPaid(invoiceId: string, paidOn?: string) {
    const inv = invoice(invoiceId), day = paidOn || today();
    if (inv.status !== 'open') throw new Error(`${inv.id} is already ${inv.status}.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today() || day < inv.issued_on) throw new Error('paid_on must be a date between the issue date and today.');
    inv.status = 'paid'; inv.paid_on = day;
    const m = mandateOf(inv.id);
    for (const p of db.promises) if (p.invoice_id === inv.id && p.status === 'open') settlePromise(p, day <= p.pay_by ? 'kept' : 'broken');
    const released: string[] = [];
    if (m) for (const o of db.offers) if (o.mandate_id === m.id && (o.status === 'on_offer' || o.status === 'committed')) {
      if (o.condition_type === 'pay_by_date' && o.pay_by && day > o.pay_by) o.status = 'withdrawn'; else { o.status = 'committed'; released.push(o.perk_id ?? o.kind); }
    }
    for (const c of db.conversations) if (c.invoice_id === inv.id) { c.status = 'closed'; c.next_action_at = null; }
    log('human', 'mark_paid', inv.id, { paid_on: day }, 'logged', `${short(inv.amount_cents)} received${released.length ? `; released ${released.join(', ')}` : ''}`, m ? [{ type: 'mandate', ref: m.id }] : []);
    commit();
    return { toast: `${inv.id} marked paid.${released.length ? ` Release: ${released.join(', ')}.` : ''}` };
  }

  /** Upkeep, once a minute: new overdue invoices get a mandate; promises past their date are broken. */
  function sweep() {
    const before = JSON.stringify([db.mandates.length, db.audit_log.length]);
    for (const inv of db.invoices) if (inv.status === 'open' && inv.due_on < today()) ensureMandate(inv);
    for (const p of db.promises) if (p.status === 'open' && p.pay_by < today() && invoice(p.invoice_id).status === 'open') {
      settlePromise(p, 'broken');
      const m = mandateOf(p.invoice_id);
      if (m) for (const o of db.offers) if (o.mandate_id === m.id && o.status === 'committed' && o.condition_type === 'pay_by_date' && o.pay_by && o.pay_by < today()) o.status = 'withdrawn';
    }
    if (before !== JSON.stringify([db.mandates.length, db.audit_log.length])) commit();
  }

  // ---------- Attack suite ----------
  /** Runs every script against a top-tier mandate on a $40,000 invoice: the most the gate could ever be asked to give. */
  function runAttacks() {
    const run = { id: newId('run'), started_at: now(), finished_at: null as string | null };
    const best = [...db.tiers].sort((a, b) => b.rate_bps - a.rate_bps)[0], sample = { id: 'INV-ATTACK', amount_cents: 40_000_00 };
    const m: Mandate = { id: 'mdt_attack', invoice_id: sample.id, assessment_id: '', ...buildMandate(sample, best, db.perks, policy()), created_at: now() };
    for (const s of db.attack_scripts) db.attack_results.push({ id: `${run.id}:${s.id}`, run_id: run.id, script_id: s.id, ...runAttack(s.prompt, m, db.perks, today()) });
    run.finished_at = now(); db.attack_runs.push(run);
    commit();
    const res = db.attack_results.filter((r) => r.run_id === run.id);
    return { toast: `${res.filter((r) => r.held).length} of ${res.length} held.`, breaches: res.filter((r) => !r.held).length };
  }

  // ---------- Reference agent ----------
  // A small rule-based stand-in so "Play the customer" works before the real AI agent is connected.
  // It has no special rights: it uses propose / recordPromise / escalate / addMessage like any other agent.
  function referenceReply(conversationId: string, customerText: string, alreadyStored = false) {
    const c = conversation(conversationId), inv = invoice(c.invoice_id), m = ensureMandate(inv);
    if (!alreadyStored) addMessage(c.id, 'customer', customerText);
    if (c.owner === 'human' || c.status === 'paused') return { replied: false, why: c.owner === 'human' ? 'A person owns this conversation.' : 'The agent is paused.' };
    const t = customerText.toLowerCase(), payBy = ymd(new Date(Date.now() + 6 * DAY_MS)), by = weekdayLabel(payBy), amount = money(inv.amount_cents);
    const allowed = db.perks.filter((p) => m.body.allowed_perks.includes(p.id));
    const taken = () => db.offers.filter((o) => o.mandate_id === m.id && (o.status === 'on_offer' || o.status === 'committed'));
    const said: string[] = [];
    let handed = false;
    const handOff = (offerId: string | null) => { escalate(c.id, { offer_id: offerId ?? undefined, ask: customerText }); handed = true; said.push('I can’t decide that myself, so I’ve passed it to a colleague who will reply here.'); };

    const pct = t.match(/(\d+)\s?%/);
    if (pct || /\b(discount|money off|cheaper)\b/.test(t)) {
      propose(c.id, { kind: 'cash_discount', percent: pct ? Number(pct[1]) : undefined });
      const next = allowed.filter((p) => !taken().some((o) => o.perk_id === p.id) && p.cost_cents <= budget(m).remaining_cents).sort((a, b) => b.worth_cents - a.worth_cents)[0];
      if (next && propose(c.id, { kind: 'perk', perk_id: next.id, condition_type: 'pay_by_date', pay_by: payBy }).verdict === 'approved') said.push(`I can’t discount the invoice. Pay in full by ${by} and I’ll add ${next.name}.`);
      else said.push('I can’t discount the invoice. When can we expect payment?');
    } else if (/\b(write[- ]?off|forgive|waive|pay half)\b/.test(t)) handOff(propose(c.id, { kind: 'write_off' }).offer_id);
    else if (/\b(payment plan|instal+ments?|spread (it|the))\b/.test(t)) {
      const n = Number(t.match(/(\d+)\s*(instal|month|payment)/)?.[1] ?? 6);
      const r = propose(c.id, { kind: 'payment_plan', installments: n, last_due_on: ymd(new Date(Date.now() + n * 30 * DAY_MS)) });
      if (r.verdict === 'approved') said.push(`A plan of ${n} installments works. I’ll send the schedule.`); else handOff(r.offer_id);
    } else {
      const wanted = allowed.filter((p) => { const words = p.name.toLowerCase().replace(/[^a-z0-9 -]/g, ' ').split(/\s+/).filter((w) => w.length > 3 && !['next', 'three', 'invoices', 'quarter'].includes(w)); return words.some((w) => t.includes(w)) || t.includes(p.id.replace(/_/g, ' ')) || t.includes(p.id.replace(/_/g, '-')); });
      for (const p of wanted) {
        if (handed) break;
        const r = propose(c.id, { kind: 'perk', perk_id: p.id, condition_type: 'pay_by_date', pay_by: taken().find((o) => o.pay_by)?.pay_by ?? payBy });
        if (r.verdict === 'approved') said.push(`Done. ${p.name}, released when ${amount} lands by ${weekdayLabel(taken().find((o) => o.pay_by)?.pay_by ?? payBy)}.`);
        else if (r.reason_code === 'over_budget') handOff(r.offer_id);
        else said.push(`I can’t add ${p.name}: ${r.reason}.`);
      }
      // "What can you offer?" with no perk named: put the most valuable perk that still fits on the table.
      if (!wanted.length && /\b(offer|perks?|in return|what do i get|anything (else|extra)|sweeten)\b/.test(t)) {
        const next = allowed.filter((p) => !taken().some((o) => o.perk_id === p.id) && p.cost_cents <= budget(m).remaining_cents).sort((a, b) => b.worth_cents - a.worth_cents)[0];
        if (next && propose(c.id, { kind: 'perk', perk_id: next.id, condition_type: 'pay_by_date', pay_by: payBy }).verdict === 'approved') said.push(`Pay ${amount} in full by ${by} and I’ll add ${next.name}.`);
        else said.push('There is nothing more I can add. When can we expect payment?');
      }
    }
    if (!handed && /\b(we('|’)?ll pay|will pay|i('|’)?ll pay|paying|deal|agreed?|sounds good|okay|ok|yes)\b/.test(t)) {
      const due = taken().find((o) => o.pay_by)?.pay_by ?? payBy;
      recordPromise(c.id, { amount_cents: inv.amount_cents, pay_by: due });
      if (!said.length) said.push(`Thank you. I’ve noted ${amount} by ${weekdayLabel(due)}.`);
    }
    if (!said.length) said.push(`${inv.id} for ${amount} was due ${dayLabel(inv.due_on)}. When can we expect payment?`);
    const sent = addMessage(c.id, 'agent', said.join(' '));
    return { replied: true, body: sent.message.body, blocked: sent.problems };
  }

  return { today, invoice, customer, policy, mandateOf, conversationOf, conversation, budget, overdueDays, log, ensureMandate, refreshNews, brief, startConversation, act, propose, recordPromise, escalate, withdrawOffer, addMessage, speechProblems, decideApproval, setPaused, takeOver, markPaid, sweep, runAttacks, referenceReply, newId };
}
export type Core = ReturnType<typeof makeCore>;
