import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OFFER_INSTRUCTION, SLOTS, buildReplyPrompt, checkDraft, draftNegotiationReply } from '../lib/agent/reply.ts';
import { chooseOffer } from '../lib/agent/offers.ts';
import { NOW, client, goodRepeat, invoice, limits } from './fixtures.ts';

const offer = chooseOffer(client, invoice(), goodRepeat(), limits(), NOW);
const base = { client, invoice: invoice(), history: goodRepeat(), limits: limits(), ownerName: 'Maya', now: NOW };
const goodModel = async () =>
  `Hi Jess, thanks for reaching out! We can't go that far, but if you pay ${SLOTS.payNow} by ${SLOTS.deadline}, we'll take ${SLOTS.percent} off your next invoice. Thanks, Maya`;

test('prompt carries the exact instruction and placeholders, never raw numbers', () => {
  const p = buildReplyPrompt({ intent: 'discount_request', clientMessage: 'Can we get 20% off?', client, invoice: invoice(), offer, ownerName: 'Maya' });
  assert.ok(p.system.includes(OFFER_INSTRUCTION));
  assert.ok(p.user.includes(SLOTS.percent) && p.user.includes(SLOTS.deadline));
  assert.ok(!p.user.includes('2%'), 'offer percent is a placeholder in the prompt');
});

test('chooseOffer runs first and code fills in percent, amount and deadline', async () => {
  const r = await draftNegotiationReply({ ...base, intent: 'discount_request', clientMessage: 'Can we get 20% off?', requestedPercent: 20, generate: goodModel });
  assert.equal(r!.offer.type, 'next_invoice_credit');
  assert.match(r!.reply, /if you pay \$4,800 by Tuesday, Dec 2 at 9:00 AM, we'll take 2% off your next invoice/);
  assert.deepEqual(r!.problems, []);
  assert.equal(r!.policy!.decision, 'needs_approval', 'client asked for 20%');
});

test('extension and payment-plan requests also get an offer', async () => {
  for (const intent of ['extension_request', 'payment_plan_request']) {
    const r = await draftNegotiationReply({ ...base, intent, clientMessage: 'Can we have more time?', generate: goodModel });
    assert.equal(r!.offer.type, 'next_invoice_credit');
  }
});

test('other intents are ignored', async () => {
  assert.equal(await draftNegotiationReply({ ...base, intent: 'invoice_not_received', clientMessage: 'Never got it', generate: goodModel }), null);
});

test('a model that writes its own numbers is caught', () => {
  const problems = checkDraft('Sure, we can do 10% off, so $4,320 by Friday.', offer);
  assert.ok(problems.some((p) => p.includes('10%')));
  assert.ok(problems.some((p) => p.includes('$4,320')));
  assert.ok(problems.some((p) => p.includes('deadline is missing')));
});

test('a blocked offer is not presented to the client', async () => {
  let seen = '';
  const inv = invoice({ adjustments: [{ kind: 'early_pay_discount', percent: 2, status: 'offered' }] });
  const r = await draftNegotiationReply({ ...base, invoice: inv, intent: 'discount_request', clientMessage: 'More off?', generate: async (p) => { seen = p.user; return 'Maya will follow up.'; } });
  assert.equal(r!.policy!.decision, 'blocked');
  assert.equal(r!.offer.type, 'none');
  assert.match(seen, /OFFER: none/);
});
