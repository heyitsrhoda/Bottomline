// Assessor: value and risk scores from payment history, plus cited news. Plain code, no AI.
import type { Assessment, ClientHistory, NewsSignal, Risk, Tier } from './types.ts';
import { DAY_MS } from './money.ts';
import { daysLate } from './offers.ts';

const UP: Record<Risk, Risk> = { low: 'medium', medium: 'high', high: 'high' };

export function assess(history: ClientHistory, now: Date, news: NewsSignal[] = []): Assessment {
  const past = history.pastInvoices;
  const n = past.length;
  const late = past.map((p) => daysLate(p, now));
  const onTime = late.filter((d) => d === 0).length;
  const within10 = late.filter((d) => d < 10).length;
  const avgDaysLate = n ? Math.round((late.reduce((s, d) => s + d, 0) / n) * 10) / 10 : 0;
  const valueCents = past.filter((p) => now.getTime() - Date.parse(p.dueDate) <= 365 * DAY_MS).reduce((s, p) => s + p.amountCents, 0);

  const reasons: string[] = [];
  let risk: Risk;
  if (n === 0) { risk = 'medium'; reasons.push('New client, no payment history yet.'); }
  else {
    reasons.push(`Paid ${onTime} of ${n} invoices on time, ${avgDaysLate} days late on average.`);
    if (avgDaysLate > 10 || within10 * 2 < n) risk = 'high';
    else if (avgDaysLate <= 5 && within10 >= n * 0.8) risk = 'low';
    else risk = 'medium';
  }

  // Bad news raises the risk one step. Good news is recorded but never lowers it: history decides that.
  const bad = news.filter((s) => s.kind === 'negative');
  if (bad.length) {
    risk = UP[risk];
    reasons.push(`News: ${bad[0].label} (${bad[0].url}).`);
  }

  const tier: Tier = risk === 'high' ? 'watch' : n < 2 ? 'new' : risk === 'low' ? 'preferred' : 'standard';
  return { tier, risk, valueCents, invoices: n, onTimeShare: n ? onTime / n : 0, avgDaysLate, reasons, news };
}
