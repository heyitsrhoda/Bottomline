// The customer revenue view: customer page → sales orders → one sales order with its performance obligations,
// revenue schedule, ASC 606 checklist, invoices and the changes the agent caused.
// Nothing here is stored. Allocation, recognition and deferred revenue are computed from the contract, its
// invoices and the offers the customer has accepted (lib/revenue.ts). Entries are drafts for an accountant.
import type { Data, Invoice, SalesOrder } from './db.ts';
import { dayLabel, ymd, type Core } from './core.ts';
import { env } from './services.ts';
import { addDays, addMonths, draftJournal, monthOf, satisfied, schedule, type Modification, type Pob } from '../lib/revenue.ts';
import { daysBetween, short, type Offer, type Perk } from '../lib/rules.ts';
import { allocate } from '../lib/revenue.ts';

const TYPE = { subscription: 'Subscription', usage: 'Usage', services: 'Services', mixed: 'Subscription and services', supply: 'Materials supply', supply_services: 'Materials supply and services' } as const;
const FREQ = { monthly: 'Monthly in advance', quarterly: 'Quarterly in advance', semiannual: 'Semi-annually in advance', annual: 'Annually in advance', milestone: 'On milestones', on_delivery: 'On each delivery' } as const;
const STEP = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12, milestone: 3, on_delivery: 1 } as const;
const long = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const monthLabel = (ym: string) => new Date(ym + '-15T12:00:00').toLocaleDateString('en-US', { month: 'short', year: 'numeric' });

/**
 * How accepting a perk changes the contract. A perk can say so itself (`accounting`); otherwise it is read from
 * the name, so a perk added on the Mandates screen is treated without any code change:
 *   new payment terms → no revenue effect; a credit, rebate or something free → consideration payable to the
 *   customer; a service → an added performance obligation; anything else → no revenue effect, flagged for review.
 */
export function perkTreatment(perk: Pick<Perk, 'name' | 'accounting'>): { kind: 'consideration_payable' | 'added_obligation' | 'payment_terms' | 'none'; months: number } {
  const n = perk.name.toLowerCase(), months = /\b(year|annual|12 months)\b/.test(n) ? 12 : /\bquarter|3 months\b/.test(n) ? 3 : /\bmonth\b/.test(n) ? 1 : 3;
  const kind = perk.accounting ?? (/\bnet[- ]?\d+|\bterms\b|\bextended payment/.test(n) ? 'payment_terms' : /\bcredits?\b|\bfree\b|\brebate|\bwaive/.test(n) ? 'consideration_payable' : /\bpriority\b|\bsupport\b|\bdispatch\b|\bservice\b|\btraining\b|\bonboarding\b|\bdedicated\b/.test(n) ? 'added_obligation' : 'none');
  return { kind, months };
}

