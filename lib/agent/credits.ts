// The "credits" collection and its follow-through: offered → earned → applied.
import type { Cents, Invoice, Offer } from './types.ts';
import { percentOf } from './money.ts';

export type CreditStatus = 'offered' | 'earned' | 'applied';

export interface Credit {
  clientId: string;
  percent: number;
  sourceInvoiceId: string;
  status: CreditStatus;
  offeredAt: string;
  deadline: string;
  earnedAt?: string;
  appliedToInvoiceId?: string;
  appliedAt?: string;
  appliedAmountCents?: Cents;
}

export const CREDITS_COLLECTION = 'credits';

export function newCredit(offer: Offer, invoice: Invoice, now: Date = new Date()): Credit {
  if (offer.type !== 'next_invoice_credit' || !offer.deadline) {
    throw new Error('Only a next_invoice_credit offer creates a credit.');
  }
  return {
    clientId: invoice.clientId,
    percent: offer.percent,
    sourceInvoiceId: invoice.id,
    status: 'offered',
    offeredAt: now.toISOString(),
    deadline: offer.deadline,
  };
}

/**
 * Called when a payment lands on the source invoice. The credit is earned only if the
 * invoice is paid in full by the deadline; otherwise it stays "offered" and is never usable.
 */
export function settleCredit(
  credit: Credit,
  source: { amountCents: Cents; paidTotalCents: Cents; paidAt: string },
): { credit: Credit; earned: boolean; why: string } {
  if (credit.status !== 'offered') return { credit, earned: false, why: `Credit is already ${credit.status}.` };
  if (source.paidTotalCents < source.amountCents) return { credit, earned: false, why: 'Invoice is not paid in full yet.' };
  if (Date.parse(source.paidAt) > Date.parse(credit.deadline)) return { credit, earned: false, why: 'Paid after the offer deadline.' };
  return { credit: { ...credit, status: 'earned', earnedAt: source.paidAt }, earned: true, why: 'Paid in full by the deadline.' };
}

/** Applies an earned credit to the client's next invoice. The amount is computed here, never by a model. */
export function applyCredit(
  credit: Credit,
  nextInvoice: Invoice,
  now: Date = new Date(),
): { credit: Credit; discountCents: Cents; newAmountCents: Cents } {
  if (credit.status !== 'earned') throw new Error(`Only an earned credit can be applied (this one is ${credit.status}).`);
  if (nextInvoice.clientId !== credit.clientId) throw new Error('Credit belongs to a different client.');
  if (nextInvoice.id === credit.sourceInvoiceId) throw new Error('A credit applies to the next invoice, not the one that earned it.');
  if ((nextInvoice.adjustments ?? []).some((a) => a.kind === 'early_pay_discount')) {
    throw new Error(`${nextInvoice.id} already has an early-payment discount; credits and discounts are never combined.`);
  }
  const discountCents = percentOf(nextInvoice.amountCents, credit.percent);
  return {
    credit: { ...credit, status: 'applied', appliedToInvoiceId: nextInvoice.id, appliedAt: now.toISOString(), appliedAmountCents: discountCents },
    discountCents,
    newAmountCents: nextInvoice.amountCents - discountCents,
  };
}
