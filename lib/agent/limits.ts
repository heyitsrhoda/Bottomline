import type { Limits } from './types.ts';

/** Owner-set authority limits. The Agent limits screen edits these values. */
export const DEFAULT_LIMITS: Limits = {
  nextInvoiceCredit: {
    enabled: true,
    maxPercent: 2,
    onlyRepeatClients: true,
    oncePerClient: true,
    payWithinHours: 24,
  },
  earlyPayDiscount: {
    enabled: true,
    maxPercent: 2,
    payWithinHours: 48,
  },
  autoApproveUnderCents: 25_000_00, // $25,000
  offerCooldownDays: 90,
};