export function makeRevenueViews(db: Data, core: Core) {
  const today = () => core.today();
  const openApprovals = () => db.approvals.filter((a) => a.status === 'open').length;
  const base = () => ({ business: env.business, nav: { approvals_open: openApprovals() } });
  const order = (id: string) => { const o = db.sales_orders.find((x) => x.id === id); if (!o) throw new Error(`No sales order ${id}.`); return o; };
  const endOf = (o: SalesOrder) => addDays(addMonths(o.effective_on, o.term_months), -1);
  const invoicesOf = (o: SalesOrder) => db.invoices.filter((i) => i.sales_order_id === o.id && i.status !== 'void').sort((a, b) => a.issued_on.localeCompare(b.issued_on));
  const isOverdue = (i: Invoice) => i.status === 'open' && i.due_on < today();
  const pobsOf = (o: SalesOrder): Pob[] => db.performance_obligations.filter((p) => p.sales_order_id === o.id).sort((a, b) => a.position - b.position)
    .map((p) => ({ id: p.id, description: p.description, distinct: p.is_distinct, bundled_into: p.bundled_into, ssp_cents: p.ssp_cents, pattern: p.pattern, start_on: p.start_on, end_on: p.end_on }));

  /** Offers the customer accepted on this order's invoices, as contract modifications, oldest first. */
  function accepted(o: SalesOrder) {
    const out: { offer: Offer; invoice: Invoice; mod: Modification }[] = [];
    for (const inv of invoicesOf(o)) {
      const m = core.mandateOf(inv.id);
      if (!m) continue;
      for (const offer of db.offers.filter((x) => x.mandate_id === m.id && x.status === 'committed' && x.verdict === 'approved')) {
        const on = ymd(new Date(offer.created_at)), perk = db.perks.find((p) => p.id === offer.perk_id);
        let mod: Modification;
        const how = perk ? perkTreatment(perk) : null, name = perk?.name ?? '';
        if (perk && how!.kind === 'consideration_payable') mod = { id: offer.id, on, kind: 'price_change', delta_cents: -perk.worth_cents, label: /^\$/.test(name) ? name : `${name} (${short(perk.worth_cents)})` };
        else if (perk && how!.kind === 'added_obligation') mod = { id: offer.id, on, kind: 'add_pob', label: name, pob: { id: `pob_${offer.id}`, description: name, distinct: true, ssp_cents: perk.worth_cents, pattern: 'over_time', start_on: on, end_on: addDays(addMonths(on, how!.months), -1) } };
        else mod = { id: offer.id, on, kind: 'terms', label: offer.kind === 'payment_plan' ? 'Payment plan' : name || offer.kind };
        out.push({ offer, invoice: inv, mod });
      }
    }
    return out.sort((a, b) => a.offer.created_at.localeCompare(b.offer.created_at));
  }

  /** Invoices issued so far, plus what is still to be billed, spread over the remaining billing dates. A credit larger than what is left to bill becomes a credit memo. */
  function billings(o: SalesOrder, tp: number, creditOn: string | null) {
    const actual = invoicesOf(o).map((i) => ({ on: i.issued_on, cents: i.amount_cents, planned: false }));
    const left = tp - actual.reduce((s, b) => s + b.cents, 0);
    if (left === 0) return actual;
    if (left < 0) return [...actual, { on: creditOn ?? today(), cents: left, planned: false }];
    // Billed on delivery: the rest is invoiced as each remaining delivery is made, in proportion to its price.
    const deliveries = o.billing_frequency === 'on_delivery' ? db.performance_obligations.filter((p) => p.sales_order_id === o.id && p.is_distinct && p.pattern === 'point_in_time' && p.start_on > today()).sort((a, b) => a.start_on.localeCompare(b.start_on)) : [];
    if (deliveries.length) { const parts = allocate(left, deliveries.map((p) => p.ssp_cents)); return [...actual, ...deliveries.map((p, k) => ({ on: p.start_on, cents: parts[k], planned: true }))]; }
    const dates: string[] = [], end = endOf(o);
    for (let k = 1; k * STEP[o.billing_frequency] < o.term_months + STEP[o.billing_frequency]; k++) { const d = addMonths(o.effective_on, k * STEP[o.billing_frequency]); if (d > today() && d <= end) dates.push(d); }
    if (!dates.length) dates.push(addDays(today(), 30) <= end ? addDays(today(), 30) : end > today() ? end : addDays(today(), 30));
    const each = Math.floor(left / dates.length);
    return [...actual, ...dates.map((on, k) => ({ on, cents: k === dates.length - 1 ? left - each * (dates.length - 1) : each, planned: true }))];
  }

  /** Everything derived about one order: the schedule as it stands, and as it was before the agent's changes. */
  function figures(o: SalesOrder) {
    const pobs = pobsOf(o), acc = accepted(o), mods = acc.map((a) => a.mod);
    const firstPrice = mods.find((m) => m.kind === 'price_change');
    const before = schedule(o.transaction_price_cents, pobs, [], billings(o, o.transaction_price_cents, null));
    const tpNow = o.transaction_price_cents + mods.reduce((s, m) => s + (m.kind === 'price_change' ? m.delta_cents : 0), 0);
    const bills = billings(o, tpNow, firstPrice?.on ?? null);
    const now = schedule(o.transaction_price_cents, pobs, mods, bills);
    const invs = invoicesOf(o), billed = invs.reduce((s, i) => s + i.amount_cents, 0), recognized = now.recognized_to(today());
    return { pobs, acc, before, now, bills, invs, billed, recognized, deferred: billed - recognized, open_ar: invs.filter((i) => i.status === 'open').reduce((s, i) => s + i.amount_cents, 0), overdue: invs.filter(isOverdue).reduce((s, i) => s + i.amount_cents, 0) };
  }
  const assessmentOf = (customerId: string) => db.assessments.filter((a) => a.customer_id === customerId).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];

  function customer(id?: string) {
    const c = db.customers.find((x) => x.id === id) ?? db.customers[0];
    if (!c) throw new Error('No customers.');
    const a = assessmentOf(c.id);
    const orders = db.sales_orders.filter((o) => o.customer_id === c.id).sort((x, y) => y.effective_on.localeCompare(x.effective_on)).map((o) => {
      const f = figures(o);
      return { id: o.id, title: o.title, type_label: TYPE[o.contract_type], effective_label: long(o.effective_on), end_label: long(endOf(o)), term_label: `${o.term_months} months`, tcv_cents: f.now.tp_cents, tcv_was_cents: f.now.tp_cents !== o.transaction_price_cents ? o.transaction_price_cents : null, billed_cents: f.billed, recognized_cents: f.recognized, deferred_cents: f.deferred, open_ar_cents: f.open_ar, overdue_cents: f.overdue, status: o.status, status_label: o.status === 'active' ? (f.overdue ? 'Active · overdue' : 'Active') : o.status === 'completed' ? 'Completed' : 'Cancelled', agent_changes: f.acc.length, href: `sales-order.html?id=${encodeURIComponent(o.id)}` };
    });
    const sum = (k: 'tcv_cents' | 'billed_cents' | 'recognized_cents' | 'deferred_cents' | 'open_ar_cents' | 'overdue_cents') => orders.reduce((s, o) => s + o[k], 0);
    const invs = db.invoices.filter((i) => i.customer_id === c.id && i.status !== 'void'), promises = db.promises.filter((p) => invs.some((i) => i.id === p.invoice_id));
    return { ...base(), customer: { id: c.id, name: c.name, contact_name: c.contact_name, contact_title: c.contact_title, contact_email: c.contact_email, preferred_channel: c.preferred_channel, tier: a?.tier ?? null, value_score: a?.value_score ?? null, risk_score: a?.risk_score ?? null },
      header: { tcv_cents: sum('tcv_cents'), open_ar_cents: sum('open_ar_cents'), overdue_cents: sum('overdue_cents'), overdue_count: invs.filter(isOverdue).length, billed_cents: sum('billed_cents'), recognized_cents: sum('recognized_cents'), deferred_cents: sum('deferred_cents'), promises_kept: promises.filter((p) => p.status === 'kept').length, promises_broken: promises.filter((p) => p.status === 'broken').length },
      orders, totals: { tcv_cents: sum('tcv_cents'), billed_cents: sum('billed_cents'), recognized_cents: sum('recognized_cents'), deferred_cents: sum('deferred_cents'), open_ar_cents: sum('open_ar_cents') } };
  }

  function salesOrder(id?: string) {
    const o = id ? order(id) : db.sales_orders[0];
    if (!o) throw new Error('No sales orders.');
    const c = core.customer(o.customer_id), f = figures(o), a = assessmentOf(c.id), tp0 = o.transaction_price_cents, tp = f.now.tp_cents;
    const termsMod = f.acc.find((x) => x.mod.kind === 'terms' && x.offer.kind === 'perk' && db.perks.some((p) => p.id === x.offer.perk_id && perkTreatment(p).kind === 'payment_terms'));
    const termsNow = termsMod ? db.perks.find((p) => p.id === termsMod.offer.perk_id)!.name : null;

    // ----- 1. Performance obligations -----
    const sspTotal = f.now.lines.reduce((s, l) => s + l.ssp_cents, 0);
    const pobs = f.now.lines.map((l, i) => {
      const was = f.before.lines.find((b) => b.pob_id === l.pob_id), src = db.performance_obligations.find((p) => p.id === l.pob_id);
      const rec = l.distinct ? f.now.recognized_by_pob(l.pob_id, today()) : 0;
      return { id: l.pob_id, n: i + 1, description: l.description, distinct: l.distinct, bundled_label: l.distinct ? null : `Combined with POB ${f.now.lines.findIndex((x) => x.pob_id === l.bundled_into) + 1}`, ssp_cents: l.distinct ? l.ssp_cents : null, ssp_basis: l.added_by ? 'Perk catalogue, worth to the customer' : src?.ssp_basis ?? null,
        allocated_cents: l.distinct ? l.allocated_cents : null, allocated_was_cents: l.distinct && was && was.allocated_cents !== l.allocated_cents ? was.allocated_cents : null, share_pct: l.distinct && sspTotal ? Math.round((l.ssp_cents / sspTotal) * 1000) / 10 : null,
        pattern: l.pattern, pattern_label: l.pattern === 'over_time' ? 'Over time, straight-line' : 'Point in time', start_label: long(l.start_on), end_label: l.pattern === 'over_time' ? long(l.end_on) : null,
        pct_satisfied: Math.round(satisfied(l, today()) * 100), recognized_cents: rec, remaining_cents: l.distinct ? l.allocated_cents - rec : null, added_by_agent: Boolean(l.added_by) };
    });

    // ----- 2. Revenue schedule -----
    const thisMonth = monthOf(today());
    const months = f.now.months.map((m) => {
      const b = f.before.months.find((x) => x.month === m.month), planned = f.bills.filter((x) => x.planned && monthOf(x.on) === m.month).reduce((s, x) => s + x.cents, 0);
      const changed = !b || b.billed_cents !== m.billed_cents || b.recognized_cents !== m.recognized_cents || b.closing_cents !== m.closing_cents;
      return { month: m.month, label: monthLabel(m.month), period: m.month < thisMonth ? 'closed' : m.month === thisMonth ? 'current' : 'forecast', opening_cents: m.opening_cents, billed_cents: m.billed_cents, billed_planned_cents: planned, recognized_cents: m.recognized_cents, closing_cents: m.closing_cents, cumulative_billed_cents: m.cumulative_billed_cents, cumulative_recognized_cents: m.cumulative_recognized_cents, catch_up_cents: m.catch_up_cents,
        was: changed && f.acc.length ? { billed_cents: b?.billed_cents ?? 0, recognized_cents: b?.recognized_cents ?? 0, closing_cents: b?.closing_cents ?? 0 } : null };
    });
    const tot = (k: 'billed_cents' | 'recognized_cents') => months.reduce((s, m) => s + m[k], 0);

    // ----- 5. Agent changes (built before the checklist, which cites them) -----
    const changes = f.acc.map((x, i) => {
      const e = f.now.effects.find((y) => y.id === x.offer.id)!, perk = db.perks.find((p) => p.id === x.offer.perk_id), m = core.mandateOf(x.invoice.id)!, j = draftJournal(e);
      const promise = db.promises.filter((p) => p.invoice_id === x.invoice.id).sort((p, q) => q.recorded_at.localeCompare(p.recorded_at))[0];
      const rows: { label: string; before: string; after: string }[] = [];
      let summary = '', treatment = '';
      if (e.kind === 'price_change') {
        rows.push({ label: 'Transaction price', before: short(e.tp_before_cents), after: short(e.tp_after_cents) });
        for (const l of e.lines) rows.push({ label: `Allocated: ${l.description}`, before: short(l.before_cents ?? 0), after: short(l.after_cents) });
        if (e.catch_up_cents) rows.push({ label: `Revenue recognized to ${dayLabel(e.on)}`, before: short(f.before.recognized_to(e.on)), after: short(f.before.recognized_to(e.on) + e.catch_up_cents) });
        summary = `${e.label} treated as consideration payable to the customer, transaction price reduced, schedule re-allocated.`;
        treatment = 'Consideration payable to a customer that is not for a distinct good or service reduces the transaction price (ASC 606-10-32-25). The change is allocated to the obligations on the same basis as at inception; the part that relates to work already performed is recognized on the date of the change (606-10-32-43 to 32-44).';
      } else if (e.kind === 'add_pob') {
        for (const l of e.lines) rows.push({ label: `Allocated: ${l.description}`, before: l.before_cents === null ? 'Not in contract' : short(l.before_cents), after: short(l.after_cents) });
        summary = `${e.label} added as a new performance obligation at no charge, unrecognized consideration re-allocated over the remaining obligations.`;
        treatment = 'A distinct service added without a matching increase in price is not a separate contract (ASC 606-10-25-12). The consideration not yet recognized is allocated to the remaining obligations, including the new one, at relative standalone selling prices, and recognized prospectively (606-10-25-13(a)).';
      } else {
        const isTerms = perk ? perkTreatment(perk).kind === 'payment_terms' : x.offer.kind === 'payment_plan';
        rows.push(isTerms ? { label: 'Payment terms', before: o.payment_terms, after: e.label } : { label: 'Terms', before: 'As contracted', after: e.label });
        summary = `${isTerms ? `Payment terms changed: ${e.label}` : e.label + ' granted'}, no change to revenue.`;
        treatment = isTerms ? 'Payment terms only. No significant financing component: payment falls within one year of transfer (practical expedient, ASC 606-10-32-18). Transaction price, allocation and schedule are unchanged.' : 'No rule matched this perk, so no revenue effect is assumed. An accountant should confirm how it is treated; set the perk\'s accounting treatment to change this.';
      }
      const paid = x.invoice.status === 'paid', met = paid && (!x.offer.pay_by || x.invoice.paid_on! <= x.offer.pay_by);
      return { id: x.offer.id, n: i + 1, when: x.offer.created_at, when_label: `${dayLabel(x.offer.created_at)}, ${new Date(x.offer.created_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`, title: e.label, kind: e.kind, summary, toast: `Updated by agent: ${summary}`, rows, treatment,
        reason: `${c.name} committed to pay ${x.invoice.id}${promise ? ` (${short(promise.amount_cents)}) by ${dayLabel(promise.pay_by)}` : ''} in exchange.`,
        condition_label: met ? 'Condition met: perk earned' : x.offer.condition_type === 'autopay' ? 'Conditional on autopay being set up' : `Conditional on ${x.invoice.id} being paid by ${x.offer.pay_by ? dayLabel(x.offer.pay_by) : 'the agreed date'}`,
        guardrail: { label: 'Mandate gate: approved', detail: `Tier ${m.tier} mandate, perk budget ${short(m.budget_cents)}. ${perk ? `${perk.name} costs ${short(x.offer.cost_cents)}; ` : ''}gate check: ${x.offer.reason.replace(/(\d{3,})/g, (n) => short(Number(n)))}.`, href: `negotiation.html?invoice=${encodeURIComponent(x.invoice.id)}`, invoice_id: x.invoice.id },
        journal: { memo: j.memo, lines: j.lines, date_label: long(e.on) } };
    });

    // ----- 3. ASC 606 checklist -----
    const distinct = f.now.lines.filter((l) => l.distinct), bundled = f.now.lines.filter((l) => !l.distinct), overTime = distinct.filter((l) => l.pattern === 'over_time').length;
    const credits = f.now.effects.filter((e) => e.kind === 'price_change').reduce((s, e) => s + (e.tp_after_cents - e.tp_before_cents), 0);
    const allocated = distinct.reduce((s, l) => s + l.allocated_cents, 0), last = f.now.months.at(-1);
    const collectable = !a || a.risk_score < 70;
    const checklist = [
      { step: 1, title: 'Identify the contract with the customer', citation: 'ASC 606-10-25-1', ok: collectable, evidence: [
        `Signed ${long(o.signed_on)} by ${o.customer_signatory ?? c.name} and ${o.seller_signatory ?? env.business}.`,
        `Rights and payment terms are identified: ${FREQ[o.billing_frequency].toLowerCase()}, ${o.payment_terms}.`,
        a ? (collectable ? `Collection is probable: risk score ${a.risk_score} of 100, tier ${a.tier}.` : `Collection is in doubt: risk score ${a.risk_score} of 100, tier ${a.tier}. Reassess whether the contract still meets 25-1(e) before recognizing further revenue.`) : 'No credit assessment on file yet.'] },
      { step: 2, title: 'Identify the performance obligations', citation: 'ASC 606-10-25-14 to 25-22', ok: distinct.length > 0, evidence: [
        `${distinct.length} distinct ${distinct.length === 1 ? 'obligation' : 'obligations'}: ${distinct.map((l) => l.description).join('; ')}.`,
        bundled.length ? `${bundled.length} ${bundled.length === 1 ? 'promise is' : 'promises are'} not distinct and combined with another obligation: ${bundled.map((l) => l.description).join('; ')}.` : 'Every promise in the contract is distinct.',
        ...(distinct.some((l) => l.added_by) ? [`${distinct.filter((l) => l.added_by).length} added by the agent during collection (see Agent changes).`] : [])] },
      { step: 3, title: 'Determine the transaction price', citation: 'ASC 606-10-32-2 to 32-27', ok: tp > 0, evidence: [
        `Fixed consideration: ${short(tp0)}.`,
        `Variable consideration: ${o.variable_consideration ?? 'none in this contract.'}`,
        credits ? `Consideration payable to the customer: ${short(-credits)} in credits granted by the agent, deducted from the price.` : 'Consideration payable to the customer: none.',
        'No significant financing component: every payment is due within one year of transfer.',
        `Transaction price: ${short(tp)}.`] },
      { step: 4, title: 'Allocate the transaction price to the performance obligations', citation: 'ASC 606-10-32-28 to 32-41', ok: allocated === tp, evidence: [
        `Standalone selling prices total ${short(sspTotal)}.`,
        sspTotal > tp ? `Bundle discount of ${short(sspTotal - tp)} (${(Math.round(((sspTotal - tp) / sspTotal) * 1000) / 10).toFixed(1)}%) allocated to every obligation in proportion to its standalone selling price.` : sspTotal === tp ? 'Sold at standalone selling prices: no discount to allocate.' : `Premium of ${short(tp - sspTotal)} over standalone selling prices allocated in proportion.`,
        `Allocated amounts add up to ${short(allocated)}${allocated === tp ? ', the transaction price.' : `, which does not match the transaction price of ${short(tp)}.`}`] },
      { step: 5, title: 'Recognize revenue as obligations are satisfied', citation: 'ASC 606-10-25-23 to 25-30', ok: Boolean(last) && last!.closing_cents === 0, evidence: [
        `${overTime} recognized over time on a straight-line basis (time elapsed); ${distinct.length - overTime} at the point in time control transfers.`,
        `Recognized to date: ${short(f.recognized)} of ${short(tp)}. Billed to date: ${short(f.billed)}.`,
        f.deferred >= 0 ? `Deferred revenue (contract liability): ${short(f.deferred)}.` : `Unbilled revenue (contract asset): ${short(-f.deferred)}.`,
        last && last.closing_cents === 0 ? `Roll-forward closes at zero in ${monthLabel(last.month)}.` : 'Roll-forward does not close at zero: billings and the transaction price differ.'] },
    ];

    // ----- 4. Invoices and collections -----
    const bucket = (i: Invoice) => { if (i.status !== 'open') return null; const d = daysBetween(i.due_on, today()); return d <= 0 ? 'current' : d <= 30 ? 'd1_30' : d <= 60 ? 'd31_60' : d <= 90 ? 'd61_90' : 'd90_plus'; };
    const aging: Record<string, number> = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
    const invoices = [...f.invs].reverse().map((i) => {
      const b = bucket(i); if (b) aging[b] += i.amount_cents;
      const log = db.audit_log.filter((e) => e.invoice_id === i.id).sort((x, y) => y.logged_at.localeCompare(x.logged_at)), conv = core.conversationOf(i.id), m = core.mandateOf(i.id);
      const promise = db.promises.filter((p) => p.invoice_id === i.id && p.status === 'open')[0], approval = m ? db.approvals.find((x) => x.mandate_id === m.id && x.status === 'open') : undefined;
      const state = approval ? 'Waiting on a person' : promise ? `Promise to pay by ${dayLabel(promise.pay_by)}` : conv && isOverdue(i) ? (conv.status === 'scheduled' ? 'Reminder scheduled' : conv.status === 'paused' ? 'Agent paused' : conv.owner === 'human' ? 'With a person' : 'Agent negotiating') : i.status === 'paid' ? 'Collected' : 'Not yet due';
      return { id: i.id, issued_label: long(i.issued_on), due_label: long(i.due_on), amount_cents: i.amount_cents, status: i.status === 'paid' ? 'paid' : isOverdue(i) ? 'overdue' : 'open', status_label: i.status === 'paid' ? `Paid ${dayLabel(i.paid_on!)}` : isOverdue(i) ? `${daysBetween(i.due_on, today())} days overdue` : `Due in ${daysBetween(today(), i.due_on)} days`,
        agent: { state, actions: log.length, perks_cents: m ? core.budget(m).used_cents : 0, budget_cents: m?.budget_cents ?? null, last: log[0] ? `${log[0].source === 'gate' ? 'Gate' : log[0].source[0].toUpperCase() + log[0].source.slice(1)}: ${log[0].action.replace(/_/g, ' ')}, ${log[0].result.replace(/_/g, ' ')}` : null, last_label: log[0] ? dayLabel(log[0].logged_at) : null }, href: m ? `negotiation.html?invoice=${encodeURIComponent(i.id)}` : null };
    });

    return { ...base(),
      order: { id: o.id, title: o.title, status: o.status, type_label: TYPE[o.contract_type], customer: { id: c.id, name: c.name, href: `customer.html?id=${encodeURIComponent(c.id)}`, tier: a?.tier ?? null }, seller: env.business, customer_signatory: o.customer_signatory, seller_signatory: o.seller_signatory,
        signed_label: long(o.signed_on), effective_label: long(o.effective_on), end_label: long(endOf(o)), term_label: `${o.term_months} months`, billing_label: FREQ[o.billing_frequency], payment_terms: o.payment_terms, payment_terms_now: termsNow,
        tp_cents: tp, tp_was_cents: tp !== tp0 ? tp0 : null, variable_consideration: o.variable_consideration, pdf_url: `/api/contracts/${encodeURIComponent(o.id)}.pdf` },
      summary: { tp_cents: tp, billed_cents: f.billed, recognized_cents: f.recognized, deferred_cents: f.deferred, unbilled_cents: tp - f.billed, open_ar_cents: f.open_ar, overdue_cents: f.overdue },
      pobs: { rows: pobs, totals: { ssp_cents: sspTotal, allocated_cents: allocated, allocated_was_cents: tp !== tp0 ? tp0 : null, recognized_cents: f.recognized, remaining_cents: allocated - f.recognized } },
      schedule: { months, totals: { billed_cents: tot('billed_cents'), recognized_cents: tot('recognized_cents') }, today_month: thisMonth },
      checklist, invoices: { rows: invoices, aging, open_cents: f.open_ar },
      changes: changes.reverse() };
  }

  /** One invoice, as a document: who it bills, what for, what is still owed, and what the agent has done about it. */
  function invoice(id: string) {
    const i = db.invoices.find((x) => x.id === id);
    if (!i) throw new Error(`No invoice ${id}.`);
    const c = core.customer(i.customer_id), o = db.sales_orders.find((x) => x.id === i.sales_order_id), m = core.mandateOf(i.id), conv = core.conversationOf(i.id);
    const overdue = isOverdue(i), days = overdue ? daysBetween(i.due_on, today()) : 0;
    const promise = db.promises.filter((p) => p.invoice_id === i.id).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at))[0];
    const approval = m ? db.approvals.find((x) => x.mandate_id === m.id && x.status === 'open') : undefined;
    const offers = m ? db.offers.filter((x) => x.mandate_id === m.id && x.verdict === 'approved' && (x.status === 'on_offer' || x.status === 'committed')) : [];
    const log = db.audit_log.filter((e) => e.invoice_id === i.id).sort((a, b) => b.logged_at.localeCompare(a.logged_at)).slice(0, 8);
    const words = (s: string) => { const t = s.replace(/_/g, ' '); return t[0].toUpperCase() + t.slice(1); };
    return { ...base(), invoice: {
      id: i.id, seller: env.business, customer: { id: c.id, name: c.name, contact: [c.contact_name, c.contact_title].filter(Boolean).join(', '), email: c.contact_email },
      sales_order: o ? { id: o.id, title: o.title, href: `sales-order.html?id=${encodeURIComponent(o.id)}#invoices` } : null,
      description: (i as any).description ?? o?.title ?? 'Goods and services', issued_label: long(i.issued_on), due_label: long(i.due_on), terms_label: `Net ${daysBetween(i.issued_on, i.due_on)}`,
      amount_cents: i.amount_cents, paid_cents: i.status === 'paid' ? i.amount_cents : 0, balance_cents: i.status === 'open' ? i.amount_cents : 0, paid_label: i.paid_on ? long(i.paid_on) : null,
      status: i.status === 'paid' ? 'paid' : overdue ? 'overdue' : 'open', status_label: i.status === 'paid' ? 'Paid' : overdue ? `${days} days overdue` : `Due in ${daysBetween(today(), i.due_on)} days`,
      collection: approval ? 'Waiting on a person' : promise?.status === 'open' ? `Promise to pay ${short(promise.amount_cents)} by ${dayLabel(promise.pay_by)}` : i.status === 'paid' ? 'Collected' : overdue ? (conv?.owner === 'human' ? 'With a person' : conv?.status === 'paused' ? 'Agent paused' : conv?.call_at ? `Call scheduled ${dayLabel(conv.call_at)}` : 'With the agent') : 'Not yet due',
      mandate: m ? { tier: m.tier, budget_cents: core.budget(m).budget_cents, used_cents: core.budget(m).used_cents } : null,
      perks: offers.map((x) => ({ name: db.perks.find((p) => p.id === x.perk_id)?.name ?? x.kind, status: x.status === 'committed' ? 'Committed' : 'On offer', condition: x.condition_type === 'autopay' ? 'if autopay is set up' : x.pay_by ? `if paid by ${dayLabel(x.pay_by)}` : '' })),
      activity: log.map((e) => ({ when: `${dayLabel(e.logged_at)}, ${new Date(e.logged_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`, who: words(e.source), what: words(e.action), result: words(e.result), detail: e.reason })),
      negotiation_href: m ? `negotiation.html?invoice=${encodeURIComponent(i.id)}` : null } };
  }

  /** What the contract PDF prints. */
  function contract(id: string) {
    const o = order(id), c = core.customer(o.customer_id), pobs = pobsOf(o), list = pobs.filter((p) => p.distinct).reduce((s, p) => s + p.ssp_cents, 0);
    return { order: o, customer: c, seller: env.business, end_on: endOf(o), pobs, list_cents: list, type_label: TYPE[o.contract_type], billing_label: FREQ[o.billing_frequency], long };
  }

  return { customer, salesOrder, invoice, contract };
}
