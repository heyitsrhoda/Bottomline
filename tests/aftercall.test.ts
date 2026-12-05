import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settlePayment, expiredOffers, type SettleOffer } from '../lib/agent/payments.ts';
import { canCall, priority } from '../lib/agent/scheduler.ts';
import { validateAnalysis } from '../lib/agent/postcall.ts';
import { buildMemory } from '../lib/agent/memory.ts';
import { computeMetrics } from '../lib/agent/metrics.ts';
import { DEFAULT_LIMITS } from '../lib/agent/limits.ts';

const TZ = 'America/New_York';
const perk = (over: Partial<SettleOffer> = {}): SettleOffer => ({ id: 'o1', kind: 'perk', status: 'accepted', invoiceIds: ['A'], payCents: 2_000_00, deadline: '2025-12-07T15:00:00Z', createdAt: '2025-12-02T15:00:00Z', ...over });
const inv = { id: 'A', amountCents: 4_800_00, paidCents: 0, status: 'open' as const };

test('a perk is earned when enough money arrives by the deadline day, across several payments', () => {
  const p1 = { invoiceId: 'A', amountCents: 1_200_00, receivedOn: '2025-12-03' };
  assert.deepEqual(settlePayment(inv, p1, [perk()], [p1], TZ).offerUpdates, []);
  const p2 = { invoiceId: 'A', amountCents: 800_00, receivedOn: '2025-12-07' };
  const r = settlePayment({ ...inv, paidCents: 1_200_00 }, p2, [perk()], [p1, p2], TZ);
  assert.deepEqual(r.offerUpdates, [{ id: 'o1', status: 'earned' }]);
  assert.deepEqual([r.invoice.paidCents, r.invoice.status], [2_000_00, 'open']);
  const late = { invoiceId: 'A', amountCents: 2_000_00, receivedOn: '2025-12-08' };
  assert.deepEqual(settlePayment(inv, late, [perk()], [late], TZ).offerUpdates, []);
  // An offer still waiting for the owner is not live, so it cannot be earned.
  const p3 = { invoiceId: 'A', amountCents: 2_000_00, receivedOn: '2025-12-03' };
  assert.deepEqual(settlePayment(inv, p3, [perk({ status: 'proposed' })], [p3], TZ).offerUpdates, []);
  assert.deepEqual(expiredOffers([perk()], '2025-12-08', TZ), ['o1']);
  assert.deepEqual(expiredOffers([perk()], '2025-12-07', TZ), []);
});

test('an early-pay discount closes the invoice; a credit is earned on full payment in time', () => {
  const disc = perk({ id: 'd', kind: 'early_pay_discount', status: 'approved', payCents: 4_704_00, percent: 2 });
  const p = { invoiceId: 'A', amountCents: 4_704_00, receivedOn: '2025-12-04' };
  const r = settlePayment(inv, p, [disc], [p], TZ);
  assert.deepEqual([r.invoice.status, r.discountApplied, r.offerUpdates], ['paid', 2, [{ id: 'd', status: 'fulfilled' }]]);
  const credit = perk({ id: 'c', kind: 'next_invoice_credit', status: 'approved', payCents: 4_800_00 });
  const full = { invoiceId: 'A', amountCents: 4_800_00, receivedOn: '2025-12-04' };
  assert.deepEqual(settlePayment(inv, full, [credit], [full], TZ).offerUpdates, [{ id: 'c', status: 'earned' }]);
});

test('calling rules: hours, weekends, frequency, consent and do-not-call', () => {
  const rules = DEFAULT_LIMITS.calls, c = { paused: false, doNotCall: false, consent: { calls: true }, timeZone: TZ };
  const tue10 = new Date('2025-12-02T15:00:00Z');
  assert.ok(canCall(c, [], tue10, rules).ok);
  assert.match(canCall(c, [], new Date('2025-12-02T12:00:00Z'), rules).reason, /Outside calling hours/); // 7:00 local
  assert.match(canCall(c, [], new Date('2025-12-06T15:00:00Z'), rules).reason, /weekend/);
  assert.match(canCall(c, [{ startedAt: '2025-12-02T14:10:00Z', outcome: 'refused' }], tue10, rules).reason, /today/);
  const three = ['2025-11-27', '2025-11-28', '2025-12-01'].map((d) => ({ startedAt: `${d}T15:00:00Z`, outcome: 'refused' }));
  assert.match(canCall(c, three, tue10, rules).reason, /last 7 days/);
  const unanswered = ['2025-11-10', '2025-11-17', '2025-11-24'].map((d) => ({ startedAt: `${d}T15:00:00Z`, outcome: 'no_answer' }));
  assert.ok(canCall(c, unanswered, tue10, rules).final);
  assert.ok(canCall({ ...c, doNotCall: true }, [], tue10, rules).final);
  assert.ok(!canCall({ ...c, consent: { calls: false } }, [], tue10, rules).ok);
  assert.ok(priority(18_000_00, 45, 'high') > priority(4_800_00, 1, 'low'));
});

test('analysis is schema-checked; memory and metrics are built from records', () => {
  assert.equal(validateAnalysis({ summary: '' }), null);
  assert.equal(validateAnalysis({ summary: 'ok', objections: [1] }), null);
  const a = validateAnalysis({ summary: 'Jess will pay.', objections: ['cash is tight'], best_time: 'mornings', preferred_channel: 'fax', promise_amount_dollars: 2000, promise_date: '2025-12-07' })!;
  assert.deepEqual([a.preferredChannel, a.promiseToPay], [null, { amountCents: 2_000_00, date: '2025-12-07' }]);
  const m = buildMemory([{ startedAt: '2025-12-01T15:00:00Z', outcome: 'promise_to_pay', summary: 'Promised $2,000.', extracted: { objections: ['cash is tight'], bestTime: 'mornings' } }, { startedAt: '2025-12-02T15:00:00Z' }], [{ amountCents: 2_000_00, date: '2025-12-01', status: 'broken' }], ['  Prefers   email  ']);
  assert.deepEqual([m.lastCalls.length, m.unkeptPromises.length, m.bestTime, m.notes], [1, 1, 'mornings', ['Prefers email']]);
  const x = computeMetrics({ since: '2025-12-01', payments: [{ amountCents: 2_000_00, receivedOn: '2025-12-03' }, { amountCents: 500_00, receivedOn: '2025-11-01' }], offers: [{ kind: 'perk', status: 'earned', costCents: 60_00, earnedAt: '2025-12-03' }], promises: [{ status: 'kept' }, { status: 'broken' }, { status: 'open' }], calls: [{ startedAt: '2025-12-02T15:00:00Z', outcome: 'promise_to_pay' }, { startedAt: '2025-12-02T16:00:00Z', outcome: 'no_answer' }], paidInvoices: [{ dueDate: '2025-11-30', paidOn: '2025-12-03' }] });
  assert.deepEqual([x.collectedCents, x.perkCostCents, x.collectedPerPerkDollar, x.promisesKeptShare, x.callsWithResultShare, x.avgDaysLateWhenPaid], [2_000_00, 60_00, 33.3, 0.5, 0.5, 3]);
});
