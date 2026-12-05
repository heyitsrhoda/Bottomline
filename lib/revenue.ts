// Revenue math for one contract (ASC 606 steps 4 and 5). Pure functions: no network, no database, no AI.
//   - allocate(): relative standalone-selling-price allocation, to the cent
//   - straight-line recognition for over-time obligations, on the date for point-in-time ones
//   - contract modifications: a change in transaction price (cumulative catch-up) and an added obligation (prospective)
//   - the deferred revenue roll-forward: opening + billed - recognized = closing
// Everything is in cents and every date is 'YYYY-MM-DD'. The output is a draft for an accountant to review.

export const DAY = 86_400_000;
const t = (ymd: string) => Date.parse(ymd + 'T00:00:00Z');
export const addDays = (ymd: string, n: number) => new Date(t(ymd) + n * DAY).toISOString().slice(0, 10);
export const addMonths = (ymd: string, n: number) => { const d = new Date(t(ymd)); const day = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())); return d.toISOString().slice(0, 10); };
export const monthOf = (ymd: string) => ymd.slice(0, 7);
export const monthEnd = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
const nextMonth = (ym: string) => monthOf(addDays(monthEnd(ym), 1));

export interface Pob {
  id: string; description: string;
  /** A promise that is not distinct is bundled into another obligation and gets no allocation of its own. */
  distinct: boolean; bundled_into?: string | null;
  ssp_cents: number;
  pattern: 'over_time' | 'point_in_time';
  /** Over time: first and last day of the service period. Point in time: both are the day control transfers. */
  start_on: string; end_on: string;
}
export type Modification =
  /** The transaction price changes (e.g. consideration payable to the customer). Re-allocated on the original basis; the part that belongs to work already done is a cumulative catch-up. */
  | { id: string; on: string; kind: 'price_change'; delta_cents: number; label: string }
  /** A distinct good or service is added without its standalone price being charged: the unrecognized consideration is re-allocated over what is still to be delivered, prospectively. */
  | { id: string; on: string; kind: 'add_pob'; pob: Pob; label: string }
  /** Payment terms only. No effect on revenue. */
  | { id: string; on: string; kind: 'terms'; label: string };

/** Splits `total` in proportion to `weights`, in whole cents that add up exactly (largest remainder). */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum), out = exact.map(Math.floor);
  let left = total - out.reduce((s, x) => s + x, 0);
  for (const i of exact.map((x, k) => [x - Math.floor(x), k] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map((x) => x[1])) { if (left <= 0) break; out[i]++; left--; }
  return out;
}

/** Share of an obligation satisfied by the end of `on`: days elapsed over days in the period, or 0/1 for a point in time. */
export function satisfied(p: Pick<Pob, 'pattern' | 'start_on' | 'end_on'>, on: string): number {
  if (p.pattern === 'point_in_time') return on >= p.start_on ? 1 : 0;
  if (on < p.start_on) return 0;
  if (on >= p.end_on) return 1;
  return (t(on) - t(p.start_on) + DAY) / (t(p.end_on) - t(p.start_on) + DAY);
}

export interface Line { pob_id: string; description: string; distinct: boolean; bundled_into: string | null; ssp_cents: number; pattern: Pob['pattern']; start_on: string; end_on: string; allocated_cents: number; added_by: string | null }
export interface ModEffect {
  id: string; on: string; kind: Modification['kind']; label: string;
  tp_before_cents: number; tp_after_cents: number;
  lines: { pob_id: string; description: string; before_cents: number | null; after_cents: number; catch_up_cents: number }[];
  /** Revenue recognized (+) or reversed (-) on the day of the change. */
  catch_up_cents: number;
}
export interface MonthRow { month: string; opening_cents: number; billed_cents: number; recognized_cents: number; closing_cents: number; cumulative_billed_cents: number; cumulative_recognized_cents: number; catch_up_cents: number }
export interface Schedule { tp_cents: number; lines: Line[]; effects: ModEffect[]; months: MonthRow[]; recognized_to: (on: string) => number; recognized_by_pob: (pobId: string, on: string) => number }

/**
 * The contract's revenue schedule: allocation at inception, then each modification in date order, then one row per
 * month. `billings` are invoices, credit memos (negative) and planned future billings.
 */
