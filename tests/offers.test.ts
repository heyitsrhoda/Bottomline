import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseOffer } from '../lib/agent/offers.ts';
import { NOW, client, goodRepeat, invoice, latePayer, limits, newClient } from './fixtures.ts';

test('repeat client who pays on time gets a next-invoice credit', () => {
  const o = chooseOffer(client, invoice(), goodRepeat(), limits(), NOW);
  assert.equal(o.type, 'next_invoice_credit');
  assert.equal(o.percent, 2);
  assert.equal(o.payNowCents, 4_800_00, 'client pays the full amount now');
  assert.equal(o.deadline, '2025-12-02T14:00:00.000Z', '24 hours');
  assert.equal(o.reason, 'Repeat client, paid 3 of 4 invoices on time, no credit used yet.');
});

test('reason mentions invoices paid under 10 days late', () => {
  const h = goodRepeat();
  h.pastInvoices[2].paidDate = '2025-07-05'; // 4 days late
  assert.equal(chooseOffer(client, invoice(), h, limits(), NOW).reason,
    'Repeat client, paid 3 of 4 invoices on time, 1 more under 10 days late, no credit used yet.');
});

test('new client gets an early-pay discount on this invoice', () => {
  const o = chooseOffer(client, invoice(), newClient(), limits(), NOW);
  assert.equal(o.type, 'early_pay_discount');
  assert.equal(o.percent, 2);
  assert.equal(o.payNowCents, 4_704_00);
  assert.equal(o.deadline, '2025-12-03T14:00:00.000Z', '48 hours');
});

test('one-off client (1 past invoice) gets an early-pay discount', () => {
  const h = goodRepeat(); h.pastInvoices = h.pastInvoices.slice(0, 1);
  assert.equal(chooseOffer(client, invoice(), h, limits(), NOW).type, 'early_pay_discount');
});

test('the invoice being negotiated never counts as history', () => {
  const h = goodRepeat(); h.pastInvoices = [h.pastInvoices[0], { ...h.pastInvoices[1], invoiceId: 'INV-1045' }];
  assert.equal(chooseOffer(client, invoice(), h, limits(), NOW).type, 'early_pay_discount');
});

test('none: an offer within the last 90 days', () => {
  const o = chooseOffer(client, invoice(), goodRepeat({ lastOfferAt: '2025-10-01T00:00:00Z' }), limits(), NOW);
  assert.equal(o.type, 'none');
  assert.match(o.reason, /61 days ago/);
});

test('an offer more than 90 days ago does not block', () => {
  assert.equal(chooseOffer(client, invoice(), goodRepeat({ lastOfferAt: '2025-08-01T00:00:00Z' }), limits(), NOW).type, 'next_invoice_credit');
});

test('none: limits disabled', () => {
  const l = limits(); l.nextInvoiceCredit.enabled = false; l.earlyPayDiscount.enabled = false;
  assert.equal(chooseOffer(client, invoice(), goodRepeat(), l, NOW).type, 'none');
});

test('none: repeat client who already received a credit', () => {
  assert.equal(chooseOffer(client, invoice(), goodRepeat({ creditsReceived: 1 }), limits(), NOW).type, 'none');
});

test('none: repeat client who mostly pays 10+ days late', () => {
  const o = chooseOffer(client, invoice(), latePayer(), limits(), NOW);
  assert.equal(o.type, 'none');
  assert.equal(o.reason, 'Repeat client, but only 1 of 3 invoices were paid on time or under 10 days late.');
});
