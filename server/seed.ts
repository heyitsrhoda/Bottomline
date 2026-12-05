// Demo data for Fieldnote Studio, dated relative to "now" so the demo always looks current.
// Past invoices are real paid invoices with real payments, so history, tiers and metrics are computed, not typed in.
import { DEFAULT_LIMITS } from '../lib/agent/limits.ts';
import { emptyData, type ClientDoc, type Data, type InvoiceDoc, type MessageDoc } from './db.ts';

const DAY = 86_400_000, MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const day = (offset: number) => { const d = new Date(); d.setUTCHours(17, 0, 0, 0); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
const short = (ymd: string) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function seed(p: { demoEmail: string; demoPhone: string; publicUrl: string; timeZone: string }): Data {
  const d = emptyData();
  const link = (id: string) => `${p.publicUrl}/pay/${id}`;
  d.settings.push({ id: 'main', owner: { name: 'Maya', business: 'Fieldnote Studio' }, limits: structuredClone(DEFAULT_LIMITS) });

  const client = (id: string, name: string, first: string, full: string, displayEmail: string, tip: string, expect: boolean, paused = false): ClientDoc =>
    ({ id, name, contactName: first, contactFull: full, displayEmail, email: p.demoEmail, phone: p.demoPhone, timeZone: p.timeZone, paused, doNotCall: false, consent: { calls: true, email: true }, tip, expect });
  d.clients.push(
    client('harbor', 'Harbor Coffee Co.', 'Dana', 'Dana Ortiz', 'dana@harborcoffee.co', 'Paid 14+ days late on 3 of the last 4 invoices. Now disputing scope.', false, true),
    client('lumen', 'Lumen Health', 'Priya', 'Priya Shah', 'ap@lumenhealth.com', 'New client. First invoice bounced from their billing inbox.', true),
    client('brightside', 'Brightside Realty', 'Tom', 'Tom Becker', 'tom@brightside.realty', 'Paid within 10 days of the due date on 5 of the last 5 invoices.', true),
    client('oakline', 'Oakline Fitness', 'Jess', 'Jess Alvarez', 'jess@oaklinefit.com', 'Paid on time on 6 of the last 6 invoices.', false),
    client('nova', 'Nova Books', 'Sam', 'Sam Lee', 'sam@novabooks.store', 'Paid early on the last 2 invoices.', false),
    client('pinecrest', 'Pinecrest Dental', 'Alex', 'Alex Kim', 'office@pinecrestdental.com', 'Paid in full within a day of the last reminder.', false),
  );

  const open = (id: string, clientId: string, dollars: number, dueOffset: number, extra: Partial<InvoiceDoc> = {}) =>
    d.invoices.push({ id, clientId, amountCents: dollars * 100, paidCents: 0, dueDate: day(dueOffset), status: 'open', remindersSent: dueOffset < -7 ? 2 : dueOffset < 0 ? 1 : 0, ...extra });
  open('INV-1041', 'harbor', 18000, -45, { disputed: true });
  open('INV-1043', 'lumen', 6500, -14, { statusNote: 'Invoice resent' });
  open('INV-1044', 'brightside', 3200, -8);
  open('INV-1045', 'oakline', 4800, -1);
  open('INV-1046', 'nova', 2400, 10);

  let n = 900;
  /** A past invoice, paid `late` days after its due date (negative = early). */
  const paid = (clientId: string, dueOffset: number, late: number, dollars = 3000, id = `INV-0${++n}`) => {
    const paidOn = day(dueOffset + late);
    d.invoices.push({ id, clientId, amountCents: dollars * 100, paidCents: dollars * 100, dueDate: day(dueOffset), status: 'paid', remindersSent: late > 0 ? 1 : 0, paidOn });
    d.payments.push({ id: `pay-${id}`, invoiceId: id, clientId, amountCents: dollars * 100, receivedOn: paidOn, recordedAt: `${paidOn}T17:00:00.000Z`, via: 'seed' });
  };
  for (const [due, late] of [[-300, 14], [-240, 16], [-180, 0], [-120, 20]]) paid('harbor', due, late);
  for (const [due, late] of [[-400, 3], [-320, 0], [-250, 5], [-160, 0], [-90, 2]]) paid('brightside', due, late);
  for (const due of [-360, -300, -240, -180, -120, -60]) paid('oakline', due, 0);
  for (const [due, late] of [[-150, -3], [-70, -1]]) paid('nova', due, late);
  paid('pinecrest', -9, 1, 2750, 'INV-1039');
  d.offers.push({ id: 'offer-pinecrest-credit', clientId: 'pinecrest', invoiceIds: ['INV-1039'], kind: 'next_invoice_credit', status: 'earned', percent: 2, payCents: 2750_00, deadline: ago(7 * DAY), createdAt: ago(8.5 * DAY), earnedAt: ago(8 * DAY), source: 'seed' });

  // The perk catalog: what the studio can give away, and what each perk costs it.
  d.perks.push(
    { id: 'perk-refresh', name: 'Brand refresh session', description: 'A one-hour working session with Maya on their brand.', sayAs: 'a one-hour brand refresh session', costCents: 60_00, minPayCents: 0, minPayPercentOfDebt: 0, tiers: ['watch'], maxPerClient: 2, active: true },
    { id: 'perk-social', name: 'Social media template kit', description: 'Ten editable post templates in their brand.', sayAs: 'a social media template kit', costCents: 140_00, minPayCents: 0, minPayPercentOfDebt: 0, tiers: ['new'], maxPerClient: 1, active: true },
    { id: 'perk-priority', name: 'Priority turnaround', description: 'Their next project jumps the queue.', sayAs: 'priority turnaround on your next project', costCents: 300_00, minPayCents: 0, minPayPercentOfDebt: 0, tiers: ['standard'], maxPerClient: 1, active: true },
    { id: 'perk-animation', name: 'Logo animation', description: 'A five-second animated version of their logo.', sayAs: 'an animated version of your logo', costCents: 500_00, minPayCents: 0, minPayPercentOfDebt: 100, tiers: ['preferred'], maxPerClient: 1, active: true },
  );

  const due = (id: string) => short(d.invoices.find((i) => i.id === id)!.dueDate);
  let mi = 0;
  const msg = (clientId: string, m: Omit<MessageDoc, 'id' | 'clientId'>) => d.messages.push({ id: `seed-msg-${++mi}`, clientId, ...m });
  msg('harbor', { k: 'agent', at: ago(17 * DAY), t: `Hi Dana, a friendly reminder that INV-1041 for $18,000 was due on ${due('INV-1041')}. The balance and how to pay are here: ${link('INV-1041')}. Thanks!` });
  msg('harbor', { k: 'client', at: ago(15 * DAY), who: 'Dana Ortiz', t: 'Hi, we’re holding payment because we expected more revisions on the menu boards. The last round didn’t feel finished.' });
  msg('harbor', { k: 'agent', at: ago(15 * DAY - 2 * 3600_000), t: 'Thanks for explaining, Dana. For reference, the signed proposal says:', q: 'Includes logo, brand guidelines and 2 rounds of revisions. Additional revisions billed at $150/hour.', t2: 'Both rounds were delivered on schedule. Maya is happy to quote any further changes separately.' });
  msg('harbor', { k: 'client', at: ago(5 * MIN), who: 'Dana Ortiz', t: 'Given the delay on our side, could you do 20% off if we pay this week?' });
  msg('harbor', { k: 'sys', at: ago(4 * MIN), t: 'Waiting for Maya’s approval.' });
  msg('lumen', { k: 'agent', at: ago(13 * DAY), t: `Hi Priya, INV-1043 for $6,500 was due on ${due('INV-1043')}. Here’s the invoice: ${link('INV-1043')}.` });
  msg('lumen', { k: 'client', at: ago(6 * DAY), who: 'Priya Shah', t: 'Sorry, we don’t have this invoice in our system.' });
  msg('lumen', { k: 'agent', at: ago(6 * DAY - 3600_000), t: 'No problem. I’ve attached INV-1043 as a PDF and sent a copy to your AP inbox. Let me know if anything else is needed to process it.' });
  msg('brightside', { k: 'agent', at: ago(5 * DAY), t: `Hi Tom, a quick reminder that INV-1044 for $3,200 was due on ${due('INV-1044')}.` });
  msg('brightside', { k: 'agent', at: ago(2 * DAY), t: `Following up on INV-1044 ($3,200). Invoice: ${link('INV-1044')}. Thank you!` });
  msg('oakline', { k: 'agent', at: ago(1 * DAY), t: `Hi Jess, INV-1045 for $4,800 was due yesterday. Here’s the invoice whenever you’re ready: ${link('INV-1045')}.` });
  msg('nova', { k: 'agent', at: ago(24 * DAY), t: `Hi Sam, here’s INV-1046 for $2,400, due ${due('INV-1046')}. Thanks for the project!` });
  msg('nova', { k: 'sys', at: ago(24 * DAY), t: 'Next: a friendly reminder 3 days before the due date.' });

  d.approvals.push({
    id: 'harbor-discount', invoiceId: 'INV-1041', clientId: 'harbor',
    ask: 'Given the delay on our side, could you do 20% off if we pay this week?', askBy: 'Dana Ortiz, Accounts', askAt: ago(5 * MIN),
    why: '20% is above your 2% limit, and INV-1041 is disputed.',
    offer: { type: 'none', percent: 0, deadline: null, reason: 'Repeat client, but only 1 of 4 invoices were paid on time or under 10 days late.', payNowCents: null },
    reply: `Hi Dana,\n\nThanks for getting back to us, and for being open about the delay.\n\nWe aren’t able to offer a discount on INV-1041. The project covered the logo, brand guidelines and 2 rounds of revisions, so the full $18,000 is due. If you’d like more changes to the menu boards, Maya is happy to quote them separately.\n\nThe balance and how to pay are here: ${link('INV-1041')}\n\nThanks,\nMaya`,
  });

  let ai = 0;
  const act = (at: string, label: string, action: string, client: string, reason: string, dec: 'Auto' | 'Asked' | 'Blocked', feed: string) => d.audit.push({ id: `seed-audit-${++ai}`, at, label, action, client, reason, dec, feed });
  act(ago(4 * MIN), 'Flagged', 'Discount request sent to you', 'Harbor Coffee Co.', '20% is above your 2% limit; invoice is disputed', 'Asked', 'Harbor Coffee asked for 20% off. Sent to you for approval.');
  act(ago(5 * MIN), 'Paused', 'Chasing paused', 'Harbor Coffee Co.', 'Client disputed the scope of work', 'Auto', 'Paused reminders on INV-1041 while the scope question is open.');
  act(ago(1 * DAY - 2 * 3600_000), 'Blocked', 'Draft blocked', 'Harbor Coffee Co.', 'Draft mentioned “collections agency” — blocked by policy.', 'Blocked', 'Blocked a draft that mentioned a collections agency.');
  act(ago(1 * DAY), 'Reminder', 'Reminder 1 sent', 'Oakline Fitness', '1 day after the due date', 'Auto', 'Reminder 1 sent to Oakline Fitness for $4,800.');
  act(ago(6 * DAY - 3600_000), 'Reply', 'Invoice resent', 'Lumen Health', 'Client said the invoice never arrived', 'Auto', 'Lumen Health couldn’t find the invoice. Resent the PDF to their AP inbox.');
  act(ago(2 * DAY), 'Reminder', 'Reminder 2 sent', 'Brightside Realty', '7 days late, your reminder schedule', 'Auto', 'Reminder 2 sent to Brightside Realty.');
  act(ago(8 * DAY), 'Payment', 'Credit earned', 'Pinecrest Dental', 'Paid INV-1039 in full within 24 hours: 2% off their next invoice', 'Auto', 'Pinecrest Dental earned a 2% credit on their next invoice.');
  act(ago(8 * DAY + MIN), 'Payment', 'Payment received', 'Pinecrest Dental', 'INV-1039 paid in full, $2,750', 'Auto', 'Pinecrest Dental paid $2,750.');
  return d;
}
