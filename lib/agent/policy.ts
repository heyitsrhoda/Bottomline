// decide(): whether the agent may make an offer on its own, must ask the owner, or must not do it at all.
import type { AdjustmentKind, Client, ClientHistory, Invoice, Limits, Mandate, Offer } from './types.ts';
import { DAY_MS, addHours, formatMoney, percentOff } from './money.ts';
import { counterofferReply } from './templates.ts';

export type PolicyDecision = 'auto' | 'needs_approval' | 'blocked';

export type PolicyRule =
  | 'no_stacking'
  | 'disputed_invoice'
  | 'over_limit'
  | 'second_credit'
  | 'client_asked_above_limit'
  | 'not_repeat_client'
  | 'large_invoice'
  | 'disabled'
  | 'within_limits';

export interface OfferProposal {
  kind: AdjustmentKind;
  percent: number;
  /** What the client asked for, if the classifier extracted it (e.g. 20). */
  requestedPercent?: number;
}

export interface PolicyContext {
  client: Client;
  invoice: Invoice;
  history: ClientHistory;
  now?: Date;
  timeZone?: string;
}

export interface PolicyResult {
  decision: PolicyDecision;
  rules: PolicyRule[];
  reasons: string[];
  /** In-limit offer the agent proposes instead (on needs_approval). */
  counteroffer?: Offer;
  /** Ready-to-send text for the approval card; the owner can edit it. */
  suggestedReply?: string;
}

const OTHER: Record<AdjustmentKind, AdjustmentKind> = {
  next_invoice_credit: 'early_pay_discount',
  early_pay_discount: 'next_invoice_credit',
};

export function decide(proposal: OfferProposal, ctx: PolicyContext, limits: Limits): PolicyResult {
  const { invoice, history, client } = ctx;
  const now = ctx.now ?? new Date();
  const isCredit = proposal.kind === 'next_invoice_credit';
  const cfg = isCredit ? limits.nextInvoiceCredit : limits.earlyPayDiscount;
  const max = cfg.maxPercent;

  // 1. Never combine a credit and a discount on the same invoice.
  const clash = (invoice.adjustments ?? []).find((a) => a.kind === OTHER[proposal.kind]);
  if (clash) {
    return {
      decision: 'blocked',
      rules: ['no_stacking'],
      reasons: [`${invoice.id} already has a ${clash.percent}% ${clash.kind === 'early_pay_discount' ? 'early-payment discount' : 'next-invoice credit'}. Credits and discounts are never combined.`],
    };
  }

  if (!cfg.enabled) {
    return { decision: 'blocked', rules: ['disabled'], reasons: [`${isCredit ? 'Next-invoice credits' : 'Early-payment discounts'} are turned off in your limits.`] };
  }

  const rules: PolicyRule[] = [];
  const reasons: string[] = [];

  // 2. Any credit on a disputed invoice goes to the owner.
  if (isCredit && invoice.disputed) {
    rules.push('disputed_invoice');
    reasons.push(`${invoice.id} is disputed.`);
  }
  // 3. Over the limit, a second credit, or the client asked for more than the limit.
  if (proposal.percent > max) {
    rules.push('over_limit');
    reasons.push(`${proposal.percent}% is above your ${max}% limit.`);
  }
  if (isCredit && history.creditsReceived > 0) {
    rules.push('second_credit');
    reasons.push(`${client.name} has already received a next-invoice credit.`);
  }
  if (proposal.requestedPercent !== undefined && proposal.requestedPercent > max) {
    rules.push('client_asked_above_limit');
    reasons.push(`${client.name} asked for ${proposal.requestedPercent}%, above your ${max}% limit.`);
  }
  // Remaining conditions for acting alone.
  const repeat = history.pastInvoices.filter((p) => p.invoiceId !== invoice.id).length >= 2;
  if (isCredit && limits.nextInvoiceCredit.onlyRepeatClients && !repeat) {
    rules.push('not_repeat_client');
    reasons.push(`${client.name} is not a repeat client yet.`);
  }
  if (invoice.amountCents >= limits.autoApproveUnderCents) {
    rules.push('large_invoice');
    reasons.push(`${invoice.id} is $25,000 or more.`);
  }

  if (rules.length === 0) {
    return { decision: 'auto', rules: ['within_limits'], reasons: [`${proposal.percent}% ${isCredit ? 'next-invoice credit' : 'early-payment discount'} is within your limits.`] };
  }

  const counteroffer: Offer = {
    type: proposal.kind,
    percent: Math.min(proposal.percent, max),
    deadline: addHours(now, cfg.payWithinHours),
    reason: reasons.join(' '),
    payNowCents: isCredit ? invoice.amountCents : percentOff(invoice.amountCents, Math.min(proposal.percent, max)),
  };
  return {
    decision: 'needs_approval',
    rules,
    reasons,
    counteroffer,
    suggestedReply: counterofferReply(client, invoice, counteroffer, proposal.requestedPercent, ctx.timeZone),
  };
}

// ---------- the mandate gate: every action the negotiator proposes passes through here ----------

export type GateDecision = 'approved' | 'rejected' | 'escalated';
export interface GateResult { decision: GateDecision; rules: string[]; reasons: string[] }

