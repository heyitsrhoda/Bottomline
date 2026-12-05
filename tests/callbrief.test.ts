import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCallBrief, commitmentDate, type CallBriefInput } from '../lib/callbrief.ts';
import { makeCore, ymd } from '../server/core.ts';
import { seed } from '../server/seed.ts';

const TODAY = '2026-12-05'; // a Saturday
const input = (over: Partial<CallBriefInput> = {}): CallBriefInput => ({
  business: 'Halden Supply Co.', today: TODAY,
  customer: { name: 'Kestrel Robotics', contact_name: 'Priya Raman' },
  invoice: { id: 'INV-2041', amount_cents: 40_000_00, due_on: '2026-11-14', overdue_days: 21 },
  offers: [{ name: '$10k platform credits', worth_cents: 10_000_00, condition_type: 'pay_by_date', pay_by: '2026-12-11' }],
  promise: null, banned: ['cash_discount', 'write_off'], ...over,
});

test('call brief: facts, approved perks with their condition, and limits', () => {
  const b = buildCallBrief(input());
  assert.equal(b.business_name, 'Halden Supply Co.');
  assert.equal(b.callee_name, 'Priya Raman');
  assert.equal(b.reason, 'invoice INV-2041');
  assert.ok(b.facts.some((f) => f.includes('INV-2041 for $40,000 was due on Saturday, November 14 and is 21 days overdue')));
  assert.equal(b.facts.length, 2); // today and the invoice: the customer's history stays with the agent that picks the perk
  assert.ok(b.facts.some((f) => f.startsWith('Today is Saturday, December 5, 2026')));
  assert.equal(b.allowed.length, 2);
  assert.match(b.allowed[0], /\$10k platform credits, free of charge \(worth \$10,000 to them\), only if INV-2041 is paid in full by Friday, December 11/);
  assert.match(b.objective, /will pay \$40,000 by YYYY-MM-DD/);
  assert.ok(b.forbidden.some((f) => f.includes('Do not reduce the amount owed')));
  assert.ok(b.forbidden.some((f) => f.includes('payment plan')));
  // The brief never talks about price cuts or percentages, and fits the voice service's limits.
  const all = JSON.stringify(b);
  assert.doesNotMatch(all, /discount|%/i);
  assert.ok(b.objective.length <= 1000 && b.voicemail_message.length <= 600 && [...b.facts, ...b.allowed, ...b.forbidden].every((x) => x.length <= 500));
});

test('call brief: nothing approved means nothing may be offered', () => {
  const b = buildCallBrief(input({ offers: [], promise: { amount_cents: 40_000_00, pay_by: '2026-12-01' }, customer: { name: 'Kestrel Robotics', contact_name: null } }));
  assert.deepEqual(b.allowed, ['Accepting a promise to pay the full $40,000 on a specific date.']);
  assert.ok(b.forbidden.some((f) => f.includes('Nothing is pre-approved for this call')));
  assert.ok(b.facts.some((f) => f.includes('earlier promised to pay $40,000 by Tuesday, December 1')));
  assert.equal(b.callee_name, null);
  assert.match(b.voicemail_message, /^Hi, this is Ava/);
  const autopay = buildCallBrief(input({ offers: [{ name: 'Priority support', worth_cents: 6_000_00, condition_type: 'autopay', pay_by: null }] }));
  assert.match(autopay.allowed[0], /only if Kestrel Robotics sets up autopay/);
});

test('commitment date: read from what the voice agent reported', () => {
  assert.equal(commitmentDate(['will pay $40,000 by 2026-12-11'], TODAY), '2026-12-11');
  assert.equal(commitmentDate(['Will pay in full by Friday'], TODAY), '2026-12-11');
  assert.equal(commitmentDate(['pays on Dec 9th'], TODAY), '2026-12-09');
  assert.equal(commitmentDate(['will pay January 5'], TODAY), '2027-01-05');
  assert.equal(commitmentDate(['will pay tomorrow'], TODAY), '2026-12-06');
  assert.equal(commitmentDate(['said Saturday works'], TODAY), '2026-12-12'); // the next Saturday, not today
  assert.equal(commitmentDate(['will pay soon', 'no date given'], TODAY), null);
  assert.equal(commitmentDate(['will pay by 2026-11-01'], TODAY), null); // in the past
});

const fresh = () => { const db = seed(); return { db, core: makeCore(db, () => {}) }; };

