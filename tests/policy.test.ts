import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../lib/agent/policy.ts';
import { NOW, client, goodRepeat, invoice, limits, newClient } from './fixtures.ts';

const ctx = (over: Record<string, unknown> = {}) => ({ client, invoice: invoice(), history: goodRepeat(), now: NOW, ...over }) as any;
const credit = (percent: number, requestedPercent?: number) => ({ kind: 'next_invoice_credit' as const, percent, requestedPercent });

test('auto: credit at the limit, repeat client, first credit, invoice under $25,000', () => {
  const r = decide(credit(2), ctx(), limits());
  assert.equal(r.decision, 'auto');
  assert.deepEqual(r.rules, ['within_limits']);
  assert.equal(r.suggestedReply, undefined);
});

test('needs_approval: credit over maxPercent, with an in-limit counteroffer', () => {
  const r = decide(credit(5), ctx(), limits());
  assert.equal(r.decision, 'needs_approval');
  assert.ok(r.rules.includes('over_limit'));
  assert.equal(r.counteroffer?.percent, 2);
  assert.match(r.suggestedReply!, /2% off your next invoice/);
});

test('needs_approval: second credit for the same client', () => {
  const r = decide(credit(2), ctx({ history: goodRepeat({ creditsReceived: 1 }) }), limits());
  assert.equal(r.decision, 'needs_approval');
  assert.deepEqual(r.rules, ['second_credit']);
  assert.ok(r.suggestedReply);
});

test('needs_approval: client asked for 20%, suggested reply declines and counteroffers 2%', () => {
  const r = decide(credit(2, 20), ctx(), limits());
  assert.equal(r.decision, 'needs_approval');
  assert.deepEqual(r.rules, ['client_asked_above_limit']);
  assert.match(r.suggestedReply!, /We can't do 20% on INV-1045/);
  assert.match(r.suggestedReply!, /pay the full \$4,800 by .* we'll take 2% off your next invoice/);
});

test('needs_approval: any credit on a disputed invoice', () => {
  const r = decide(credit(1), ctx({ invoice: invoice({ disputed: true }) }), limits());
  assert.equal(r.decision, 'needs_approval');
  assert.ok(r.rules.includes('disputed_invoice'));
});

test('blocked: never combine a credit and a discount on the same invoice', () => {
  const inv = invoice({ adjustments: [{ kind: 'early_pay_discount', percent: 2, status: 'offered' }] });
  const r = decide(credit(2), ctx({ invoice: inv }), limits());
  assert.equal(r.decision, 'blocked');
  assert.deepEqual(r.rules, ['no_stacking']);
  assert.equal(r.suggestedReply, undefined);
});

test('blocked: a discount on an invoice that already carries a credit', () => {
  const inv = invoice({ adjustments: [{ kind: 'next_invoice_credit', percent: 2, status: 'accepted' }] });
  assert.equal(decide({ kind: 'early_pay_discount', percent: 2 }, ctx({ invoice: inv }), limits()).decision, 'blocked');
});

test('blocked wins over every other rule', () => {
  const inv = invoice({ disputed: true, adjustments: [{ kind: 'early_pay_discount', percent: 2, status: 'applied' }] });
  assert.equal(decide(credit(10, 20), ctx({ invoice: inv }), limits()).decision, 'blocked');
});

test('needs_approval: invoice of $25,000 or more', () => {
  const r = decide(credit(2), ctx({ invoice: invoice({ amountCents: 25_000_00 }) }), limits());
  assert.deepEqual(r.rules, ['large_invoice']);
});

test('needs_approval: credit for a client who is not a repeat client', () => {
  assert.deepEqual(decide(credit(2), ctx({ history: newClient() }), limits()).rules, ['not_repeat_client']);
});

test('auto: early-pay discount within limits', () => {
  assert.equal(decide({ kind: 'early_pay_discount', percent: 2 }, ctx({ history: newClient() }), limits()).decision, 'auto');
});
