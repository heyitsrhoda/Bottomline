// Numbers for the home page. Pure.
import type { Cents } from './types.ts';
import { DAY_MS } from './money.ts';

export interface MetricsInput {
  payments: { amountCents: Cents; receivedOn: string }[];
  offers: { kind: string; status: string; costCents?: Cents; earnedAt?: string }[];
  promises: { status: 'open' | 'kept' | 'broken' }[];
  calls: { startedAt: string; outcome?: string }[];
  paidInvoices: { dueDate: string; paidOn?: string | null }[];
  since: string; // YYYY-MM-DD
}
const RESULTS = ['promise_to_pay', 'offer_accepted', 'dispute', 'callback_requested'];

export function computeMetrics(m: MetricsInput) {
  const collected = m.payments.filter((p) => p.receivedOn >= m.since).reduce((s, p) => s + p.amountCents, 0);
  const perkCost = m.offers.filter((o) => o.kind === 'perk' && (o.status === 'earned' || o.status === 'fulfilled') && (o.earnedAt ?? '') >= m.since).reduce((s, o) => s + (o.costCents ?? 0), 0);
  const settled = m.promises.filter((p) => p.status !== 'open');
  const calls = m.calls.filter((c) => c.startedAt.slice(0, 10) >= m.since && c.outcome);
  const paid = m.paidInvoices.filter((i) => i.paidOn && i.paidOn >= m.since);
  const late = paid.map((i) => Math.max(0, Math.round((Date.parse(i.paidOn!) - Date.parse(i.dueDate)) / DAY_MS)));
  return {
    since: m.since,
    collectedCents: collected,
    perkCostCents: perkCost,
    collectedPerPerkDollar: perkCost ? Math.round((collected / perkCost) * 10) / 10 : null,
    promisesKeptShare: settled.length ? settled.filter((p) => p.status === 'kept').length / settled.length : null,
    calls: calls.length,
    callsWithResultShare: calls.length ? calls.filter((c) => RESULTS.includes(c.outcome!)).length / calls.length : null,
    avgDaysLateWhenPaid: late.length ? Math.round((late.reduce((s, d) => s + d, 0) / late.length) * 10) / 10 : null,
  };
}
