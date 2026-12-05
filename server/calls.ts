// Placing a phone call, now or at a scheduled time. The order is always:
//   1. Assess     the customer is scored again from what is known now (code: core.reassess)
//   2. Plan       the Negotiator picks the perk to take into the call, and the gate rules on it
//   3. Brief      core.callBrief() lists only what the gate approved (lib/callbrief.ts)
//   4. Call       voice-service dials DEMO_CLIENT_PHONE and runs the conversation alone
//   5. Record     core.recordCall() stores the transcript, checks what was said, records the promise or hands off
// Steps 1 to 3 need no phone, so `dry_run` returns the brief without dialling.
import type { Data } from './db.ts';
import type { Core } from './core.ts';
import { agentTools, claude, type Model } from './negotiator.ts';
import { followCall, placeCall, voiceConnected } from './voice.ts';
import { DAY_MS } from '../lib/rules.ts';

const PLAN_SYSTEM = `You are preparing a collections phone call for a business. A voice agent will make the call on its own from a short brief, and it cannot ask for anything during the call. Your job now is to decide what, if anything, it may offer.

Read the brief: the invoice, the customer's account (how they have paid before, their promises, their scores, any news), the mandate's remaining budget, and the perks available.

Decide which single perk gives this customer the best reason to commit to a payment date, and put it to the gate with propose_offer (kind "perk", a perk_id from the brief, condition_type "pay_by_date" with a pay_by date about a week from today, or "autopay"). The gate's verdict is final. If it rejects, read the reason and try a perk that fits, at most twice more. A perk is worth more to the customer than it costs the business, so prefer the one worth most to them that the budget allows. A reliable customer who slipped once deserves the better perk; a customer with broken promises or a high risk score may not need one before the call. You do not have to offer anything.

Finish with one or two plain sentences saying what you chose and why. That note goes in the audit log.`;

/**
 * Before the call: score the customer again, then choose the perk through the gate. A perk already approved and
 * on the table is kept as it is. With no Claude credentials the choice is a rule: the perk worth most to the
 * customer that still fits the budget, conditional on payment within a week.
 */
export async function planCall(core: Core, db: Data, conversationId: string, model: Model | null = claude()) {
  const c = core.conversation(conversationId), inv = core.invoice(c.invoice_id), m = core.ensureMandate(inv);
  const assessment = core.reassess(inv.id);
  const onTable = () => db.offers.filter((o) => o.mandate_id === m.id && o.kind === 'perk' && o.verdict === 'approved' && (o.status === 'on_offer' || o.status === 'committed'));
  let by = 'kept', note = '';
  if (onTable().length) note = `Kept what is already on the table: ${onTable().map((o) => o.perk_id).join(', ')}.`;
  else if (core.budget(m).remaining_cents <= 0 || !m.body.allowed_perks.length) { by = 'rule'; note = 'No perk: this mandate has no budget.'; }
  else {
    // A week from today, moved to Monday when that lands on a weekend: a pay-by date should be a banking day.
    const week = new Date(Date.now() + 7 * DAY_MS), payBy = new Date(week.getTime() + (week.getDay() === 6 ? 2 : week.getDay() === 0 ? 1 : 0) * DAY_MS).toLocaleDateString('en-CA');
    if (model) {
      try {
        const b = await core.brief(c);
        const text = await model({ system: PLAN_SYSTEM, tools: agentTools(core, c.id).filter((t) => t.name === 'propose_offer'),
          brief: 'Brief for this call:\n' + JSON.stringify({ today: core.today(), suggested_pay_by: payBy, customer: { name: b.customer.name, contact: b.customer.contact_name }, invoice: b.invoice, mandate: { tier: b.mandate.tier, remaining_cents: b.mandate.remaining_cents, required_condition: b.mandate.body.offer_condition }, perks: b.perks.map((p) => ({ perk_id: p.id, name: p.name, worth_to_customer_cents: p.worth_cents })), account: b.account, memory: b.memory }, null, 1),
          messages: [{ role: 'user', content: 'Decide what the voice agent may offer on this call.' }] });
        by = 'Claude'; note = (text ?? '').slice(0, 400);
      } catch (e) { console.warn('[calls] planning with Claude failed, using the rule:', (e as Error).message); }
    }
    if (by !== 'Claude') {
      by = 'rule';
      const fits = db.perks.filter((p) => p.active && m.body.allowed_perks.includes(p.id) && p.cost_cents <= core.budget(m).remaining_cents).sort((x, y) => y.worth_cents - x.worth_cents)[0];
      if (!fits) note = 'No perk fits what is left of the budget.';
      else { const r = core.propose(c.id, { kind: 'perk', perk_id: fits.id, condition_type: m.body.offer_condition.includes('pay_by_date') ? 'pay_by_date' : 'autopay', pay_by: payBy }); note = r.verdict === 'approved' ? `Chose ${fits.name}: worth most to the customer within the budget.` : `The gate rejected ${fits.name}: ${r.reason}.`; }
    }
  }
  const offers = onTable();
  core.log('agent', 'plan_call', inv.id, { by, perks: offers.map((o) => o.perk_id) }, 'logged', note || (offers.length ? `Taking ${offers.length} perk${offers.length === 1 ? '' : 's'} into the call` : 'No perk for this call'), [{ type: 'mandate', ref: m.id }]);
  return { assessment: { value_score: assessment.value_score, risk_score: assessment.risk_score, tier: assessment.tier }, planned_by: by, note, perks: offers.map((o) => ({ perk_id: o.perk_id, pay_by: o.pay_by, condition_type: o.condition_type })) };
}

