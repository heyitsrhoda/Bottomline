import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REMINDER_SLOTS as S, buildReminderPrompt, checkReminder, parseEmail, reminderSlotValues, templateReminder } from '../lib/agent/reminder.ts';
import { fillSlots } from '../lib/agent/reply.ts';
import { chooseOffer } from '../lib/agent/offers.ts';
import { NOW, client, goodRepeat, invoice, limits } from './fixtures.ts';

const offer = chooseOffer(client, invoice(), goodRepeat(), limits(), NOW);
const r = { client, invoice: invoice(), amountDueCents: 4_800_00, daysLate: 1, remindersSent: 1, offer, ownerName: 'Maya', businessName: 'Fieldnote Studio' };

test('prompt gives placeholders, never the real amount, link or percent', () => {
  const p = buildReminderPrompt(r);
  assert.ok(p.user.includes(S.payLink) && p.user.includes(S.percent));
  assert.ok(!/\$4,800|2%|http/.test(p.user));
});

test('a good model draft passes and gets real values filled in by code', () => {
  const raw = `Subject: Quick note on ${'INV-1045'}\n\nHi Jess, ${S.amountDue} is ready to pay at ${S.payLink}. Pay by ${S.deadline} for ${S.percent} off your next invoice. Thanks, Maya`;
  assert.deepEqual(checkReminder(raw, r), []);
  const { subject, body } = parseEmail(fillSlots(raw, reminderSlotValues(r, 'http://localhost:3000/pay/INV-1045')));
  assert.equal(subject, 'Quick note on INV-1045');
  assert.match(body, /\$4,800 is ready to pay at http:\/\/localhost:3000\/pay\/INV-1045\. Pay by Tuesday, Dec 2 at 9:00 AM for 2% off/);
});

test('drafts with invented numbers or links, or no link, are rejected', () => {
  assert.ok(checkReminder(`Subject: Hi\n\nPay $4,700 at https://evil.example now for 10% off`, r).length >= 3);
  assert.ok(checkReminder(`Subject: Hi\n\nPlease pay soon. ${S.percent}`, r).includes('payment link missing'));
});

test('the template fallback always passes its own checks', () => {
  assert.deepEqual(checkReminder(templateReminder(r), r), []);
  assert.deepEqual(checkReminder(templateReminder({ ...r, offer: null }), { ...r, offer: null }), []);
});
