// Builds sales orders and performance obligations from the customers and invoices that are loaded, for any data
// set that arrives without them (the construction demo data, or a database loaded by db/mock/load-mongo.mjs).
// Nothing is random: every choice comes from a hash of the customer and job, so the same data always gives the
// same contracts. Each invoice description is read as "materials, job"; one job is one sales order.
import type { Data, Invoice, PerformanceObligation, SalesOrder } from './db.ts';
import { addDays } from '../lib/revenue.ts';

const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const pick = <T>(xs: readonly T[], h: number) => xs[h % xs.length];
const monthsBetween = (a: string, b: string) => Math.max(1, Math.ceil((Date.parse(b) - Date.parse(a)) / (30.4375 * 86_400_000)));
const NEXT_DELIVERIES = ['Drywall and joint compound', 'Insulation batts and vapour barrier', 'Roofing underlayment and flashing', 'Doors, frames and hardware', 'Concrete block and mortar', 'Finish lumber and trim', 'Fasteners and anchors', 'Exterior sheathing and house wrap'] as const;
const UPLIFT_BPS = [0, 200, 300, 500] as const;   // list price above the contract price: the bundle discount

/** "Framing lumber and sheathing, Northgate Warehouse" → materials and job. */
function split(description: string | null | undefined): { materials: string; job: string } {
  const text = (description ?? '').trim(), at = text.lastIndexOf(', ');
  if (!text) return { materials: 'Building materials', job: 'Open account' };
  return at === -1 ? { materials: text, job: 'Open account' } : { materials: text.slice(0, at), job: text.slice(at + 2) };
}

export function generateContracts(db: Data, today: string): { sales_orders: number; performance_obligations: number } {
  type Draft = { order: Omit<SalesOrder, 'id'>; pobs: Omit<PerformanceObligation, 'id' | 'sales_order_id'>[]; invoices: Invoice[] };
  const drafts: Draft[] = [];
  for (const c of db.customers) {
    const jobs = new Map<string, Invoice[]>();
    for (const inv of db.invoices.filter((i) => i.customer_id === c.id && i.status !== 'void' && !i.sales_order_id)) {
      const job = split((inv as any).description).job;
      jobs.set(job, [...(jobs.get(job) ?? []), inv]);
    }
    for (const [job, list] of jobs) {
      const invs = [...list].sort((a, b) => a.issued_on.localeCompare(b.issued_on) || a.id.localeCompare(b.id)), h = hash(`${c.id}|${job}`);
      const first = invs[0], last = invs[invs.length - 1], billed = invs.reduce((s, i) => s + i.amount_cents, 0);
      const uplift = pick(UPLIFT_BPS, h >>> 3), list_price = (cents: number) => Math.round((cents * (10_000 + uplift)) / 10_000 / 100) * 100;
      const pobs: Draft['pobs'] = invs.map((i, k) => ({ position: k + 1, description: `${split((i as any).description).materials}, delivered to site`, is_distinct: true, bundled_into: null, ssp_cents: list_price(i.amount_cents), ssp_basis: 'Price list', pattern: 'point_in_time', start_on: i.issued_on, end_on: i.issued_on }));

      // A job that was supplied in the last 60 days is still running: one or two deliveries are still to come.
      const running = addDays(last.issued_on, 60) >= today, upcoming = running ? 1 + (h % 2) : 0;
      let price = billed;
      for (let k = 0; k < upcoming; k++) {
        const on = addDays(today, 12 + 21 * k + (h >>> (5 + k)) % 9), amount = Math.max(250_000, Math.round(((billed / invs.length) * (60 + ((h >>> (9 + 3 * k)) % 70))) / 100 / 5_000) * 5_000);
        pobs.push({ position: pobs.length + 1, description: `${pick(NEXT_DELIVERIES, (h >>> (11 + 2 * k)) + k)}, scheduled delivery`, is_distinct: true, bundled_into: null, ssp_cents: list_price(amount), ssp_basis: 'Price list', pattern: 'point_in_time', start_on: on, end_on: on });
        price += amount;
      }
      const effective = addDays(first.issued_on, -7), lastDay = pobs.reduce((d, p) => (p.end_on > d ? p.end_on : d), last.issued_on);
      const term = monthsBetween(effective, addDays(lastDay, 14));
      // About half of the jobs with several deliveries also buy the dispatch service, which is performed over the job.
      const serviced = invs.length + upcoming >= 2 && h % 100 < 55;
      if (serviced) {
        const materials = pobs.reduce((s, p) => s + p.ssp_cents, 0), end = addDays(new Date(Date.UTC(+effective.slice(0, 4), +effective.slice(5, 7) - 1 + term, +effective.slice(8, 10))).toISOString().slice(0, 10), -1);
        pobs.push({ position: pobs.length + 1, description: 'Scheduled jobsite dispatch and crane offload, for the job', is_distinct: true, bundled_into: null, ssp_cents: Math.round((materials * (5 + (h % 4))) / 100 / 5_000) * 5_000 || 50_000, ssp_basis: 'Rate card, per delivery window', pattern: 'over_time', start_on: effective, end_on: end });
        pobs.push({ position: pobs.length + 1, description: 'Material take-off and submittal review', is_distinct: false, bundled_into: '1', ssp_cents: 0, ssp_basis: null, pattern: 'over_time', start_on: effective, end_on: first.issued_on });
      }
      const terms = Math.round((Date.parse(first.due_on) - Date.parse(first.issued_on)) / 86_400_000);
      const done = !running && addDays(lastDay, 14) < today;
      drafts.push({ invoices: invs, pobs, order: {
        customer_id: c.id, title: job === 'Open account' ? 'Materials supply, open account' : `${job}: materials supply${serviced ? ' and dispatch' : ''}`,
        contract_type: serviced ? 'supply_services' : 'supply', signed_on: addDays(effective, -5), effective_on: effective, term_months: term, billing_frequency: 'on_delivery', payment_terms: `Net ${terms || 30}`,
        transaction_price_cents: price, variable_consideration: h % 5 === 0 ? `Volume rebate of 2% of purchases if this job exceeds $${Math.round((price * 1.5) / 100 / 5_000) * 5_000 ? (Math.round((price * 1.5) / 100 / 5_000) * 5_000).toLocaleString('en-US') : '50,000'}. Constrained to $0: the threshold is not expected to be reached.` : null,
        customer_signatory: [c.contact_name, c.contact_title].filter(Boolean).join(', ') || c.name, seller_signatory: 'Dana Whitfield, Owner', status: done && invs.every((i) => i.status === 'paid') ? 'completed' : 'active' } });
    }
  }
  drafts.sort((a, b) => a.order.effective_on.localeCompare(b.order.effective_on) || a.order.customer_id.localeCompare(b.order.customer_id) || a.order.title.localeCompare(b.order.title));
  const taken = new Set(db.sales_orders.map((o) => o.id));
  let n = 1000, pobCount = 0;
  for (const d of drafts) {
    do n++; while (taken.has(`SO-${n}`));
    const id = `SO-${n}`, pid = (pos: number) => `pob_${n}_${pos}`;
    db.sales_orders.push({ id, ...d.order });
    for (const p of d.pobs) { db.performance_obligations.push({ id: pid(p.position), sales_order_id: id, ...p, bundled_into: p.bundled_into ? pid(Number(p.bundled_into)) : null }); pobCount++; }
    for (const i of d.invoices) i.sales_order_id = id;
  }
  return { sales_orders: drafts.length, performance_obligations: pobCount };
}
