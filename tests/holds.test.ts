// Pause and take-over hold the agent; a moved promise is not a broken one; one question makes one approval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCore, ymd } from '../server/core.ts';
import { seed } from '../server/seed.ts';

const fresh = () => { const db = seed(); return { db, core: makeCore(db, () => {}) }; };
const inDays = (n: number) => ymd(new Date(Date.now() + n * 86_400_000));
const perk = (pay_by: string) => ({ kind: 'perk', perk_id: 'platform_credits', condition_type: 'pay_by_date', pay_by });

test('pause: the agent can neither act nor write until a person resumes it', () => {
  const { db, core } = fresh(), c = core.conversationOf('INV-2052')!;
  core.setPaused(c.id, true);
  const offers = db.offers.length;
  const r = core.act(c.id, 'propose_offer', perk(inDays(6))) as any;
  assert.equal(r.verdict, 'rejected');
  assert.equal(r.held, true);
  assert.equal(db.offers.length, offers); // nothing was put on the table
  assert.equal((core.act(c.id, 'record_promise', { amount_cents: 62_300_00, pay_by: inDays(6) }) as any).held, true);
  assert.throws(() => core.addMessage(c.id, 'agent', 'When can we expect payment?'), /paused/);
  assert.ok(db.audit_log.some((e) => e.source === 'gate' && e.result === 'rejected' && e.reason === 'Agent paused'));
  // The customer and a person can still write.
  assert.equal(core.addMessage(c.id, 'customer', 'Hello?').ok, true);
  assert.equal(core.addMessage(c.id, 'human', 'I will look into it.').ok, true);
  core.setPaused(c.id, false);
  assert.equal((core.act(c.id, 'propose_offer', perk(inDays(6))) as any).verdict, 'approved');
});

test('take over: the agent is held, and gets it back when the person hands it back', () => {
  const { core } = fresh(), c = core.conversationOf('INV-2052')!;
  core.takeOver(c.id);
  assert.equal((core.act(c.id, 'propose_offer', perk(inDays(6))) as any).held, true);
  assert.throws(() => core.addMessage(c.id, 'agent', 'When can we expect payment?'), /A person owns this conversation/);
  core.takeOver(c.id, true);
  assert.equal((core.act(c.id, 'propose_offer', perk(inDays(6))) as any).verdict, 'approved');
  assert.equal(core.addMessage(c.id, 'agent', 'When can we expect payment?').ok, true);
});

test('hand-off: after escalating, the agent may say so once and then stays quiet', () => {
  const { core } = fresh(), c = core.conversationOf('INV-2052')!;
  core.addMessage(c.id, 'customer', 'Write half of it off.');
  const no = core.act(c.id, 'propose_offer', { kind: 'write_off' }) as any;
  core.act(c.id, 'escalate', { offer_id: no.offer_id });
  assert.equal(c.owner, 'human');
  assert.equal(core.addMessage(c.id, 'agent', 'I can’t decide that myself, so a colleague will reply here.').ok, true);
  assert.throws(() => core.addMessage(c.id, 'agent', 'One more thing.'), /A person owns this conversation/);
  assert.equal((core.act(c.id, 'propose_offer', perk(inDays(6))) as any).held, true);
});

test('promise: a new date moves the open promise; it is not counted as broken', () => {
  const { db, core } = fresh(), c = core.conversationOf('INV-2052')!;
  const brokenBefore = core.account('cust_brightline', 'INV-2052').promises.broken;
  const first = core.recordPromise(c.id, { amount_cents: 62_300_00, pay_by: inDays(3) });
  const again = core.recordPromise(c.id, { amount_cents: 62_300_00, pay_by: inDays(3) }) as any;
  assert.equal(again.unchanged, true);
  const moved = core.recordPromise(c.id, { amount_cents: 62_300_00, pay_by: inDays(8) }) as any;
  assert.equal(moved.promise_id, first.promise_id);
  assert.deepEqual(moved.moved_from, { amount_cents: 62_300_00, pay_by: inDays(3) });
  const mine = db.promises.filter((p) => p.invoice_id === 'INV-2052' && p.status === 'open');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].pay_by, inDays(8));
  assert.equal(core.account('cust_brightline', 'INV-2052').promises.broken, brokenBefore);
  const logged = db.audit_log.filter((e) => e.invoice_id === 'INV-2052' && e.action === 'record_promise');
  assert.equal(logged.length, 2); // the promise and the move; the identical repeat logs nothing
  assert.match(logged[1].reason ?? '', /moved from/);
});

test('escalation: the same question is put to a person once', () => {
  const { db, core } = fresh(), c = core.conversationOf('INV-2052')!;
  const open = () => db.approvals.filter((a) => a.status === 'open' && a.mandate_id === core.mandateOf('INV-2052')!.id);
  const a = core.escalate(c.id, { ask: 'Customer wants net-90 terms.' }) as any;
  const b = core.escalate(c.id, { ask: 'Customer wants net-90 terms.' }) as any;
  const d = core.escalate(c.id, { ask: 'Also asked for a new contact person.' }) as any;
  assert.equal(b.approval_id, a.approval_id);
  assert.equal(b.existing, true);
  assert.equal(d.approval_id, a.approval_id);
  assert.equal(open().length, 1);
  assert.match(open()[0].ask ?? '', /net-90 terms\. Also asked for a new contact person\./);
  // A different question (a rejected offer) is its own approval.
  core.takeOver(c.id, true);
  const no = core.propose(c.id, { kind: 'write_off' });
  const e = core.escalate(c.id, { offer_id: no.offer_id! }) as any;
  assert.notEqual(e.approval_id, a.approval_id);
  assert.equal(open().length, 2);
});
