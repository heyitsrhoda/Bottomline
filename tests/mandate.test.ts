import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../lib/agent/assessor.ts';
import { buildMandate, perkOpenTo, type MandateInput } from '../lib/agent/mandate.ts';
import { classifyNews } from '../lib/agent/news.ts';
import type { MandateInvoice, Perk } from '../lib/agent/types.ts';
import { NOW, goodRepeat, latePayer, limits, newClient } from './fixtures.ts';

const perk = (over: Partial<Perk> = {}): Perk => ({ id: 'p1', name: 'Free brand refresh session', sayAs: 'a free one-hour brand refresh session', costCents: 100_00, minPayCents: 0, minPayPercentOfDebt: 0, tiers: ['watch'], maxPerClient: 1, active: true, ...over });
const inv = (over: Partial<MandateInvoice> = {}): MandateInvoice => ({ id: 'INV-1', balanceCents: 10_000_00, amountCents: 10_000_00, dueDate: '2025-11-20', daysOverdue: 11, disputed: false, ...over });
const input = (over: Partial<MandateInput> = {}): MandateInput => {
  const history = over.history ?? goodRepeat();
  return { client: { id: 'c', name: 'Oakline Fitness', contacts: ['Jess Alvarez'] }, invoices: [inv()], history, assessment: assess(history, NOW), perks: [perk()], perksEarned: {}, activeOffers: [], limits: limits(), now: NOW, ...over };
};

test('assessor: tiers follow payment history', () => {
  assert.equal(assess(goodRepeat(), NOW).tier, 'standard'); // 3 on time, 1 paid 20 days late
  assert.equal(assess(newClient(), NOW).tier, 'new');
  assert.equal(assess(latePayer(), NOW).tier, 'watch');
  const perfect = goodRepeat({ pastInvoices: goodRepeat().pastInvoices.map((p) => ({ ...p, paidDate: p.dueDate })) });
  assert.deepEqual([assess(perfect, NOW).tier, assess(perfect, NOW).risk], ['preferred', 'low']);
});

test('assessor: cited bad news raises risk one step; good news never lowers it', () => {
  const perfect = goodRepeat({ pastInvoices: goodRepeat().pastInvoices.map((p) => ({ ...p, paidDate: p.dueDate })) });
  const bad = classifyNews([{ title: 'Oakline Fitness announces layoffs', url: 'https://news.example/a' }, { title: 'Unrelated gym files for bankruptcy', url: 'https://news.example/b' }], 'Oakline Fitness', NOW);
  assert.deepEqual(bad.map((s) => [s.kind, s.label, s.url]), [['negative', 'layoffs', 'https://news.example/a']]);
  const a = assess(perfect, NOW, bad);
  assert.equal(a.risk, 'medium');
  assert.match(a.reasons.join(' '), /https:\/\/news\.example\/a/);
  const good = classifyNews([{ title: 'Oakline Fitness opens a new location downtown', url: 'https://news.example/c' }], 'Oakline Fitness', NOW);
  assert.equal(good[0].kind, 'positive');
  assert.equal(assess(latePayer(), NOW, good).risk, 'high');
});

test('menu: a perk needs a payment big enough to keep its cost within the budget percent', () => {
  // 3% budget, standard tier: a $100 perk needs at least $3,333.34, rounded up to $3,350.
  const m = buildMandate(input());
  assert.equal(m.menu.length, 1);
  assert.equal(m.menu[0].payCents, 3_350_00);
  assert.ok(m.menu[0].costCents <= (m.menu[0].payCents * 3) / 100);
  assert.equal(m.budgetCents, 300_00);
});

test('menu: perk thresholds (minimum payment, share of debt) are respected', () => {
  assert.equal(buildMandate(input({ perks: [perk({ minPayCents: 5_000_00 })] })).menu[0].payCents, 5_000_00);
  assert.equal(buildMandate(input({ perks: [perk({ minPayPercentOfDebt: 100 })] })).menu[0].payCents, 10_000_00);
  const tooBig = buildMandate(input({ perks: [perk({ costCents: 400_00 })] })); // would need $13,334 of a $10,000 debt
  assert.equal(tooBig.menu.length, 0);
  assert.match(tooBig.notes.join(' '), /more than the \$10,000 owed/);
});

test('menu: tier, per-client maximum, cooldown, disputes, open offers and the off switch', () => {
  assert.equal(buildMandate(input({ perks: [perk({ tiers: ['preferred'] })] })).menu.length, 0);
  assert.equal(buildMandate(input({ perksEarned: { p1: 1 } })).menu.length, 0);
  assert.equal(buildMandate(input({ history: goodRepeat({ lastOfferAt: '2025-11-01T00:00:00Z' }) })).menu.length, 0);
  assert.equal(buildMandate(input({ invoices: [inv({ disputed: true })] })).menu.length, 0);
  const open = buildMandate(input({ activeOffers: [{ id: 'o', kind: 'early_pay_discount', label: '2% off', payCents: 9_800_00, percent: 2, deadline: '2025-12-03T00:00:00Z', invoiceIds: ['INV-1'] }] }));
  assert.equal(open.menu.length, 0);
  assert.match(open.notes.join(' '), /One offer per invoice/);
  const off = limits(); off.perks.enabled = false;
  assert.equal(buildMandate(input({ limits: off })).menu.length, 0);
  assert.equal(buildMandate(input({ perks: [perk({ active: false })] })).menu.length, 0);
});

test('menu: only undisputed invoices are offered on', () => {
  const m = buildMandate(input({ invoices: [inv(), inv({ id: 'INV-2', disputed: true, balanceCents: 5_000_00 })] }));
  assert.deepEqual(m.menu[0].invoiceIds, ['INV-1']);
  assert.equal(m.totalDueCents, 15_000_00);
  assert.equal(m.offerableDueCents, 10_000_00);
});

test('paying on time never costs a client: a better tier never gets a worse menu', () => {
  assert.ok(perkOpenTo(perk({ tiers: ['watch'] }), 'preferred'));
  assert.ok(!perkOpenTo(perk({ tiers: ['preferred'] }), 'watch'));
  const perks = [perk({ id: 'small', costCents: 60_00 }), perk({ id: 'big', name: 'Big', costCents: 250_00, tiers: ['standard'] })];
  const perfect = goodRepeat({ pastInvoices: goodRepeat().pastInvoices.map((p) => ({ ...p, paidDate: p.dueDate })) });
  const best = (h: ReturnType<typeof goodRepeat>) => { const m = buildMandate(input({ history: h, assessment: assess(h, NOW), perks })); return { top: Math.max(0, ...m.menu.map((i) => i.costCents)), cheapest: Math.min(...m.menu.map((i) => i.payCents)) }; };
  const good = best(perfect), late = best(latePayer());
  assert.ok(good.top >= late.top, 'the on-time payer can reach at least as valuable a perk');
  assert.ok(good.cheapest <= late.cheapest, 'and never has to pay more for the same perk');
});
