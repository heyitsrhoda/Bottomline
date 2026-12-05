// A client's payment history, built from the MongoDB collections. Pure: the caller passes the documents in.
import type { ClientHistory, PastInvoice } from './types.ts';

export interface HistoryInvoice { id: string; clientId: string; amountCents: number; paidCents?: number; dueDate: string; status: 'open' | 'paid' | 'void'; paidOn?: string | null }
export interface HistoryPayment { invoiceId: string; receivedOn: string }
export interface HistoryOffer { clientId: string; kind: string; status: string; createdAt: string }

/**
 * `excludeInvoiceIds` are the invoices being negotiated right now: history is about the ones before them.
 * An offer still waiting for the owner (`proposed`) has not reached the client, so it does not count.
 */
export function buildClientHistory(
  clientId: string,
  invoices: HistoryInvoice[],
  payments: HistoryPayment[],
  offers: HistoryOffer[],
  excludeInvoiceIds: string[] = [],
): ClientHistory {
  const lastPaid = new Map<string, string>();
  for (const p of payments) {
    const prev = lastPaid.get(p.invoiceId);
    if (!prev || p.receivedOn > prev) lastPaid.set(p.invoiceId, p.receivedOn);
  }
  const pastInvoices: PastInvoice[] = invoices
    .filter((i) => i.clientId === clientId && i.status !== 'void' && !excludeInvoiceIds.includes(i.id))
    .map((i) => ({ invoiceId: i.id, amountCents: i.amountCents, dueDate: i.dueDate, paidDate: i.status === 'paid' ? i.paidOn ?? lastPaid.get(i.id) ?? i.dueDate : null }))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  const made = offers.filter((o) => o.clientId === clientId && o.status !== 'proposed');
  return {
    clientId,
    pastInvoices,
    creditsReceived: made.filter((o) => o.kind === 'next_invoice_credit').length,
    lastOfferAt: made.map((o) => o.createdAt).sort().at(-1) ?? null,
    source: 'mongo',
  };
}
