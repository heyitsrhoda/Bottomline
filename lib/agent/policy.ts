// decide(): whether the agent may make an offer on its own, must ask the owner, or must not do it at all.
import type { AdjustmentKind, Client, ClientHistory, Invoice, Limits, Offer } from './types.ts';
import { addHours, percentOff } from './money.ts';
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
