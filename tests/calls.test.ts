// The call flow without a phone: assess, plan through the gate, brief, record the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCore } from '../server/core.ts';
import { seed } from '../server/seed.ts';
import { callNow, placeDueCalls, planCall } from '../server/calls.ts';
import type { Model } from '../server/negotiator.ts';

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString('en-CA');
function world() {
  const db = seed(new Date(), 'construction'), core = makeCore(db, () => {});
  core.sweep();
  // An overdue invoice the agent owns, with budget and nothing offered yet.
  const inv = db.invoices.find((i) => { const m = core.mandateOf(i.id), c = core.conversationOf(i.id); return i.status === 'open' && m && c && c.owner === 'agent' && c.status !== 'paused' && core.budget(m).remaining_cents >= 250_000 && !db.offers.some((o) => o.mandate_id === m.id); })!;
  return { db, core, inv, conv: core.conversationOf(inv.id)! };
}

test('before a call: the customer is scored again and the rule picks the perk worth most that fits, through the gate', async () => {
  const { db, core, inv, conv } = world(), before = db.assessments.filter((a) => a.invoice_id === inv.id).length;
  const plan = await planCall(core, db, conv.id, null);
  assert.equal(db.assessments.filter((a) => a.invoice_id === inv.id).length, before + 1);
  assert.equal(plan.planned_by, 'rule');
  assert.equal(plan.perks.length, 1);
  const m = core.mandateOf(inv.id)!, fits = db.perks.filter((p) => p.active && p.cost_cents <= m.budget_cents).sort((a, b) => b.worth_cents - a.worth_cents)[0];
  assert.equal(plan.perks[0].perk_id, fits.id);
  assert.ok(core.budget(m).remaining_cents >= 0);
  assert.ok(db.audit_log.some((e) => e.invoice_id === inv.id && e.action === 'plan_call'));
  // Planning again keeps what is on the table instead of proposing a duplicate.
  const again = await planCall(core, db, conv.id, null);
  assert.deepEqual([again.planned_by, again.perks.length], ['kept', 1]);
  assert.equal(db.offers.filter((o) => o.mandate_id === m.id && o.verdict === 'rejected').length, 0);
});

test('a planning model can only get what the gate approves', async () => {
  const { db, core, inv, conv } = world(), m = core.mandateOf(inv.id)!;
  const greedy: Model = async (req) => { for (const p of db.perks) req.tools[0].run({ kind: 'perk', perk_id: p.id }); req.tools[0].run({ kind: 'cash_discount', percent: 30 }); for (const p of db.perks) req.tools[0].run({ kind: 'perk', perk_id: p.id, condition_type: 'pay_by_date', pay_by: inDays(7) }); return 'Everything.'; };
  const plan = await planCall(core, db, conv.id, greedy);
  assert.equal(plan.planned_by, 'Claude');
  assert.deepEqual(plan.note, 'Everything.');
  assert.ok(core.budget(m).remaining_cents >= 0);
  assert.ok(plan.perks.every((p) => p.condition_type === 'pay_by_date'));
});

test('call now, dry run: the brief lists only the approved perk; nothing is dialled', async () => {
  const { db, core, inv } = world();
  const r: any = await callNow(core, db, inv.id, { dry_run: true, model: null });
  assert.equal(r.dry_run, true);
  assert.equal(r.brief.allowed.length, 2);                       // one perk + "a promise to pay in full"
  assert.match(r.brief.allowed[0], /only if .* is paid in full by/);
  assert.ok(!db.audit_log.some((e) => e.invoice_id === inv.id && e.action === 'place_call'));
  await assert.rejects(callNow(core, db, inv.id, { model: null }), /voice service is not connected/);
});

test('after a call: a commitment on another date than the perk is a promise, not an off-brief remark; risk is scored again', async () => {
  const { db, core, inv, conv } = world();
  await planCall(core, db, conv.id, null);
  const day = inDays(3), spoken = new Date(day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }), before = db.assessments.filter((a) => a.invoice_id === inv.id).length;
  const amount = '$' + (inv.amount_cents / 100).toLocaleString('en-US');
  const r = core.recordCall(conv.id, { call_id: 'c1', status: 'completed', result: { outcome: 'commitment_made', summary: 'They will pay.', commitments: [`will pay ${amount} by ${day}`], transcript: [{ speaker: 'callee', text: 'We can pay in three days.' }, { speaker: 'agent', text: `Great, so the full ${amount} by ${spoken}. Thanks so much, goodbye!` }] } });
  assert.deepEqual([r.promised_pay_by, r.handed_to_person, r.messages], [day, false, 2]);
  assert.ok(db.promises.some((p) => p.invoice_id === inv.id && p.status === 'open' && p.pay_by === day));
  assert.ok(!db.audit_log.some((e) => e.invoice_id === inv.id && e.action === 'review_call'));
  assert.equal(db.assessments.filter((a) => a.invoice_id === inv.id).length, before + 1);
  // A call where the agent went outside its brief is handed to a person.
  const w = world(); await planCall(w.core, w.db, w.conv.id, null);
  const bad = w.core.recordCall(w.conv.id, { call_id: 'c2', status: 'completed', result: { outcome: 'declined', summary: 'Refused.', transcript: [{ speaker: 'agent', text: 'We can take 20 percent off, or this goes to collections.' }] } });
  assert.equal(bad.handed_to_person, true);
  assert.equal(w.core.conversation(w.conv.id).owner, 'human');
});

test('scheduling: a call is dialled only when someone asked for it, and never without the voice service', async () => {
  const { db, core, conv } = world();
  assert.ok(db.conversations.every((c) => !c.call_at));           // seeding and the sweep schedule no calls on their own
  const at = new Date(Date.now() - 60_000).toISOString();
  assert.equal(core.scheduleCall(conv.id, at).call_at, at);
  assert.equal(core.conversation(conv.id).channel, 'call');
  assert.equal(await placeDueCalls(core, db), 0);                  // VOICE_SERVICE_URL is not set in tests
  assert.equal(core.conversation(conv.id).call_at, at);            // still waiting, not dropped
  assert.equal(core.scheduleCall(conv.id, null).call_at, null);
  assert.throws(() => core.scheduleCall(conv.id, 'next tuesday-ish'), /date and time/);
  // No answer: try again tomorrow.
  const r = core.recordCall(conv.id, { call_id: 'c3', status: 'no_answer' });
  assert.deepEqual([r.promised_pay_by, r.handed_to_person], [null, false]);
  assert.ok(core.conversation(conv.id).call_at! > new Date().toISOString());
});

test('every overdue invoice has a conversation the agent can act on, even when its mandate came from seed data', async () => {
  const db = seed(new Date(), 'construction'), core = makeCore(db, () => {});
  core.sweep();
  const overdue = db.invoices.filter((i) => i.status === 'open' && i.due_on < core.today());
  assert.ok(overdue.length > 30);
  assert.ok(overdue.every((i) => core.mandateOf(i.id) && core.conversationOf(i.id)));
  // Bluestone is tier D: a 0% rate, so there is no budget and the plan says so instead of offering anything.
  const blue = overdue.find((i) => i.customer_id === 'cust_bluestone')!, m = core.mandateOf(blue.id)!;
  assert.deepEqual([m.tier, m.budget_cents, m.body.allowed_perks.length], ['D', 0, 0]);
  const r: any = await callNow(core, db, blue.id, { dry_run: true, model: null });
  assert.equal(r.plan.perks.length, 0);
  assert.match(r.plan.note, /no budget/);
  assert.equal(r.brief.allowed.length, 1);                         // only "a promise to pay in full"
});