test('hand-off: the brief lists only what the gate approved for this invoice', () => {
  const { db, core } = fresh(), c = core.conversationOf('INV-2052')!;
  assert.deepEqual(core.callBrief(c.id).allowed.length, 1); // nothing proposed yet: only "accept a promise"
  const payBy = ymd(new Date(Date.now() + 6 * 86_400_000));
  assert.equal(core.propose(c.id, { kind: 'cash_discount', percent: 10 }).verdict, 'rejected');
  assert.equal(core.propose(c.id, { kind: 'perk', perk_id: 'platform_credits', condition_type: 'pay_by_date', pay_by: payBy }).verdict, 'approved');
  const b = core.callBrief(c.id);
  assert.equal(b.allowed.length, 2);
  assert.match(b.allowed[0], /^\$10k platform credits, free of charge/);
  assert.doesNotMatch(JSON.stringify(b), /discount/i);
  // The account block the perk-picking agent reads.
  const acc = core.account('cust_kestrel', 'INV-2041');
  assert.ok(acc.customer_since && acc.registered_at);
  assert.equal(acc.overdue_total_cents, 40_000_00);
  assert.equal(acc.payment_history.paid_count, acc.payment_history.invoices.length);
  assert.ok(acc.assessment && acc.assessment.tier === 'A');
  assert.ok(db.offers.length > 0);
});

test('call result: a clear promise is recorded, the transcript is stored', () => {
  const { db, core } = fresh(), c = core.conversationOf('INV-2052')!, payBy = ymd(new Date(Date.now() + 6 * 86_400_000));
  core.propose(c.id, { kind: 'perk', perk_id: 'platform_credits', condition_type: 'pay_by_date', pay_by: payBy });
  const before = db.messages.length;
  const r = core.recordCall(c.id, { call_id: 'abc', status: 'completed', result: { outcome: 'commitment_made', summary: 'Agreed to pay in full.', commitments: [`will pay $62,300 by ${payBy}`], follow_up: [], duration_s: 71.4,
    transcript: [{ speaker: 'agent', text: 'Hi, this is Ava, an AI assistant from Halden Supply Co.' }, { speaker: 'callee', text: 'Sure, we can pay next week.' }] } });
  assert.deepEqual(r, { outcome: 'commitment_made', promised_pay_by: payBy, handed_to_person: false, messages: 2 });
  assert.equal(db.messages.length, before + 2);
  const promise = db.promises.find((p) => p.invoice_id === 'INV-2052' && p.status === 'open')!;
  assert.equal(promise.amount_cents, 62_300_00);
  assert.equal(db.offers.find((o) => o.conversation_id === c.id && o.perk_id === 'platform_credits')!.status, 'committed');
  assert.ok(db.audit_log.some((e) => e.action === 'call' && e.result === 'commitment_made'));
});

test('call result: no clear date, a follow-up or off-brief speech goes to a person', () => {
  let { db, core } = fresh(), c = core.conversationOf('INV-2052')!;
  let r = core.recordCall(c.id, { call_id: 'a', status: 'completed', result: { outcome: 'commitment_made', summary: 'Will pay soon.', commitments: ['will pay soon'], transcript: [] } });
  assert.equal(r.handed_to_person, true);
  assert.equal(r.promised_pay_by, null);
  assert.equal(c.owner, 'human');
  assert.ok(db.approvals.some((a) => a.status === 'open' && /no clear date/.test(a.ask ?? '')));

  ({ db, core } = fresh()); c = core.conversationOf('INV-2052')!;
  r = core.recordCall(c.id, { call_id: 'b', status: 'completed', result: { outcome: 'needs_follow_up', summary: 'Asked for the invoice again.', follow_up: ['Resend the invoice PDF'],
    transcript: [{ speaker: 'agent', text: 'We can take 15% off if you pay today.' }] } });
  assert.equal(r.handed_to_person, true);
  assert.ok(db.audit_log.some((e) => e.action === 'review_call' && e.result === 'rejected'));
  assert.ok(db.approvals.some((a) => /Resend the invoice PDF/.test(a.ask ?? '') && /outside its brief/.test(a.ask ?? '')));

  ({ db, core } = fresh()); c = core.conversationOf('INV-2052')!;
  r = core.recordCall(c.id, { call_id: 'c', status: 'no_answer', result: { outcome: 'not_picked_up', summary: 'Nobody answered.', transcript: [] } });
  assert.equal(r.handed_to_person, false);
  assert.equal(c.owner, 'agent');
  assert.ok(c.next_action_at); // try again tomorrow
});
