// Deterministic wording for offers. Numbers come from code, never from a model.
import type { Client, Invoice, Offer } from './types.ts';
import { formatDeadline, formatMoney } from './money.ts';

export function offerSentence(offer: Offer, invoice: Invoice, timeZone?: string): string {
  if (offer.type === 'none' || !offer.deadline) return '';
  const by = formatDeadline(offer.deadline, timeZone);
  if (offer.type === 'next_invoice_credit') {
    return `If you pay the full ${formatMoney(invoice.amountCents)} by ${by}, we'll take ${offer.percent}% off your next invoice.`;
  }
  return `If you pay by ${by}, we can take ${offer.percent}% off, bringing this invoice to ${formatMoney(offer.payNowCents ?? invoice.amountCents)}.`;
}

/** Plain in-limit counteroffer used as the suggested reply on approval cards. */
export function counterofferReply(
  client: Client,
  invoice: Invoice,
  offer: Offer,
  requestedPercent?: number,
  timeZone?: string,
): string {
  const hi = `Hi ${client.contactName ?? client.name},`;
  const decline = requestedPercent
    ? `Thanks for asking. We can't do ${requestedPercent}% on ${invoice.id}, but here's what we can offer.`
    : `Thanks for asking. Here's what we can offer on ${invoice.id}.`;
  return `${hi}\n\n${decline} ${offerSentence(offer, invoice, timeZone)}\n\nThank you!`;
}
