import type { Client, ClientHistory, Invoice, Limits, PastInvoice } from '../lib/agent/types.ts';
import { DEFAULT_LIMITS } from '../lib/agent/limits.ts';

export const NOW = new Date('2025-12-01T14:00:00Z');

export const limits = (over: Partial<Limits> = {}): Limits => structuredClone({ ...DEFAULT_LIMITS, ...over });

export const client: Client = { id: 'c-oak', name: 'Oakline Fitness', contactName: 'Jess' };

export const invoice = (over: Partial<Invoice> = {}): Invoice => ({
  id: 'INV-1045', clientId: 'c-oak', amountCents: 4_800_00, dueDate: '2025-11-30', status: 'open', ...over,
});

const past = (id: string, due: string, paid: string | null): PastInvoice => ({ invoiceId: id, amountCents: 3_000_00, dueDate: due, paidDate: paid });

/** 3 on time, 1 paid 20 days late. */
export const goodRepeat = (over: Partial<ClientHistory> = {}): ClientHistory => ({
  clientId: 'c-oak',
  pastInvoices: [
    past('INV-0901', '2025-03-01', '2025-02-28'),
    past('INV-0950', '2025-05-01', '2025-05-01'),
    past('INV-0988', '2025-07-01', '2025-07-21'),
    past('INV-1010', '2025-09-01', '2025-08-30'),
  ],
  creditsReceived: 0,
  lastOfferAt: null,
  source: 'mongo',
  ...over,
});

export const newClient = (): ClientHistory => ({ clientId: 'c-oak', pastInvoices: [], creditsReceived: 0, lastOfferAt: null, source: 'mongo' });

export const latePayer = (): ClientHistory => goodRepeat({
  pastInvoices: [
    past('A', '2025-03-01', '2025-04-15'),
    past('B', '2025-05-01', '2025-06-01'),
    past('C', '2025-07-01', '2025-07-02'),
  ],
});