export type AgentAction =
  | { tool: 'confirm_right_party'; name: string }
  | { tool: 'get_account' }
  | { tool: 'list_offers' }
  | { tool: 'propose_offer'; offerId: string }
  | { tool: 'record_acceptance'; offerId: string }
  | { tool: 'record_promise'; amountCents: number; date: string }
  | { tool: 'record_dispute'; invoiceId: string; reason: string }
  | { tool: 'schedule_callback'; when: string }
  | { tool: 'escalate'; reason: string }
  | { tool: 'mark_do_not_call' }
  | { tool: 'end_conversation'; outcome: string };

/** What has happened so far in this conversation. */
export interface GateState { verified: boolean; proposed: string[]; accepted: string[] }

export const OUTCOMES = ['no_answer', 'voicemail', 'wrong_party', 'promise_to_pay', 'offer_accepted', 'dispute', 'refused', 'callback_requested', 'do_not_call'] as const;
export type Outcome = (typeof OUTCOMES)[number];

const ok = (rule: string, reason: string): GateResult => ({ decision: 'approved', rules: [rule], reasons: [reason] });
const no = (rule: string, reason: string): GateResult => ({ decision: 'rejected', rules: [rule], reasons: [reason] });
const ask = (rule: string, reason: string): GateResult => ({ decision: 'escalated', rules: [rule], reasons: [reason] });
const norm = (s: string) => s.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

/** True when what the person said contains a contact's first name or full name. */
export function matchesContact(said: string, contacts: string[]): boolean {
  const words = norm(said).split(' ');
  return contacts.some((c) => { const first = norm(c).split(' ')[0]; return first.length > 1 && words.includes(first); });
}

export function decideAction(action: AgentAction, mandate: Mandate, state: GateState, now: Date = new Date()): GateResult {
  // Anything that reveals or changes the account needs the right person on the line first.
  const open: AgentAction['tool'][] = ['confirm_right_party', 'schedule_callback', 'mark_do_not_call', 'end_conversation'];
  if (!state.verified && !open.includes(action.tool)) return no('unverified_party', 'The person has not been confirmed as a contact for this account. Do not discuss the debt.');
  if (Date.parse(mandate.expiresAt) <= now.getTime() && (action.tool === 'propose_offer' || action.tool === 'record_acceptance')) return no('mandate_expired', 'This mandate has expired. Offers need a fresh one.');

  switch (action.tool) {
    case 'confirm_right_party':
      return matchesContact(action.name, mandate.contacts) ? ok('contact_match', 'The name matches a contact on the account.') : no('contact_mismatch', 'That name is not a contact on the account. Do not mention the debt; ask them to have the contact call back.');
    case 'get_account': case 'list_offers':
      return ok('verified_party', 'Contact confirmed.');
    case 'propose_offer': {
      const item = mandate.menu.find((m) => m.id === action.offerId);
      if (!item) return no('not_in_menu', 'That offer is not on the menu. Only offers from list_offers can be proposed.');
      if (state.proposed.length && !state.proposed.includes(item.id)) return no('one_offer_per_invoice', 'An offer was already proposed in this conversation. One offer per invoice.');
      if (item.payCents >= mandate.autoApproveUnderCents) return ask('large_amount', `A payment of ${formatMoney(item.payCents)} is at or above the ${formatMoney(mandate.autoApproveUnderCents)} auto-approve limit.`);
      return ok('within_mandate', `${item.perkName} for a payment of ${formatMoney(item.payCents)} is within the mandate.`);
    }
    case 'record_acceptance':
      return state.proposed.includes(action.offerId) ? ok('offer_proposed', 'The client accepted an offer that was proposed to them.') : no('not_proposed', 'That offer was not proposed in this conversation.');
    case 'record_promise': {
      if (!Number.isInteger(action.amountCents) || action.amountCents <= 0) return no('bad_amount', 'A promise needs an amount above zero.');
      if (action.amountCents > mandate.totalDueCents) return no('over_balance', `They owe ${formatMoney(mandate.totalDueCents)}; a promise cannot be for more.`);
      const t = Date.parse(action.date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(action.date) || Number.isNaN(t)) return no('bad_date', 'A promise needs a date as YYYY-MM-DD.');
      if (t < now.getTime() - DAY_MS) return no('past_date', 'A promise date cannot be in the past.');
      if (t > now.getTime() + mandate.maxPromiseDays * DAY_MS) return ask('long_promise', `A promise more than ${mandate.maxPromiseDays} days out is a payment plan, which the owner decides.`);
      return ok('promise', 'Promise recorded.');
    }
    case 'record_dispute':
      return mandate.invoices.some((i) => i.id === action.invoiceId) ? ok('dispute', 'Dispute recorded; the owner will follow up.') : no('unknown_invoice', 'That invoice is not on this account.');
    case 'schedule_callback': {
      const t = Date.parse(action.when);
      if (Number.isNaN(t) || t <= now.getTime()) return no('bad_time', 'A callback needs a time in the future.');
      if (t > now.getTime() + 30 * DAY_MS) return no('too_far', 'A callback must be within 30 days.');
      return ok('callback', 'Callback scheduled.');
    }
    case 'escalate':
      return ask('agent_escalated', action.reason || 'The agent asked the owner to decide.');
    case 'mark_do_not_call':
      return ok('do_not_call', 'The client will not be called again.');
    case 'end_conversation':
      return (OUTCOMES as readonly string[]).includes(action.outcome) ? ok('ended', 'Conversation ended.') : no('bad_outcome', `Outcome must be one of: ${OUTCOMES.join(', ')}.`);
  }
}