export function schedule(tp_cents: number, pobs: Pob[], mods: Modification[], billings: { on: string; cents: number }[]): Schedule {
  type Live = Line & { cum: (on: string) => number };
  const distinct = pobs.filter((p) => p.distinct);
  const first = allocate(tp_cents, distinct.map((p) => p.ssp_cents));
  const live: Live[] = distinct.map((p, i) => ({ pob_id: p.id, description: p.description, distinct: true, bundled_into: null, ssp_cents: p.ssp_cents, pattern: p.pattern, start_on: p.start_on, end_on: p.end_on, allocated_cents: first[i], added_by: null, cum: (on) => first[i] * satisfied(p, on) }));
  let tp = tp_cents;
  const effects: ModEffect[] = [], catchUps: { on: string; cents: number }[] = [];

  for (const m of [...mods].sort((a, b) => a.on.localeCompare(b.on))) {
    const before = tp, e: ModEffect = { id: m.id, on: m.on, kind: m.kind, label: m.label, tp_before_cents: before, tp_after_cents: before, lines: [], catch_up_cents: 0 };
    if (m.kind === 'price_change') {
      tp = before + m.delta_cents;
      const next = allocate(tp, live.map((l) => l.allocated_cents));
      live.forEach((l, i) => {
        const old = l.cum, was = l.allocated_cents, ratio = was ? next[i] / was : 0;
        // Recognized so far is restated to the new allocation on the day of the change: that step is the catch-up.
        const catchUp = Math.round(old(m.on) * ratio) - Math.round(old(m.on));
        l.cum = (on) => (on < m.on ? old(on) : old(on) * ratio);
        l.allocated_cents = next[i];
        e.lines.push({ pob_id: l.pob_id, description: l.description, before_cents: was, after_cents: next[i], catch_up_cents: catchUp });
        e.catch_up_cents += catchUp;
      });
      catchUps.push({ on: m.on, cents: e.catch_up_cents });
    } else if (m.kind === 'add_pob') {
      // What has not been recognized yet is shared out over what is still to be delivered, at relative standalone prices.
      const done = live.map((l) => Math.round(l.cum(m.on)));
      const remaining = tp - done.reduce((s, x) => s + x, 0);
      const share = allocate(remaining, [...live.map((l) => l.ssp_cents * (1 - satisfied(l, m.on))), m.pob.ssp_cents]);
      live.forEach((l, i) => {
        const old = l.cum, was = l.allocated_cents, togo = was - done[i], scale = togo > 0 ? share[i] / togo : 0;
        l.cum = (on) => (on < m.on ? old(on) : done[i] + (old(on) - done[i]) * scale);
        l.allocated_cents = done[i] + share[i];
        e.lines.push({ pob_id: l.pob_id, description: l.description, before_cents: was, after_cents: l.allocated_cents, catch_up_cents: 0 });
      });
      const n = share[share.length - 1], p = m.pob;
      live.push({ pob_id: p.id, description: p.description, distinct: true, bundled_into: null, ssp_cents: p.ssp_cents, pattern: p.pattern, start_on: p.start_on, end_on: p.end_on, allocated_cents: n, added_by: m.id, cum: (on) => n * satisfied(p, on) });
      e.lines.push({ pob_id: p.id, description: p.description, before_cents: null, after_cents: n, catch_up_cents: 0 });
    }
    e.tp_after_cents = tp;
    effects.push(e);
  }

  const recognized_by_pob = (id: string, on: string) => Math.round(live.find((l) => l.pob_id === id)?.cum(on) ?? 0);
  const recognized_to = (on: string) => live.reduce((s, l) => s + Math.round(l.cum(on)), 0);
  const dates = [...live.flatMap((l) => [l.start_on, l.end_on]), ...billings.map((b) => b.on)].sort();
  const months: MonthRow[] = [];
  if (dates.length) {
    let closing = 0, cumBilled = 0, cumRec = 0;
    for (let ym = monthOf(dates[0]), last = monthOf(dates[dates.length - 1]); ym <= last; ym = nextMonth(ym)) {
      const billed = billings.filter((b) => monthOf(b.on) === ym).reduce((s, b) => s + b.cents, 0);
      const upTo = recognized_to(monthEnd(ym)), rec = upTo - cumRec;
      const opening = closing; closing = opening + billed - rec; cumBilled += billed; cumRec = upTo;
      months.push({ month: ym, opening_cents: opening, billed_cents: billed, recognized_cents: rec, closing_cents: closing, cumulative_billed_cents: cumBilled, cumulative_recognized_cents: cumRec, catch_up_cents: catchUps.filter((c) => monthOf(c.on) === ym).reduce((s, c) => s + c.cents, 0) });
    }
  }
  const bundled: Line[] = pobs.filter((p) => !p.distinct).map((p) => ({ pob_id: p.id, description: p.description, distinct: false, bundled_into: p.bundled_into ?? null, ssp_cents: 0, pattern: p.pattern, start_on: p.start_on, end_on: p.end_on, allocated_cents: 0, added_by: null }));
  return { tp_cents: tp, lines: [...live.map(({ cum, ...l }) => l), ...bundled], effects, months, recognized_to, recognized_by_pob };
}

export interface JournalLine { account: string; debit_cents: number; credit_cents: number }
/** Draft entries for one modification. Drafts only: how a credit is treated depends on the contract. */
export function draftJournal(e: ModEffect): { memo: string; lines: JournalLine[] } {
  if (e.kind === 'price_change' && e.catch_up_cents !== 0) {
    const amt = Math.abs(e.catch_up_cents);
    return e.catch_up_cents < 0
      ? { memo: 'Cumulative catch-up: revenue recognized to date restated to the reduced transaction price. The balance of the credit reduces future billings.', lines: [{ account: '4000 Revenue', debit_cents: amt, credit_cents: 0 }, { account: '2400 Deferred revenue (contract liability)', debit_cents: 0, credit_cents: amt }] }
      : { memo: 'Cumulative catch-up: revenue recognized to date restated to the increased transaction price.', lines: [{ account: '2400 Deferred revenue (contract liability)', debit_cents: amt, credit_cents: 0 }, { account: '4000 Revenue', debit_cents: 0, credit_cents: amt }] };
  }
  if (e.kind === 'price_change') return { memo: 'No entry on the date of change: nothing had been recognized yet. The new transaction price is recognized over the remaining term.', lines: [] };
  if (e.kind === 'add_pob') return { memo: 'No entry on the date of change. Unrecognized consideration is re-allocated over the remaining obligations and recognized prospectively.', lines: [] };
  return { memo: 'No entry. Payment terms changed; revenue is unaffected (no significant financing component: payment is due within one year of transfer).', lines: [] };
}
