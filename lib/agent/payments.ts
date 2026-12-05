// What a recorded payment does to an invoice and to the offers riding on it. Pure: numbers in, numbers out.
// Bank statements give a day, not an hour, so a deadline is met when the money arrived on or before the deadline's day.
import type { Cents } from './types.ts';

export type OfferStatus = 'proposed' | 'approved' | 'accepted' | 'earned' | 'expired' | 'fulfilled';
export const LIVE: OfferStatus[] = ['approved', 'accepted'];

export interface SettleInvoice { id: string; amountCents: Cents; paidCents: Cents; status: 'open' | 'paid' | 'void' }
export interface SettleOffer { id: string; kind: 'perk' | 'early_pay_discount' | 'next_invoice_credit'; status: OfferStatus; invoiceIds: string[]; payCents: Cents; deadline: string; createdAt: string; percent?: number }
export interface SettlePayment { invoiceId: string; amountCents: Cents; receivedOn: string }

export const dayIn = (iso: string, timeZone: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone });
export const inTime = (receivedOn: string, deadline: string, timeZone: string) => receivedOn <= dayIn(deadline, timeZone);

export interface Settlement {
  invoice: SettleInvoice;
  discountApplied: number | null; // percent
  offerUpdates: { id: string; status: OfferStatus }[];
}

/**
 * `invoice` is the invoice before this payment; `payments` are all payments on the offers' invoices including the new one.
 */
export function settlePayment(invoice: SettleInvoice, payment: SettlePayment, offers: SettleOffer[], payments: SettlePayment[], timeZone: string): Settlement {
  const inv = { ...invoice, paidCents: invoice.paidCents + payment.amountCents };
  const updates: Settlement['offerUpdates'] = [];
  let discountApplied: number | null = null;
  const live = offers.filter((o) => LIVE.includes(o.status) && o.invoiceIds.includes(invoice.id) && inTime(payment.receivedOn, o.deadline, timeZone));

  const discount = live.find((o) => o.kind === 'early_pay_discount');
  if (discount && inv.paidCents >= discount.payCents) {
    inv.paidCents = inv.amountCents; // the discount covers the rest
    discountApplied = discount.percent ?? null;
    updates.push({ id: discount.id, status: 'fulfilled' });
  }
  if (inv.paidCents >= inv.amountCents) { inv.paidCents = inv.amountCents; inv.status = 'paid'; }

  const credit = live.find((o) => o.kind === 'next_invoice_credit');
  if (credit && inv.status === 'paid') updates.push({ id: credit.id, status: 'earned' });

  for (const perk of live.filter((o) => o.kind === 'perk')) {
    const from = dayIn(perk.createdAt, timeZone);
    const paid = payments.filter((p) => perk.invoiceIds.includes(p.invoiceId) && p.receivedOn >= from && inTime(p.receivedOn, perk.deadline, timeZone)).reduce((s, p) => s + p.amountCents, 0);
    if (paid >= perk.payCents) updates.push({ id: perk.id, status: 'earned' });
  }
  return { invoice: inv, discountApplied, offerUpdates: updates };
}

/** Live offers whose deadline day has passed. */
export function expiredOffers(offers: SettleOffer[], today: string, timeZone: string): string[] {
  return offers.filter((o) => (LIVE.includes(o.status) || o.status === 'proposed') && dayIn(o.deadline, timeZone) < today).map((o) => o.id);
}
