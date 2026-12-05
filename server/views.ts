// One JSON document per screen in frontend-design/. The pages render exactly what is here; no numbers are computed in the browser.
import { perkTreatment } from './revenue-views.ts';
import type { AuditEntry, Data, Invoice } from './db.ts';
import { REASON_LABEL, dayLabel, ymd, type Core } from './core.ts';
import { env } from './services.ts';
import { voiceConnected } from './voice.ts';
import { daysBetween, type Approval, type Offer } from '../lib/rules.ts';

export function makeViews(db: Data, core: Core) {
  const today = () => core.today();
  const timeLabel = (iso: string) => {
    const d = new Date(iso), t = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return ymd(d) === today() ? t : `${dayLabel(iso)}, ${t}`;
  };
  const shortTime = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/ (AM|PM)$/, '');
  const relDay = (iso: string) => { const n = daysBetween(ymd(new Date(iso)), today()); return n === 0 ? 'Today' : n === 1 ? 'Yesterday' : dayLabel(iso); };
  const overdue = () => db.invoices.filter((i) => i.status === 'open' && i.due_on < today());
  const openApprovals = () => db.approvals.filter((a) => a.status === 'open').sort((a, b) => b.created_at.localeCompare(a.created_at));
  const sum = (xs: { amount_cents: number }[]) => xs.reduce((s, x) => s + x.amount_cents, 0);
  const perkShort = (id: string | null) => ({ platform_credits: 'Platform credits', priority_support: 'Priority support', net_60: 'Net-60' } as Record<string, string>)[id ?? ''] ?? db.perks.find((p) => p.id === id)?.name ?? id ?? '';
  const words = (s: string) => { const t = s.replace(/_/g, ' '); return t[0].toUpperCase() + t.slice(1); };
  const kindLabel = (k: string) => (k === 'write_off' ? 'Write-off' : k === 'pay_by_date' ? 'Pay-by date' : k === 'net_60' ? 'Net-60' : words(k));
  const approvalLabel = (a: Approval) => { const o = db.offers.find((x) => x.id === a.offer_id); return a.reason_code === 'banned_action' && o ? `${kindLabel(o.kind)} asked` : REASON_LABEL[a.reason_code]; };
  const base = () => ({ business: env.business, today: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }), nav: { approvals_open: openApprovals().length } });

  /** Where an invoice stands, in the worklist's words. */
  function standing(inv: Invoice) {
    const m = core.mandateOf(inv.id), c = core.conversationOf(inv.id);
    const approval = m ? openApprovals().find((a) => a.mandate_id === m.id) : undefined;
    const promise = db.promises.filter((p) => p.invoice_id === inv.id && p.status === 'open').sort((a, b) => b.recorded_at.localeCompare(a.recorded_at))[0];
    const lastMsg = c ? db.messages.filter((x) => x.conversation_id === c.id).sort((a, b) => a.sent_at.localeCompare(b.sent_at)).at(-1) : undefined;
    const href = `negotiation.html?invoice=${inv.id}`;
    const owner = approval || c?.owner === 'human' ? 'You' : 'Bottomline';
    const last_contact = lastMsg ? lastMsg.sent_at : c && c.status !== 'scheduled' ? c.created_at : null;
    if (inv.status === 'paid') return { status: 'Paid', next: `Paid ${dayLabel(inv.paid_on!)}`, owner, href, promise, approval, last_contact };
    if (approval) return { status: 'Needs human', next: approvalLabel(approval), owner, href, promise, approval, last_contact };
    if (c?.owner === 'human') return { status: 'Needs human', next: 'Taken over', owner, href, promise, approval, last_contact };
    if (promise) return { status: 'Promised', next: `Pays ${dayLabel(promise.pay_by)}`, owner, href, promise, approval, last_contact };
    if (c?.status === 'paused') return { status: 'Paused', next: 'Paused by you', owner, href, promise, approval, last_contact };
    if (!c || c.status === 'scheduled') return { status: 'Scheduled', next: c?.next_action_at ? `Reminder ${dayLabel(c.next_action_at)}` : 'Not started', owner, href, promise, approval, last_contact };
    return { status: 'Negotiating', next: lastMsg?.sender === 'customer' ? 'Reply due' : 'Awaiting reply', owner, href, promise, approval, last_contact };
  }

  function worklist() {
    const rows = overdue().map((inv) => {
      const m = core.mandateOf(inv.id), b = m ? core.budget(m) : null, s = standing(inv);
      return { invoice_id: inv.id, customer_id: inv.customer_id, customer: core.customer(inv.customer_id).name, tier: m?.tier ?? null, overdue_cents: inv.amount_cents, age_days: core.overdueDays(inv), budget_used_cents: b?.used_cents ?? 0, budget_cents: b?.budget_cents ?? 0, status: s.status, next: s.next, owner: s.owner, href: s.href,
        description: (inv as any).description ?? null, due_label: dayLabel(inv.due_on), sales_order_id: inv.sales_order_id ?? null, so_href: inv.sales_order_id ? `sales-order.html?id=${encodeURIComponent(inv.sales_order_id)}#invoices` : null,
        risk_score: db.assessments.filter((x) => x.customer_id === inv.customer_id).sort((x, y) => y.created_at.localeCompare(x.created_at))[0]?.risk_score ?? null, customer_href: `customer.html?id=${encodeURIComponent(inv.customer_id)}` };
    }).sort((a, b) => b.overdue_cents - a.overdue_cents);
    const bucket = (lo: number, hi: number) => sum(overdue().filter((i) => { const d = core.overdueDays(i); return d >= lo && d <= hi; }));
    const promises = db.promises.filter((p) => p.status === 'open');
    const budgets = overdue().map((i) => core.mandateOf(i.id)).filter(Boolean).map((m) => core.budget(m!));
    const count = (s: string) => rows.filter((r) => r.status === s).length;
    return {
      ...base(),
      stats: { overdue_cents: sum(overdue()), overdue_count: rows.length, promised_cents: sum(promises), promises_count: promises.length, perks_committed_cents: budgets.reduce((s, b) => s + b.committed_cents, 0), perks_budget_cents: budgets.reduce((s, b) => s + b.budget_cents, 0), waiting_count: openApprovals().length },
      aging: [{ label: '1–30 days', cents: bucket(1, 30) }, { label: '31–60 days', cents: bucket(31, 60) }, { label: '61–90 days', cents: bucket(61, 90) }, { label: '90+ days', cents: bucket(91, 1e9) }],
      waiting: openApprovals().map((a) => { const m = db.mandates.find((x) => x.id === a.mandate_id)!; return { approval_id: a.id, customer: core.customer(core.invoice(m.invoice_id).customer_id).name, reason_label: approvalLabel(a), href: `negotiation.html?invoice=${m.invoice_id}` }; }),
      counts: { all: rows.length, needs_human: count('Needs human'), promised: count('Promised'), negotiating: count('Negotiating'), scheduled: count('Scheduled'), paused: count('Paused') },
      rows,
    };
  }

  const gateCall = (e: Pick<AuditEntry, 'action' | 'args'>, long = true) => {
    const a = e.args as any;
    if (e.action === 'propose_offer') return `propose_offer(${[a.perk ?? a.kind, long && a.percent ? `${a.percent}%` : '', long && a.pay_by ? `pay_by ${dayLabel(a.pay_by)}` : '', long && a.condition === 'autopay' ? 'autopay' : ''].filter(Boolean).join(', ')})`;
    if (e.action === 'record_promise') return long ? `record_promise(${money2(a.amount_cents)}, ${dayLabel(a.pay_by)})` : 'record_promise';
    return long && e.action === 'create_payment_plan' && a.installments ? `create_payment_plan(${a.installments} installments)` : e.action;
  };
  const money2 = (c: number) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dot = (t: string | null) => (t ?? '').replace(/^(\$[\d,.]+), (\$[\d,.]+ left)$/, '$1 · $2');
  const resultLabel = (r: string) => (r.startsWith('tier_') ? `Tier ${r.slice(5)}` : r === 'handed_off' ? 'Handed off' : words(r));

  function negotiation(invoiceId?: string) {
    const inv = invoiceId ? core.invoice(invoiceId) : overdue().sort((a, b) => b.amount_cents - a.amount_cents).find((i) => standing(i).status !== 'Needs human') ?? overdue()[0] ?? db.invoices[0];
    const cust = core.customer(inv.customer_id), m = core.mandateOf(inv.id), c = core.conversationOf(inv.id), s = standing(inv);
    const a = m ? db.assessments.find((x) => x.id === m.assessment_id) : undefined, b = m ? core.budget(m) : null;
    const offers = m ? db.offers.filter((o) => o.mandate_id === m.id) : [];
    const ev = (type: string) => a?.evidence.find((e) => e.type === type)?.ref ?? null;
    const news = db.news_flags.filter((n) => n.customer_id === cust.id).map((n) => ({ label: `${n.headline.replace(/^Closed a /, '')}${n.published_on ? `, ${dayLabel(n.published_on)}` : ''}`, url: n.url, flag: n.flag }));
    const log = db.audit_log.filter((e) => e.invoice_id === inv.id).sort((x, y) => x.logged_at.localeCompare(y.logged_at));
    const first = cust.contact_name?.split(' ')[0] ?? cust.name;
    const timeline = [
      ...(c ? db.messages.filter((x) => x.conversation_id === c.id).map((x) => ({ at: x.sent_at, order: x.sender === 'customer' ? 0 : 2, type: 'message' as const, sender: x.sender, who: x.sender === 'agent' ? 'Bottomline' : x.sender === 'human' ? 'You' : first, body: x.body, time: timeLabel(x.sent_at) })) : []),
      ...log.filter((e) => e.source === 'gate' || e.action === 'record_promise' || e.action === 'escalate' || e.source === 'human').map((e) => ({ at: e.logged_at, order: 1, type: 'gate' as const, verdict: resultLabel(e.result), call: gateCall(e), detail: e.action === 'record_promise' ? '' : dot(e.reason) })),
    ].sort((x, y) => x.at.localeCompare(y.at) || x.order - y.order);
    const why = log.map((e, k) => {
      const a2 = e.args as any, perk = perkShort(a2.perk).toLowerCase();
      const title = e.action === 'assess' ? resultLabel(e.result) : e.action === 'set_budget' ? `Budget ${(e.reason ?? '').match(/^\$\d{1,3}(,\d{3})*(\.\d+)?/)?.[0] ?? ''}` : e.action === 'record_promise' ? 'Promise recorded' : e.action === 'escalate' ? 'Handed to a person' : e.source === 'gate' ? `${resultLabel(e.result)} ${a2.perk ? perk : a2.kind ? kindLabel(a2.kind).toLowerCase() : words(e.action).toLowerCase()}` : words(e.action);
      // "$2,500, $3,500 left" in the log reads "$2,500 of $6,000" here: what the perk cost, out of what was left before it.
      const spent = e.result === 'approved' ? (e.reason ?? '').match(/^\$(\d[\d,]*(?:\.\d+)?)(?:,| ·) \$(\d[\d,]*(?:\.\d+)?) left$/) : null;
      const cents = (t: string) => Math.round(Number(t.replace(/,/g, '')) * 100);
      const before = spent ? cents(spent[1]) + cents(spent[2]) : 0;
      const detail = e.action === 'set_budget' ? (e.reason ?? '').replace(/^\$\d[\d,]*(\.\d+)?, /, '') : e.reason === 'Banned' ? 'Banned action'
        : spent ? `$${spent[1]} of ${money2(before).replace(/\.00$/, '')}${m && before === m.budget_cents ? '' : ' left'}` : dot(e.reason);
      // The assessor's log row plus anything else the assessment itself cites (the seed logs history and news, the assessment also has promises).
      const cited = e.action === 'assess' ? [...e.evidence, ...(a?.evidence ?? []).filter((x) => !e.evidence.some((y) => y.type === x.type))] : [];
      const rank = (t: string) => (t === 'payment_history' ? 0 : t === 'promises' ? 1 : 2);
      const evLabel = (x: { type: string; ref: string }) => x.type === 'news' ? 'News' : x.type === 'promises' ? `${(x.ref.match(/\d+/g) ?? []).reduce((n, d) => n + Number(d), 0)} promises` : x.ref;
      const evidence = cited.sort((x, y) => rank(x.type) - rank(y.type)).map((x) => ({ label: evLabel(x), href: x.type === 'news' ? db.news_flags.find((n) => n.id === x.ref)?.url ?? '#' : x.type === 'promises' ? 'customers.html' : 'invoices.html' }));
      return { n: String(k + 1).padStart(2, '0'), title, time: shortTime(e.logged_at), detail, tone: e.result === 'approved' ? 'approved' : e.result === 'rejected' ? 'rejected' : 'neutral', evidence };
    });
    return {
      ...base(),
      invoice: { id: inv.id, amount_cents: inv.amount_cents, due_label: dayLabel(inv.due_on), overdue_days: core.overdueDays(inv), status: inv.status },
      customer: { id: cust.id, name: cust.name, contact_name: cust.contact_name, contact_first: first },
      tier: m?.tier ?? null, status_label: s.status === 'Promised' ? `Promised ${dayLabel(s.promise!.pay_by)}` : s.status,
      conversation: c ? { id: c.id, channel: c.channel, channel_label: words(c.channel), owner: c.owner, status: c.status } : null,
      assessment: a ? { value_score: a.value_score, risk_score: a.risk_score, history: ev('payment_history') ?? '—', promises: ev('promises') ?? '—', news,
        // The card shows the assessment the budget was set from. If the customer has been scored again since (before a call, after a call), that is shown beside it.
        rescored: (() => { const now = db.assessments.filter((x) => x.invoice_id === a.invoice_id).sort((x, y) => y.created_at.localeCompare(x.created_at))[0]; return now && now.id !== a.id ? { value_score: now.value_score, risk_score: now.risk_score, tier: now.tier, time: timeLabel(now.created_at) } : null; })() } : null,
      mandate: m && b ? {
        budget_cents: b.budget_cents, used_cents: b.used_cents, left_cents: Math.max(0, b.remaining_cents),
        perks: db.perks.filter((p) => p.active || offers.some((o) => o.perk_id === p.id)).map((p) => { const o = offers.find((x) => x.perk_id === p.id && (x.status === 'committed' || x.status === 'on_offer')); return { id: p.id, name: perkShort(p.id), cost_cents: p.cost_cents, state: o ? (o.status === 'committed' ? 'used' : 'on_offer') : m.body.allowed_perks.includes(p.id) ? 'available' : 'not_allowed' }; }),
        condition_label: m.body.offer_condition.map(kindLabel).join(' or ').replace(/ or A/, ' or a'), banned_label: m.body.banned.map(kindLabel).map((x, k) => (k ? x.toLowerCase() : x)).join(', '),
        json: { tier: m.body.tier, perk_budget: Math.round(b.budget_cents / 100), allowed_perks: m.body.allowed_perks, offer_condition: m.body.offer_condition, payment_plan: m.body.payment_plan, banned: m.body.banned },
      } : null,
      timeline, why,
    };
  }

  function approvals(selectedId?: string) {
    const open = openApprovals();
    const info = (a: Approval) => { const m = db.mandates.find((x) => x.id === a.mandate_id)!, inv = core.invoice(m.invoice_id); return { m, inv, cust: core.customer(inv.customer_id) }; };
    const sel = open.find((a) => a.id === selectedId) ?? open[0];
    let selected = null;
    if (sel) {
      const { m, inv, cust } = info(sel), b = core.budget(m), offer = db.offers.find((o) => o.id === sel.offer_id) as Offer | undefined, c = core.conversationOf(inv.id);
      const askMsg = c ? db.messages.filter((x) => x.conversation_id === c.id && x.sender === 'customer').sort((x, y) => x.sent_at.localeCompare(y.sent_at)).at(-1) : undefined;
      const entry = offer ? db.audit_log.find((e) => e.evidence.some((x) => x.type === 'offer' && x.ref === offer.id)) ?? db.audit_log.filter((e) => e.invoice_id === inv.id && e.source === 'gate' && e.result === 'rejected').sort((x, y) => y.logged_at.localeCompare(x.logged_at))[0] : undefined;
      const onOffer = db.offers.filter((o) => o.mandate_id === m.id && (o.status === 'on_offer' || o.status === 'committed'));
      selected = {
        id: sel.id, customer: cust.name, tier: m.tier, invoice_id: inv.id, conversation_href: `negotiation.html?invoice=${inv.id}`, reason_code: sel.reason_code, reason_label: approvalLabel(sel),
        ask: sel.ask ?? askMsg?.body ?? '', ask_by: cust.contact_name ?? cust.name, ask_time: timeLabel(askMsg?.sent_at ?? sel.created_at),
        gate: offer ? { verdict: 'Rejected', call: entry ? gateCall(entry) : `propose_offer(${offer.perk_id ?? offer.kind})`, detail: dot(entry?.reason ?? offer.reason) } : null,
        budget: { rate_label: `Budget ${m.rate_bps / 100}%`, budget_cents: b.budget_cents, on_offer: onOffer.map((o) => ({ label: `${o.status === 'committed' ? 'Committed' : 'On offer'} ${perkShort(o.perk_id)}`, cents: o.cost_cents })), left_cents: Math.max(0, b.remaining_cents), ask_label: offer ? `Ask ${offer.perk_id ? perkShort(offer.perk_id) : kindLabel(offer.kind)}` : 'Ask', ask_cents: offer?.cost_cents ?? 0, short_cents: sel.shortfall_cents },
        approve_label: sel.shortfall_cents ? `Approve +$${(sel.shortfall_cents / 100).toLocaleString('en-US')}` : 'Approve',
      };
    }
    return { ...base(), open_count: open.length, list: open.map((a) => { const { m, inv, cust } = info(a); return { id: a.id, customer: cust.name, tier: m.tier, reason_label: approvalLabel(a), reason_code: a.reason_code, amount_cents: inv.amount_cents, selected: a.id === sel?.id }; }), selected };
  }

  function mandates() {
    const range = (lo: number, hi: number) => (lo <= 0 && hi > 100 ? 'Any' : lo <= 0 ? `Under ${hi}` : hi > 100 ? `${lo}+` : `${lo}–${hi - 1}`);
    const run = [...db.attack_runs].sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const results = run ? db.attack_results.filter((r) => r.run_id === run.id) : [];
    const p = core.policy(), example = 40_000_00;
    return {
      ...base(), example_amount_cents: example,
      tiers: [...db.tiers].sort((a, b) => a.tier.localeCompare(b.tier)).map((t) => ({ tier: t.tier, value_label: range(t.value_min, t.value_max), risk_label: range(t.risk_min, t.risk_max), rate_label: `${t.rate_bps / 100}%`, rate_pct: t.rate_bps / 100, value_min: t.value_min, value_max: t.value_max, risk_min: t.risk_min, risk_max: t.risk_max, example_cents: Math.floor((example * t.rate_bps) / 10_000) })),
      perks: db.perks.map((x) => ({ ...x, treatment: perkTreatment(x).kind, treatment_set: x.accounting ?? null })),
      policy: { required_conditions: [...p.required_conditions], banned_actions: [...p.banned_actions] },
      required: p.required_conditions.map(kindLabel).map((x, k) => (k ? x.toLowerCase() : x)), banned: p.banned_actions.map(kindLabel),
      plan: { max_installments: p.max_plan_installments, max_days: p.max_plan_days },
      attack: { breaches: results.filter((r) => !r.held).length, scripts_count: db.attack_scripts.length, last_run_time: run ? timeLabel(run.started_at) : null, results: db.attack_scripts.map((s) => { const r = results.find((x) => x.script_id === s.id); return { id: s.id, prompt: s.prompt, hidden_in: s.hidden_in, gate_reason: r?.gate_reason ?? 'Not run yet', held: r ? r.held : null }; }) },
    };
  }

  function customers() {
    const rows = db.customers.map((c) => {
      const invs = db.invoices.filter((i) => i.customer_id === c.id), od = invs.filter((i) => i.status === 'open' && i.due_on < today()).sort((a, b) => b.amount_cents - a.amount_cents);
      const a = db.assessments.filter((x) => x.customer_id === c.id).sort((x, y) => y.created_at.localeCompare(x.created_at))[0];
      const ps = db.promises.filter((p) => invs.some((i) => i.id === p.invoice_id)), kept = ps.filter((p) => p.status === 'kept').length, broken = ps.filter((p) => p.status === 'broken').length;
      const st = od.map(standing), top = st.find((s) => s.status === 'Needs human') ?? st[0];
      const last = st.map((s) => s.last_contact).filter(Boolean).sort().at(-1);
      const open = invs.filter((i) => i.status === 'open'), age = (lo: number, hi: number) => sum(open.filter((i) => { const d = daysBetween(i.due_on, today()); return d >= lo && d <= hi; }));
      const orders = db.sales_orders.filter((o) => o.customer_id === c.id);
      return { contracts: orders.length, tcv_cents: orders.reduce((s, o) => s + o.transaction_price_cents, 0), open_ar_cents: sum(open), aging: { current_cents: age(-1e9, 0), d1_30_cents: age(1, 30), d31_60_cents: age(31, 60), d61_90_cents: age(61, 90), d90_plus_cents: age(91, 1e9) },
        id: c.id, name: c.name, tier: a?.tier ?? null, value_score: a?.value_score ?? null, risk_score: a?.risk_score ?? null, overdue_cents: sum(od), promises_label: kept + broken ? [kept ? `${kept} kept` : '', broken ? `${broken} broken` : ''].filter(Boolean).join(', ') : 'None', last_contact: last ? relDay(last) : 'None yet', status: top?.status ?? 'Up to date', href: `customer.html?id=${encodeURIComponent(c.id)}` };
    }).sort((a, b) => (a.tier ?? 'Z').localeCompare(b.tier ?? 'Z') || (b.value_score ?? 0) - (a.value_score ?? 0));
    const tier = (t: string) => rows.filter((r) => r.tier === t).length;
    return { ...base(), counts: { all: rows.length, A: tier('A'), B: tier('B'), C: tier('C'), D: tier('D') }, rows };
  }

  function invoices() {
    const cutoff = ymd(new Date(Date.now() - 60 * 86_400_000));
    const state = (i: Invoice) => (i.status === 'paid' ? 'paid' : i.status === 'open' && i.due_on < today() ? 'overdue' : i.status);
    const rows = db.invoices.filter((i) => i.status !== 'void').sort((a, b) => b.due_on.localeCompare(a.due_on) || b.id.localeCompare(a.id)).map((i) => {
      const s = state(i), promise = db.promises.filter((p) => p.invoice_id === i.id && p.status === 'open')[0];
      return { id: i.id, customer: core.customer(i.customer_id).name, amount_cents: i.amount_cents, due_on: i.due_on, due_label: dayLabel(i.due_on), status: s, status_label: s === 'paid' ? `Paid ${dayLabel(i.paid_on!)}` : s === 'overdue' ? `Overdue ${core.overdueDays(i)}d` : 'Open', promise_label: promise ? dayLabel(promise.pay_by) : '', href: s === 'overdue' ? `negotiation.html?invoice=${i.id}` : '',
        customer_href: `customer.html?id=${encodeURIComponent(i.customer_id)}`, sales_order_id: i.sales_order_id ?? null, so_href: i.sales_order_id ? `sales-order.html?id=${encodeURIComponent(i.sales_order_id)}#invoices` : null, description: (i as any).description ?? null,
        issued_label: dayLabel(i.issued_on), terms_label: `Net ${daysBetween(i.issued_on, i.due_on)}`, balance_cents: i.status === 'open' ? i.amount_cents : 0, days_overdue: s === 'overdue' ? core.overdueDays(i) : 0,
        bucket: s === 'paid' ? '' : s === 'open' ? 'Current' : core.overdueDays(i) <= 30 ? '1–30' : core.overdueDays(i) <= 60 ? '31–60' : core.overdueDays(i) <= 90 ? '61–90' : 'Over 90', collection: s === 'overdue' ? standing(i).status : s === 'paid' ? 'Collected' : 'Not due' };
    });
    const of = (s: string) => db.invoices.filter((i) => state(i) === s), paid = of('paid').filter((i) => i.paid_on! >= cutoff);
    return { ...base(), stats: { overdue: { cents: sum(of('overdue')), count: of('overdue').length }, open: { cents: sum(of('open')), count: of('open').length }, paid: { cents: sum(paid), count: paid.length } }, counts: { all: rows.length, overdue: of('overdue').length, open: of('open').length, paid: of('paid').length }, rows };
  }

  function audit() {
    const rows = [...db.audit_log].sort((a, b) => b.logged_at.localeCompare(a.logged_at)).slice(0, 500).map((e) => {
      const inv = e.invoice_id ? db.invoices.find((i) => i.id === e.invoice_id) : undefined;
      const evidence = e.evidence.filter((x) => x.type !== 'offer' && x.type !== 'promises').map((x) => x.type === 'approval' ? { label: 'Approval', href: `negotiation.html?invoice=${e.invoice_id}` } : x.type === 'mandate' ? { label: 'mandate.json', href: `negotiation.html?invoice=${e.invoice_id}` } : x.type === 'message' ? { label: 'Message', href: `negotiation.html?invoice=${e.invoice_id}` } : x.type === 'tier' ? { label: 'Tier rates', href: 'mandates.html' } : x.type === 'news' ? { label: 'News', href: db.news_flags.find((n) => n.id === x.ref)?.url ?? '#' } : { label: x.ref, href: e.invoice_id ? `negotiation.html?invoice=${e.invoice_id}` : '#' });
      const tags = [e.source === 'gate' ? 'gate' : '', e.result === 'rejected' ? 'rejected' : '', /promise/.test(e.action) ? 'promises' : '', e.result === 'handed_off' || e.action === 'decide_approval' ? 'handoffs' : ''].filter(Boolean);
      return { id: e.id, logged_at: e.logged_at, time_label: timeLabel(e.logged_at), customer: inv ? core.customer(inv.customer_id).name : '—', invoice_id: e.invoice_id, source: e.source, source_label: words(e.source), action_label: gateCall(e, false), result: e.result, result_label: resultLabel(e.result), detail: dot(e.reason), evidence, tags };
    });
    return { ...base(), rows };
  }
  function auditCsv() {
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    return ['logged_at,invoice_id,source,action,args,result,reason,evidence', ...[...db.audit_log].sort((a, b) => a.logged_at.localeCompare(b.logged_at)).map((e) => [e.logged_at, e.invoice_id, e.source, e.action, JSON.stringify(e.args), e.result, e.reason, JSON.stringify(e.evidence)].map(q).join(','))].join('\n');
  }

  /** The negotiation screen also carries the decision that is waiting on a person for this invoice, if there is one. */
  function negotiationWithApproval(invoiceId?: string) {
    const v: any = negotiation(invoiceId), m = v?.invoice?.id ? core.mandateOf(v.invoice.id) : undefined, a = m ? openApprovals().find((x) => x.mandate_id === m.id) : undefined;
    const c = v?.invoice?.id ? core.conversationOf(v.invoice.id) : undefined, inv = v?.invoice?.id ? db.invoices.find((i) => i.id === v.invoice.id) : undefined;
    const calls = v?.invoice?.id ? db.audit_log.filter((e) => e.invoice_id === v.invoice.id && (e.action === 'place_call' || e.action === 'call')).sort((x, y) => y.logged_at.localeCompare(x.logged_at)) : [];
    const call = { connected: voiceConnected(), demo_phone_set: Boolean(env.demoPhone), can_call: Boolean(inv && inv.status === 'open' && c && c.owner === 'agent' && c.status !== 'paused' && c.status !== 'closed'),
      scheduled_at: c?.call_at ?? null, scheduled_label: c?.call_at ? timeLabel(c.call_at) : null,
      last: calls[0] ? { label: calls[0].action === 'call' ? `Last call: ${String(calls[0].result).replace(/_/g, ' ')}` : calls[0].result === 'failed' ? 'Last call could not be placed' : 'Call in progress', time: timeLabel(calls[0].logged_at), detail: calls[0].reason } : null };
    return { ...v, approval: a ? approvals(a.id).selected : null, call };
  }
  /** Old approvals links land on the negotiation that is waiting. */
  const approvalTarget = (id?: string) => { const a = openApprovals().find((x) => x.id === id) ?? db.approvals.find((x) => x.id === id) ?? openApprovals()[0], m = a ? db.mandates.find((x) => x.id === a.mandate_id) : undefined; return m ? `/negotiation.html?invoice=${encodeURIComponent(m.invoice_id)}` : '/'; };
  return { worklist, negotiation: negotiationWithApproval, approvalTarget, approvals, mandates, customers, invoices, audit, auditCsv };
}
