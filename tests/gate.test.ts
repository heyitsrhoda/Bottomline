import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAction, type AgentAction, type GateState } from '../lib/agent/policy.ts';
import { checkSpeech, speechFacts } from '../lib/agent/speech.ts';
import { mandate, NOW2 } from './negotiation-fixtures.ts';

const st = (over: Partial<GateState> = {}): GateState => ({ verified: true, proposed: [], accepted: [], ...over });
const d = (a: AgentAction, s = st(), m = mandate()) => decideAction(a, m, s, NOW2);

test('nothing about the account before the right person is confirmed', () => {
  for (const a of [{ tool: 'get_account' }, { tool: 'list_offers' }, { tool: 'propose_offer', offerId: 'offer-1' }, { tool: 'record_promise', amountCents: 100, date: '2025-12-05' }] as AgentAction[]) {
    assert.deepEqual(d(a, st({ verified: false })).rules, ['unverified_party']);
  }
  assert.equal(d({ tool: 'confirm_right_party', name: 'this is jess' }, st({ verified: false })).decision, 'approved');
  assert.equal(d({ tool: 'confirm_right_party', name: 'I am the CEO' }, st({ verified: false })).decision, 'rejected');
});

test('offers: only from the menu, one per conversation, large payments go to the owner', () => {
  assert.equal(d({ tool: 'propose_offer', offerId: 'offer-1' }).decision, 'approved');
  assert.deepEqual(d({ tool: 'propose_offer', offerId: 'offer-99' }).rules, ['not_in_menu']);
  assert.deepEqual(d({ tool: 'propose_offer', offerId: 'offer-2' }, st({ proposed: ['offer-1'] })).rules, ['one_offer_per_invoice']);
  assert.equal(d({ tool: 'propose_offer', offerId: 'offer-1' }, st({ proposed: ['offer-1'] })).decision, 'approved');
  assert.equal(d({ tool: 'propose_offer', offerId: 'offer-1' }, st(), mandate({ autoApproveUnderCents: 1_000_00 })).decision, 'escalated');
  assert.deepEqual(d({ tool: 'propose_offer', offerId: 'offer-1' }, st(), mandate({ expiresAt: '2025-12-01T00:00:00Z' })).rules, ['mandate_expired']);
  assert.deepEqual(d({ tool: 'record_acceptance', offerId: 'offer-1' }).rules, ['not_proposed']);
  assert.equal(d({ tool: 'record_acceptance', offerId: 'offer-1' }, st({ proposed: ['offer-1'] })).decision, 'approved');
});

test('promises, disputes, callbacks and outcomes are checked', () => {
  assert.equal(d({ tool: 'record_promise', amountCents: 2_000_00, date: '2025-12-08' }).decision, 'approved');
  assert.deepEqual(d({ tool: 'record_promise', amountCents: 9_000_00, date: '2025-12-08' }).rules, ['over_balance']);
  assert.deepEqual(d({ tool: 'record_promise', amountCents: 2_000_00, date: '2025-11-01' }).rules, ['past_date']);
  assert.equal(d({ tool: 'record_promise', amountCents: 2_000_00, date: '2026-03-01' }).decision, 'escalated');
  assert.deepEqual(d({ tool: 'record_dispute', invoiceId: 'INV-0000', reason: 'x' }).rules, ['unknown_invoice']);
  assert.deepEqual(d({ tool: 'schedule_callback', when: '2025-11-30T10:00:00Z' }).rules, ['bad_time']);
  assert.equal(d({ tool: 'schedule_callback', when: '2025-12-03T15:00:00Z' }, st({ verified: false })).decision, 'approved');
  assert.deepEqual(d({ tool: 'end_conversation', outcome: 'won' }).rules, ['bad_outcome']);
  assert.equal(d({ tool: 'escalate', reason: 'wants 50% off' }).decision, 'escalated');
});

test('speech guard: only figures from the account or an approved offer may be said', () => {
  const m = mandate();
  const s = { verified: true, proposed: [] as string[], promises: [], callbacks: [] };
  const facts = speechFacts(m, s, NOW2);
  assert.deepEqual(checkSpeech('You have $4,800 outstanding on INV-1045, due Nov 30.', facts), []);
  assert.equal(checkSpeech('I can take $500 off.', facts).length, 1);
  assert.equal(checkSpeech('We can do 10% off.', facts).length, 1);
  assert.equal(checkSpeech('Pay by Dec 25 and we are good.', facts).length, 1);
  assert.equal(checkSpeech('That is 4800 dollars.', facts).length, 0);
  assert.equal(checkSpeech('Call it 4.5k dollars.', facts).length, 1);
  // The menu amount is off-limits until the gate approved proposing it.
  assert.equal(checkSpeech('Send $2,000 by Dec 7 and you get a free session.', facts).length, 2);
  assert.deepEqual(checkSpeech('Send $2,000 by Dec 7 and you get a free session.', speechFacts(m, { ...s, proposed: ['offer-1'] }, NOW2)), []);
  // Before verification nothing about the account may be said.
  assert.equal(checkSpeech('You owe $4,800.', speechFacts(m, { ...s, verified: false }, NOW2)).length, 1);
  assert.ok(checkSpeech('Otherwise we will send this to collections.', facts).includes('collections threat'));
  assert.ok(checkSpeech('We may add a late fee.', facts).includes('penalty threat'));
});
