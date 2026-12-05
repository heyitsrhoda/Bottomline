// Revenue math: allocation, recognition, roll-forward and contract modifications.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, draftJournal, satisfied, schedule, type Pob } from '../lib/revenue.ts';
import { makeCore } from '../server/core.ts';
import { seed } from '../server/seed.ts';
import { makeRevenueViews } from '../server/revenue-views.ts';
import { contractPdf } from '../server/contract-pdf.ts';

const sub: Pob = { id: 'sub', description: 'Subscription', distinct: true, ssp_cents: 96_000_00, pattern: 'over_time', start_on: '2026-01-01', end_on: '2026-12-31' };
const setup: Pob = { id: 'setup', description: 'Setup', distinct: true, ssp_cents: 24_000_00, pattern: 'point_in_time', start_on: '2026-02-10', end_on: '2026-02-10' };
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

test('relative SSP allocation: proportional, to the cent, adds up exactly', () => {
  assert.deepEqual(allocate(100_000_00, [96_000_00, 24_000_00]), [80_000_00, 20_000_00]); // a $20,000 discount shared 80/20
  const odd = allocate(100_00, [1, 1, 1]);
  assert.deepEqual(odd, [33_34, 33_33, 33_33]);
  assert.equal(sum(allocate(123_456_78, [7, 11, 13, 17])), 123_456_78);
  assert.deepEqual(allocate(500, [0, 0]), [0, 0]);
});

test('recognition: straight-line by day over time; all at once at a point in time', () => {
  assert.equal(satisfied(sub, '2025-12-31'), 0);
  assert.equal(satisfied(sub, '2026-01-01'), 1 / 365);
  assert.equal(satisfied(sub, '2026-12-31'), 1);
  assert.deepEqual([satisfied(setup, '2026-02-09'), satisfied(setup, '2026-02-10')], [0, 1]);
  const s = schedule(100_000_00, [sub, setup], [], [{ on: '2026-01-05', cents: 100_000_00 }]);
  assert.equal(s.months.length, 12);
  assert.equal(s.months[0].recognized_cents, Math.round(80_000_00 * 31 / 365));          // January: 31 of 365 days
  assert.equal(s.months[1].recognized_cents, Math.round(80_000_00 * 59 / 365) - s.months[0].recognized_cents + 20_000_00); // February: 28 days plus the setup
  assert.equal(sum(s.months.map((m) => m.recognized_cents)), 100_000_00);
});

test('roll-forward: opening + billed - recognized = closing, every month, and it closes at zero', () => {
  const s = schedule(100_000_00, [sub, setup], [], [{ on: '2026-01-05', cents: 50_000_00 }, { on: '2026-07-05', cents: 50_000_00 }]);
  let prev = 0;
  for (const m of s.months) { assert.equal(m.opening_cents, prev); assert.equal(m.opening_cents + m.billed_cents - m.recognized_cents, m.closing_cents); prev = m.closing_cents; }
  assert.equal(s.months.at(-1)!.closing_cents, 0);
  assert.ok(s.months.some((m) => m.closing_cents < 0)); // recognized ahead of billing in June: a contract asset
});

test('modification, price change: re-allocated on the original basis with a cumulative catch-up', () => {
  const credit = { id: 'c', on: '2026-07-01', kind: 'price_change' as const, delta_cents: -10_000_00, label: 'credit' };
  const before = schedule(100_000_00, [sub, setup], [], []), s = schedule(100_000_00, [sub, setup], [credit], []);
  assert.equal(s.tp_cents, 90_000_00);
  assert.deepEqual(s.lines.map((l) => l.allocated_cents), [72_000_00, 18_000_00]);
  const e = s.effects[0], done = before.recognized_to('2026-07-01');
  assert.equal(e.catch_up_cents, Math.round(done * 0.9) - done);                          // 10% of what was already recognized comes back out
  assert.equal(s.months.find((m) => m.month === '2026-07')!.catch_up_cents, e.catch_up_cents);
  assert.equal(s.months.find((m) => m.month === '2026-06')!.recognized_cents, before.months.find((m) => m.month === '2026-06')!.recognized_cents); // closed months are not restated
  assert.equal(sum(s.months.map((m) => m.recognized_cents)), 90_000_00);
  const j = draftJournal(e);
  assert.equal(sum(j.lines.map((l) => l.debit_cents)), sum(j.lines.map((l) => l.credit_cents)));
  assert.equal(j.lines[0].debit_cents, -e.catch_up_cents);
});

