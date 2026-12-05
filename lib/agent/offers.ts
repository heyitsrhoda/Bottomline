// Plain code, no AI: decides which offer (if any) the agent may make.
import type { Client, ClientHistory, Invoice, Limits, Offer, PastInvoice } from './types.ts';
import { DAY_MS, addHours, percentOff } from './money.ts';

/** Whole days between due date and payment (or now, if still unpaid). 0 = on time. */
export function daysLate(p: PastInvoice, now: Date): number {
  const due = Date.parse(p.dueDate);
  const paid = p.paidDate ? Date.parse(p.paidDate) : now.getTime();
  return Math.max(0, Math.floor((paid - due) / DAY_MS));
}

function none(reason: string): Offer {
  return { type: 'none', percent: 0, deadline: null, reason, payNowCents: null };
}

export function chooseOffer(
  client: Client,
  invoice: Invoice,
  history: ClientHistory,
  limits: Limits,
  now: Date = new Date(),
): Offer {
  const credit = limits.nextInvoiceCredit;
  const early = limits.earlyPayDiscount;

  if (!credit.enabled && !early.enabled) {
    return none('Offers are turned off in your limits.');
  }

  if (history.lastOfferAt) {
    const daysSince = (now.getTime() - Date.parse(history.lastOfferAt)) / DAY_MS;
    if (daysSince < limits.offerCooldownDays) {
      return none(`${client.name} already got an offer ${Math.floor(daysSince)} days ago (limit: one every ${limits.offerCooldownDays} days).`);
    }
  }

  const past = history.pastInvoices.filter((p) => p.invoiceId !== invoice.id);
  const n = past.length;

  // New or one-off client: discount on this invoice.
  if (n < 2) {
    const who = n === 0 ? 'New client, no past invoices.' : 'One-off client, 1 past invoice.';
    if (early.enabled) {
      return {
        type: 'early_pay_discount',
        percent: early.maxPercent,
        deadline: addHours(now, early.payWithinHours),
        reason: who,
        payNowCents: percentOff(invoice.amountCents, early.maxPercent),
      };
    }
    if (credit.enabled && !credit.onlyRepeatClients && history.creditsReceived === 0) {
      return creditOffer(invoice, limits, now, `${who.slice(0, -1)}, early-payment discounts are off.`);
    }
    return none(`${who.slice(0, -1)}, and early-payment discounts are turned off.`);
  }

  // Repeat client: next-invoice credit, if they've earned it.
  if (!credit.enabled) return none('Repeat client, but next-invoice credits are turned off.');
  if (history.creditsReceived > 0) return none('Repeat client, but they have already received a next-invoice credit.');

  const onTime = past.filter((p) => daysLate(p, now) === 0).length;
  const within10 = past.filter((p) => daysLate(p, now) < 10).length;
  if (within10 * 2 < n) {
    return none(`Repeat client, but only ${within10} of ${n} invoices were paid on time or under 10 days late.`);
  }

  const extra = within10 - onTime;
  const reason =
    `Repeat client, paid ${onTime} of ${n} invoices on time` +
    (extra > 0 ? `, ${extra} more under 10 days late` : '') +
    ', no credit used yet.';
  return creditOffer(invoice, limits, now, reason);
}

function creditOffer(invoice: Invoice, limits: Limits, now: Date, reason: string): Offer {
  const c = limits.nextInvoiceCredit;
  return {
    type: 'next_invoice_credit',
    percent: c.maxPercent,
    deadline: addHours(now, c.payWithinHours),
    reason,
    payNowCents: invoice.amountCents, // full amount now; the credit lands on the next invoice
  };
}
