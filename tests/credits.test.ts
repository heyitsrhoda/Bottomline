import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCredit, newCredit, settleCredit } from '../lib/agent/credits.ts';
import { chooseOffer } from '../lib/agent/offers.ts';
import { buildClientHistory } from '../lib/agent/history.ts';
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

test('history is built from invoices, payments and offers; open invoices under negotiation are left out', () => {
  const invoices = [
    { id: 'A', clientId: 'c-oak', amountCents: 100, dueDate: '2025-01-01', status: 'paid' as const },
    { id: 'INV-1045', clientId: 'c-oak', amountCents: 4_800_00, dueDate: '2025-11-30', status: 'open' as const },
    { id: 'Z', clientId: 'other', amountCents: 5, dueDate: '2025-01-01', status: 'paid' as const },
  ];
  const payments = [{ invoiceId: 'A', receivedOn: '2025-01-03' }];
  const offers = [
    { clientId: 'c-oak', kind: 'early_pay_discount', status: 'expired', createdAt: '2025-06-01' },
    { clientId: 'c-oak', kind: 'perk', status: 'proposed', createdAt: '2025-11-01' }, // never reached the client
  ];
  const h = buildClientHistory('c-oak', invoices, payments, offers, ['INV-1045']);
  assert.equal(h.source, 'mongo');
  assert.deepEqual(h.pastInvoices.map((x) => [x.invoiceId, x.paidDate]), [['A', '2025-01-03']]);
  assert.equal(h.lastOfferAt, '2025-06-01');
  assert.equal(h.creditsReceived, 0);
});
