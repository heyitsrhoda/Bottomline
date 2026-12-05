import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCredit, newCredit, settleCredit } from '../lib/agent/credits.ts';
import { chooseOffer } from '../lib/agent/offers.ts';
import { loadClientHistory } from '../lib/agent/history.ts';
import { NOW, client, goodRepeat, invoice, limits } from './fixtures.ts';

const offer = chooseOffer(client, invoice(), goodRepeat(), limits(), NOW);
const offered = newCredit(offer, invoice(), NOW);

test('a credit starts as offered', () => {
  assert.equal(offered.status, 'offered');
  assert.equal(offered.percent, 2);
  assert.equal(offered.sourceInvoiceId, 'INV-1045');
});

test('earned when paid in full by the deadline', () => {
  const r = settleCredit(offered, { amountCents: 4_800_00, paidTotalCents: 4_800_00, paidAt: '2025-12-02T10:00:00Z' });
  assert.equal(r.credit.status, 'earned');
});

test('not earned when paid late or only partly', () => {
  assert.equal(settleCredit(offered, { amountCents: 4_800_00, paidTotalCents: 4_800_00, paidAt: '2025-12-03T10:00:00Z' }).earned, false);
  assert.equal(settleCredit(offered, { amountCents: 4_800_00, paidTotalCents: 2_400_00, paidAt: '2025-12-01T15:00:00Z' }).earned, false);
});

test('applied to the next invoice, amount computed in code', () => {
  const earned = settleCredit(offered, { amountCents: 4_800_00, paidTotalCents: 4_800_00, paidAt: '2025-12-02T10:00:00Z' }).credit;
  const r = applyCredit(earned, invoice({ id: 'INV-1102', amountCents: 6_000_00 }), NOW);
  assert.equal(r.discountCents, 120_00);
  assert.equal(r.newAmountCents, 5_880_00);
  assert.equal(r.credit.status, 'applied');
  assert.throws(() => applyCredit(offered, invoice({ id: 'INV-1102' })), /Only an earned credit/);
  assert.throws(() => applyCredit(earned, invoice()), /next invoice/);
  assert.throws(() => applyCredit(earned, invoice({ id: 'X', adjustments: [{ kind: 'early_pay_discount', percent: 2, status: 'offered' }] })), /never combined/);
});

test('history comes from Cognee when wired in, otherwise MongoDB', async () => {
  const memory = { getClientHistory: async () => ({ clientId: 'c-oak', pastInvoices: [], creditsReceived: 0, lastOfferAt: null }) };
  assert.equal((await loadClientHistory({ clientId: 'c-oak', memory })).source, 'cognee');

  const data: Record<string, any[]> = {
    invoices: [{ id: 'A', clientId: 'c-oak', amountCents: 100, dueDate: '2025-01-01', status: 'paid' }, { id: 'INV-1045', clientId: 'c-oak', amountCents: 4_800_00, dueDate: '2025-11-30', status: 'open' }],
    payments: [{ clientId: 'c-oak', invoiceId: 'A', amountCents: 100, paidAt: '2025-01-03' }],
    credits: [], offers: [{ clientId: 'c-oak', createdAt: '2025-06-01' }],
  };
  const db = { collection: (n: string) => ({ find: () => ({ toArray: async () => data[n] }) }) };
  const h = await loadClientHistory({ clientId: 'c-oak', excludeInvoiceId: 'INV-1045', memory: { getClientHistory: async () => null }, db });
  assert.equal(h.source, 'mongo');
  assert.deepEqual(h.pastInvoices.map((p) => p.paidDate), ['2025-01-03']);
  assert.equal(h.lastOfferAt, '2025-06-01');
});