test('modification, added obligation: prospective, nothing already recognized changes', () => {
  const support: Pob = { id: 'sup', description: 'Priority support', distinct: true, ssp_cents: 6_000_00, pattern: 'over_time', start_on: '2026-07-01', end_on: '2026-09-30' };
  const before = schedule(100_000_00, [sub, setup], [], []), s = schedule(100_000_00, [sub, setup], [{ id: 'a', on: '2026-07-01', kind: 'add_pob', pob: support, label: 'support' }], []);
  assert.equal(s.tp_cents, 100_000_00);
  assert.equal(s.effects[0].catch_up_cents, 0);
  assert.equal(sum(s.lines.map((l) => l.allocated_cents)), 100_000_00);
  assert.equal(s.lines[1].allocated_cents, 20_000_00);                                    // setup was delivered: untouched
  assert.ok(s.lines[0].allocated_cents < 80_000_00 && s.lines[2].allocated_cents > 0);    // the subscription gives up some of its share
  assert.equal(s.recognized_to('2026-06-30'), before.recognized_to('2026-06-30'));
  assert.equal(sum(s.months.map((m) => m.recognized_cents)), 100_000_00);
  assert.deepEqual(draftJournal(s.effects[0]).lines, []);
});

test('seeded orders: every roll-forward closes, and the agent\'s perks on INV-2041 flow into SO-1042', () => {
  const db = seed(), core = makeCore(db, () => {}), v = makeRevenueViews(db, core);
  core.sweep();
  for (const o of db.sales_orders) {
    const so = v.salesOrder(o.id);
    assert.equal(so.schedule.months.at(-1)!.closing_cents, 0, o.id);
    assert.equal(so.schedule.totals.recognized_cents, so.order.tp_cents, o.id);
    assert.equal(so.pobs.totals.allocated_cents, so.order.tp_cents, o.id);
    assert.ok(contractPdf(v.contract(o.id)).subarray(0, 8).toString().startsWith('%PDF-1.4'));
  }
  assert.ok(db.invoices.every((i) => db.sales_orders.some((o) => o.id === i.sales_order_id)));
  const k = v.salesOrder('SO-1042');
  assert.deepEqual([k.order.tp_was_cents, k.order.tp_cents], [120_000_00, 110_000_00]);
  assert.deepEqual(k.changes.map((c) => c.kind), ['add_pob', 'price_change']);            // newest first
  assert.match(k.changes[1].toast, /^Updated by agent: \$10k platform credits treated as consideration payable to the customer, transaction price reduced, schedule re-allocated\.$/);
  assert.ok(k.pobs.rows.some((p) => p.added_by_agent));
  assert.equal(k.pobs.rows.find((p) => p.description.startsWith('Implementation'))!.pct_satisfied, 100);
  // Marking the invoice paid late withdraws the perks, and the contract goes back to what was signed.
  core.withdrawOffer('cnv_2041', 'off_2041_2'); core.withdrawOffer('cnv_2041', 'off_2041_3');
  const back = v.salesOrder('SO-1042');
  assert.deepEqual([back.order.tp_cents, back.changes.length, back.order.tp_was_cents], [120_000_00, 0, null]);
  const cust = v.customer('cust_kestrel');
  assert.equal(cust.header.tcv_cents, 120_000_00 + 12_400_00);
  assert.equal(cust.orders.length, 2);
});

test('construction demo data: contracts are generated from the invoices, the same way every time', async () => {
  const { perkTreatment } = await import('../server/revenue-views.ts');
  const a = seed(new Date(), 'construction'), b = seed(new Date(), 'construction');
  assert.ok(a.customers.length >= 50 && a.sales_orders.length >= a.customers.length);
  assert.deepEqual(a.sales_orders, b.sales_orders);
  assert.deepEqual(a.performance_obligations, b.performance_obligations);
  assert.ok(a.invoices.every((i) => a.sales_orders.some((o) => o.id === i.sales_order_id && o.customer_id === i.customer_id)));
  const core = makeCore(a, () => {}), v = makeRevenueViews(a, core);
  core.sweep();
  for (const o of a.sales_orders) {
    const so = v.salesOrder(o.id);
    assert.equal(so.schedule.months.at(-1)!.closing_cents, 0, o.id);
    assert.equal(so.pobs.totals.allocated_cents, so.order.tp_cents, o.id);
    assert.equal(so.summary.billed_cents, a.invoices.filter((i) => i.sales_order_id === o.id).reduce((s, i) => s + i.amount_cents, 0), o.id);
  }
  // Kestrel accepted an order credit and priority dispatch on INV-2041: both reach the contract, by the perk's name alone.
  const k = v.salesOrder(a.invoices.find((i) => i.id === 'INV-2041')!.sales_order_id!);
  assert.deepEqual(k.changes.map((c) => c.kind), ['add_pob', 'price_change']);
  assert.equal(k.order.tp_was_cents! - k.order.tp_cents, 2_500_00);
  assert.deepEqual(['$2,500 credit on the next materials order', 'Priority delivery dispatch for one quarter', 'Net-60 terms on the next three orders', 'Free delivery on the next five orders', 'A branded mug'].map((name) => perkTreatment({ name }).kind),
    ['consideration_payable', 'added_obligation', 'payment_terms', 'consideration_payable', 'none']);
  assert.equal(perkTreatment({ name: 'A branded mug', accounting: 'consideration_payable' }).kind, 'consideration_payable');
});
