// Loads a client's payment history: from Cognee memory when it is wired in, otherwise from MongoDB.
import type { ClientHistory, PastInvoice } from './types.ts';

/** Adapter for Cognee. Return null when memory has nothing reliable for this client. */
export interface ClientMemory {
  getClientHistory(clientId: string): Promise<Omit<ClientHistory, 'source'> | null>;
}

/** The small slice of the MongoDB driver this module needs (a real `Db` satisfies it). */
export interface MongoLike {
  collection(name: string): {
    find(filter: Record<string, unknown>): { toArray(): Promise<any[]> };
  };
}

/*
 * Assumed collection shapes (adjust the field names here if the real app differs):
 *   invoices: { _id | id, clientId, amountCents, dueDate, status }
 *   payments: { clientId, invoiceId, amountCents, paidAt }
 *   credits:  { clientId, percent, sourceInvoiceId, status, offeredAt }
 *   offers:   { clientId, type, percent, createdAt }   // every offer the agent made
 */
export async function loadClientHistory(opts: {
  clientId: string;
  excludeInvoiceId?: string;
  memory?: ClientMemory | null;
  db?: MongoLike | null;
}): Promise<ClientHistory> {
  const { clientId, excludeInvoiceId, memory, db } = opts;

  if (memory) {
    try {
      const fromMemory = await memory.getClientHistory(clientId);
      if (fromMemory) {
        return {
          ...fromMemory,
          pastInvoices: fromMemory.pastInvoices.filter((p) => p.invoiceId !== excludeInvoiceId),
          source: 'cognee',
        };
      }
    } catch {
      // Memory unavailable: fall through to MongoDB.
    }
  }

  if (!db) throw new Error('No client history source: wire in Cognee memory or pass a MongoDB handle.');

  const [invoices, payments, credits, offers] = await Promise.all([
    db.collection('invoices').find({ clientId }).toArray(),
    db.collection('payments').find({ clientId }).toArray(),
    db.collection('credits').find({ clientId }).toArray(),
    db.collection('offers').find({ clientId }).toArray(),
  ]);

  const lastPaid = new Map<string, string>();
  const paidTotal = new Map<string, number>();
  for (const p of payments) {
    paidTotal.set(p.invoiceId, (paidTotal.get(p.invoiceId) ?? 0) + p.amountCents);
    const prev = lastPaid.get(p.invoiceId);
    if (!prev || p.paidAt > prev) lastPaid.set(p.invoiceId, toIso(p.paidAt));
  }

  const pastInvoices: PastInvoice[] = invoices
    .filter((inv) => String(inv.id ?? inv._id) !== excludeInvoiceId && inv.status !== 'void')
    .map((inv) => {
      const id = String(inv.id ?? inv._id);
      const fullyPaid = (paidTotal.get(id) ?? 0) >= inv.amountCents;
      return { invoiceId: id, amountCents: inv.amountCents, dueDate: toIso(inv.dueDate), paidDate: fullyPaid ? lastPaid.get(id) ?? null : null };
    });

  const offerDates = [...offers.map((o) => toIso(o.createdAt)), ...credits.map((c) => toIso(c.offeredAt))].filter(Boolean).sort();

  return {
    clientId,
    pastInvoices,
    creditsReceived: credits.length,
    lastOfferAt: offerDates.at(-1) ?? null,
    source: 'mongo',
  };
}

function toIso(v: unknown): string {
  if (!v) return '';
  return v instanceof Date ? v.toISOString() : String(v);
}