const inFlight = new Set<string>();
export const callsInFlight = () => inFlight.size;

/** Places the call for an invoice now (or, with dry_run, stops after the brief). */
export async function callNow(core: Core, db: Data, invoiceId: string, opts: { dry_run?: boolean; max_minutes?: number; model?: Model | null } = {}) {
  const dry = opts.dry_run === true;
  if (!dry && !voiceConnected()) throw new Error('The voice service is not connected. Set VOICE_SERVICE_URL and VOICE_SERVICE_TOKEN in .env (see README, Calls).');
  const started = await core.startConversation(invoiceId, dry ? undefined : 'call'), c = started.conversation;
  if (c.owner === 'human') throw new Error('A person owns this conversation, so the agent cannot call.');
  if (c.status === 'paused') throw new Error('The agent is paused for this conversation.');
  if (!dry && inFlight.has(c.id)) throw new Error('A call for this invoice is already in progress.');
  const plan = await planCall(core, db, c.id, opts.model === undefined ? claude() : opts.model);
  const brief = core.callBrief(c.id, opts.max_minutes ? Math.max(1, Math.min(10, Number(opts.max_minutes) || 4)) : undefined);
  if (dry) return { conversation_id: c.id, dry_run: true, plan, brief };
  inFlight.add(c.id);
  try {
    const call = await placeCall(brief);
    core.logCallPlaced(c.id, call.call_id, brief);
    void followCall(core, c.id, call.call_id, brief.max_minutes).finally(() => inFlight.delete(c.id));
    return { conversation_id: c.id, ...call, plan, brief };
  } catch (e) { inFlight.delete(c.id); throw e; }
}

/**
 * Once a minute: place the calls that are due. Only conversations where someone asked for a call (call_at) are
 * dialled, one at a time, because every call goes to the one demo phone.
 */
export async function placeDueCalls(core: Core, db: Data): Promise<number> {
  if (!voiceConnected() || inFlight.size) return 0;
  const now = new Date().toISOString();
  const due = db.conversations.filter((c) => c.call_at && c.call_at <= now && c.owner === 'agent' && c.status !== 'paused' && c.status !== 'closed' && db.invoices.some((i) => i.id === c.invoice_id && i.status === 'open')).sort((a, b) => a.call_at!.localeCompare(b.call_at!))[0];
  if (!due) return 0;
  try { await callNow(core, db, due.invoice_id); return 1; }
  catch (e) {
    // Leave a trace and stop retrying this one: a person can schedule it again.
    due.call_at = null;
    core.log('agent', 'place_call', due.invoice_id, {}, 'failed', (e as Error).message.slice(0, 300), []);
    return 0;
  }
}
