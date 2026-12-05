import type { Mandate } from '../lib/agent/types.ts';
import { EMPTY_MEMORY } from '../lib/agent/mandate.ts';
import { newSession } from '../lib/agent/negotiator.ts';

export const NOW2 = new Date('2025-12-02T15:00:00Z'); // Tuesday, 10:00 in New York

export const mandate = (over: Partial<Mandate> = {}): Mandate => ({
  clientId: 'oakline', clientName: 'Oakline Fitness', contacts: ['Jess Alvarez'],
  tier: 'preferred', risk: 'low', totalDueCents: 4_800_00, offerableDueCents: 4_800_00, budgetCents: 144_00,
  invoices: [{ id: 'INV-1045', balanceCents: 4_800_00, amountCents: 4_800_00, dueDate: '2025-11-30', daysOverdue: 2, disputed: false }],
  menu: [
    { id: 'offer-1', perkId: 'p1', perkName: 'Free brand refresh session', sayAs: 'a one-hour brand refresh session', costCents: 60_00, payCents: 2_000_00, invoiceIds: ['INV-1045'], deadline: '2025-12-07T15:00:00Z' },
    { id: 'offer-2', perkId: 'p2', perkName: 'Free social media kit', sayAs: 'a social media template kit', costCents: 140_00, payCents: 4_800_00, invoiceIds: ['INV-1045'], deadline: '2025-12-07T15:00:00Z' },
  ],
  activeOffers: [], notes: [], memory: EMPTY_MEMORY,
  autoApproveUnderCents: 25_000_00, maxPromiseDays: 30, timeZone: 'America/New_York',
  builtAt: NOW2.toISOString(), expiresAt: '2025-12-03T15:00:00Z',
  ...over,
});

export const session = (over: Partial<Mandate> = {}) => newSession({ id: 'call-1', channel: 'simulator', business: 'Fieldnote Studio', ownerName: 'Maya', mandate: mandate(over) });
