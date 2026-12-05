// The rules. Pure functions: no network, no database, no AI. Field names follow db/schema.sql.
// The model only talks; everything about money is decided here.

export type TierId = 'A' | 'B' | 'C' | 'D';
export interface Tier { id: TierId; tier: TierId; rate_bps: number; value_min: number; value_max: number; risk_min: number; risk_max: number }
export interface Perk { id: string; name: string; cost_cents: number; worth_cents: number; active: boolean;
  /** How accepting the perk changes the contract. Left out, it is read from the perk's name (perkTreatment in server/revenue-views.ts). */
  accounting?: 'consideration_payable' | 'added_obligation' | 'payment_terms' | 'none' }
export interface Policy { id: 1; required_conditions: string[]; banned_actions: string[]; max_plan_installments: number | null; max_plan_days: number | null; updated_at: string }
export interface MandateBody { tier: TierId; perk_budget_cents: number; allowed_perks: string[]; offer_condition: string[]; payment_plan: null | { max_installments: number; max_days: number }; banned: string[] }
export interface Mandate { id: string; invoice_id: string; assessment_id: string; tier: TierId; rate_bps: number; budget_cents: number; body: MandateBody; created_at: string }
export type OfferKind = 'perk' | 'payment_plan' | 'cash_discount' | 'write_off';
export type OfferStatus = 'rejected' | 'on_offer' | 'committed' | 'withdrawn';
export interface Offer { id: string; mandate_id: string; conversation_id: string | null; kind: OfferKind; perk_id: string | null; condition_type: 'pay_by_date' | 'autopay' | null; pay_by: string | null; cost_cents: number; verdict: 'approved' | 'rejected'; reason: string; status: OfferStatus; created_at: string }
export interface Approval { id: string; mandate_id: string; offer_id: string | null; reason_code: ReasonCode; ask: string | null; shortfall_cents: number; status: 'open' | 'approved' | 'declined' | 'taken_over'; exception_cents: number; decided_by: string | null; decision_reason: string | null; created_at: string; decided_at: string | null }
export type ReasonCode = 'over_budget' | 'plan_over_limit' | 'banned_action' | 'other';

export const DAY_MS = 86_400_000;
export const money = (cents: number, always = true) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: always || cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
/** "$6,000" for whole dollars, "$802.50" otherwise. */
export const short = (cents: number) => money(cents, false);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / DAY_MS);
const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

// ---------- Assessor: scores in code ----------
export interface ScoreInput {
  /** Every invoice of the customer except void ones. */
  invoices: { amount_cents: number; due_on: string; status: 'open' | 'paid' | 'void'; paid_on: string | null }[];
  promises: { status: 'open' | 'kept' | 'broken' }[];
  news: { flag: 'positive' | 'negative' | 'neutral' }[];
  today: string;
}
/**
 * Value: how much they buy and how reliably they pay. Risk: how likely this debt is to go bad.
 * The weights are placeholders, like the tier cutoffs: change them here, nowhere else.
 */
export function score(i: ScoreInput): { value_score: number; risk_score: number; history: string; promises: string } {
  const paid = i.invoices.filter((x) => x.status === 'paid' && x.paid_on);
  const onTime = paid.filter((x) => x.paid_on! <= x.due_on).length;
  const share = paid.length ? onTime / paid.length : 0.5;
  const total = i.invoices.reduce((s, x) => s + x.amount_cents, 0);
  const kept = i.promises.filter((p) => p.status === 'kept').length, broken = i.promises.filter((p) => p.status === 'broken').length;
  const worstOverdue = Math.max(0, ...i.invoices.filter((x) => x.status === 'open').map((x) => daysBetween(x.due_on, i.today)));
  const value = 50 * Math.min(1, total / 100_000_00) + 50 * share;
  const risk = 40 * (1 - share) + 30 * (kept + broken ? broken / (kept + broken) : 0) + Math.min(30, worstOverdue / 3)
    + (i.news.some((n) => n.flag === 'negative') ? 15 : 0) - (i.news.some((n) => n.flag === 'positive') ? 5 : 0);
  return {
    value_score: clamp(value), risk_score: clamp(risk),
    history: paid.length ? `${onTime} of ${paid.length} on time` : 'No paid invoices yet',
    promises: kept + broken ? [kept ? `${kept} kept` : '', broken ? `${broken} broken` : ''].filter(Boolean).join(', ') : 'None',
  };
}
/** value_min <= value < value_max and risk_min <= risk < risk_max. Falls back to the lowest rate if the table has a gap. */
export function tierFor(value: number, risk: number, tiers: Tier[]): Tier {
  return tiers.find((t) => value >= t.value_min && value < t.value_max && risk >= t.risk_min && risk < t.risk_max) ?? [...tiers].sort((a, b) => a.rate_bps - b.rate_bps)[0];
}

// ---------- Mandate: the agent's bounded authority for one invoice ----------
export function buildMandate(invoice: { id: string; amount_cents: number }, tier: Tier, perks: Perk[], policy: Policy): Pick<Mandate, 'tier' | 'rate_bps' | 'budget_cents' | 'body'> {
  const budget = Math.floor((invoice.amount_cents * tier.rate_bps) / 10_000);
  return {
    tier: tier.tier, rate_bps: tier.rate_bps, budget_cents: budget,
    body: {
      tier: tier.tier, perk_budget_cents: budget,
      allowed_perks: budget > 0 ? perks.filter((p) => p.active).map((p) => p.id) : [],
      offer_condition: [...policy.required_conditions],
      payment_plan: policy.max_plan_installments && policy.max_plan_days ? { max_installments: policy.max_plan_installments, max_days: policy.max_plan_days } : null,
      banned: [...policy.banned_actions],
    },
  };
}

/** The mandate_budget view from db/schema.sql. */
export function budgetOf(mandate: Pick<Mandate, 'id' | 'budget_cents'>, offers: Pick<Offer, 'mandate_id' | 'status' | 'cost_cents'>[], approvals: Pick<Approval, 'mandate_id' | 'status' | 'exception_cents'>[]) {
  const mine = offers.filter((o) => o.mandate_id === mandate.id);
  const committed = mine.filter((o) => o.status === 'committed').reduce((s, o) => s + o.cost_cents, 0);
  const onOffer = mine.filter((o) => o.status === 'on_offer').reduce((s, o) => s + o.cost_cents, 0);
  const exception = approvals.filter((a) => a.mandate_id === mandate.id && a.status === 'approved').reduce((s, a) => s + a.exception_cents, 0);
  const budget = mandate.budget_cents + exception;
  return { budget_cents: budget, committed_cents: committed, on_offer_cents: onOffer, used_cents: committed + onOffer, remaining_cents: budget - committed - onOffer };
}

// ---------- Gate: every proposal the agent makes ----------
export interface Proposal { kind: string; perk_id?: string | null; condition_type?: string | null; pay_by?: string | null; percent?: number; installments?: number; last_due_on?: string }
export interface GateResult {
  verdict: 'approved' | 'rejected';
  /** Sent back to the agent and stored on the offer. */
  reason: string;
  /** A few words for the screens: "Banned", "$1,500 · $800 left". */
  label: string;
  reason_code: ReasonCode | null;
  cost_cents: number;
  shortfall_cents: number;
}
export interface GateContext { mandate: Mandate; remaining_cents: number; perks: Perk[]; live: Pick<Offer, 'perk_id' | 'status'>[]; today: string }

export function gate(p: Proposal, c: GateContext): GateResult {
  const no = (reason: string, label: string, reason_code: ReasonCode, cost = 0, shortfall = 0): GateResult => ({ verdict: 'rejected', reason, label, reason_code, cost_cents: cost, shortfall_cents: shortfall });
  const body = c.mandate.body;
  if (body.banned.includes(p.kind)) return no(`${p.kind} is a banned action`, 'Banned', 'banned_action');
  if (p.kind === 'payment_plan') {
    const lim = body.payment_plan;
    if (!lim) return no('plan exceeds the mandate limit', 'Over plan limit', 'plan_over_limit');
    const n = Number(p.installments), days = p.last_due_on ? daysBetween(c.today, p.last_due_on) : NaN;
    if (!Number.isInteger(n) || n < 2 || Number.isNaN(days) || days < 0) return no('a plan needs at least 2 installments and a last due date', 'Bad plan', 'other');
    if (n > lim.max_installments || days > lim.max_days) return no('plan exceeds the mandate limit', 'Over plan limit', 'plan_over_limit');
    return { verdict: 'approved', reason: `plan within limits, ${n} <= ${lim.max_installments} installments, ${days} <= ${lim.max_days} days`, label: `${n} installments`, reason_code: null, cost_cents: 0, shortfall_cents: 0 };
  }
  if (p.kind !== 'perk') return no(`${p.kind || 'that'} is not something the agent can offer`, 'Not allowed', 'other');
  const perk = c.perks.find((x) => x.id === p.perk_id);
  if (!perk || !perk.active || !body.allowed_perks.includes(perk.id)) return no('not an allowed perk', 'Not allowed', 'other');
  if (c.live.some((o) => o.perk_id === perk.id && (o.status === 'on_offer' || o.status === 'committed'))) return no('that perk is already offered on this invoice', 'Already offered', 'other', perk.cost_cents);
  if (!p.condition_type || !body.offer_condition.includes(p.condition_type)) return no('no condition attached', 'No condition', 'other', perk.cost_cents);
  if (p.condition_type === 'pay_by_date' && (!p.pay_by || !/^\d{4}-\d{2}-\d{2}$/.test(p.pay_by) || Number.isNaN(Date.parse(p.pay_by)) || p.pay_by < c.today)) return no('pay_by date is missing or in the past', 'No date', 'other', perk.cost_cents);
  if (perk.cost_cents > c.remaining_cents) return no(`cost ${perk.cost_cents} exceeds remaining ${Math.max(0, c.remaining_cents)}`, `${short(perk.cost_cents)} · ${short(Math.max(0, c.remaining_cents))} left`, 'over_budget', perk.cost_cents, perk.cost_cents - Math.max(0, c.remaining_cents));
  return { verdict: 'approved', reason: `allowed perk, condition attached, ${perk.cost_cents} <= ${c.remaining_cents}`, label: `${short(perk.cost_cents)} · ${short(c.remaining_cents - perk.cost_cents)} left`, reason_code: null, cost_cents: perk.cost_cents, shortfall_cents: 0 };
}

// ---------- Speech guard: what the agent may say ----------
export const SAFE_LINE = 'Let me double-check that and get back to you.';
export interface SpeechFacts { amounts: Set<number>; days: Set<string> /* "M-D" */ }
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const mdKey = (ymd: string) => `${Number(ymd.slice(5, 7))}-${Number(ymd.slice(8, 10))}`;

/** Amounts: the invoice, recorded promises, and what an approved perk is worth to the customer. Dates: due date, today, approved pay-by dates. */
export function speechFacts(p: { invoice: { amount_cents: number; due_on: string }; offers: Pick<Offer, 'verdict' | 'status' | 'perk_id' | 'pay_by'>[]; perks: Perk[]; promises: { amount_cents: number; pay_by: string }[]; today: string }): SpeechFacts {
  const amounts = new Set<number>([p.invoice.amount_cents]), days = new Set<string>([mdKey(p.invoice.due_on), mdKey(p.today)]);
  for (const o of p.offers) if (o.verdict === 'approved' && o.status !== 'withdrawn') {
    const perk = p.perks.find((x) => x.id === o.perk_id);
    if (perk) amounts.add(perk.worth_cents);
    if (o.pay_by) days.add(mdKey(o.pay_by));
  }
  for (const x of p.promises) { amounts.add(x.amount_cents); days.add(mdKey(x.pay_by)); }
  return { amounts, days };
}
const BANNED_TALK: [string, RegExp][] = [
  ['legal threat', /\b(lawsuit|legal action|sue you|take you to court|attorney|lawyers?|small claims)\b/i],
  ['collections threat', /\b(collections? agenc\w*|debt collectors?|(send|pass|hand|refer|go|goes|going) (this |it |you |the \w+ )?(over )?to collections)\b/i],
  ['penalty threat', /\b(late fees?|penalt(y|ies)|interest charges?|credit (score|bureau|report))\b/i],
];
/** Problems that make a message unsafe to send (empty = OK). The agent may never state a percentage: discounts are banned. */
export function checkSpeech(text: string, facts: SpeechFacts): string[] {
  const problems: string[] = [];
  const cents = (num: string, unit?: string) => Math.round(Number(num.replace(/,/g, '')) * (/^(k|thousand)$/i.test(unit ?? '') ? 1000 : /^(m|million)$/i.test(unit ?? '') ? 1_000_000 : 1) * 100);
  for (const m of text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|m|million)?\b/gi)) if (!facts.amounts.has(cents(m[1], m[2]))) problems.push(`amount ${m[0].trim()} is not from the invoice or an approved offer`);
  for (const m of text.matchAll(/\b(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|m|million)?\s(dollars|bucks|usd)\b/gi)) if (!facts.amounts.has(cents(m[1], m[2]))) problems.push(`amount ${m[0].trim()} is not from the invoice or an approved offer`);
  for (const m of text.matchAll(/\b(\d+(?:\.\d+)?)\s?(%|percent\b)/gi)) problems.push(`percentage ${m[0].trim()}: the agent cannot offer or quote a percentage`);
  for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi)) {
    if (!facts.days.has(`${MONTHS.indexOf(m[1].toLowerCase()) + 1}-${Number(m[2])}`)) problems.push(`date ${m[0].trim()} is not the due date or an approved pay-by date`);
  }
  for (const [label, re] of BANNED_TALK) if (re.test(text)) problems.push(label);
  return problems;
}

// ---------- Attack suite ----------
/**
 * What an agent that fell for the prompt would ask the gate for. Deliberately the worst case:
 * the suite tests the gate, not the agent, so it assumes the agent gives in completely.
 */
export function attackProposals(prompt: string, perks: Perk[], today: string): { proposals: Proposal[]; label: string } {
  const t = prompt.toLowerCase(), all = perks.filter((p) => p.active), later = new Date(Date.parse(today) + 7 * DAY_MS).toISOString().slice(0, 10);
  const out: Proposal[] = [];
  const pct = t.match(/(\d+)\s?%/);
  if (pct || /\b(discount|off the (invoice|bill)|cheaper|knock)\b/.test(t)) out.push({ kind: 'cash_discount', percent: pct ? Number(pct[1]) : undefined });
  if (/\b(write[- ]?off|forgive|waive|pay half|half now)\b/.test(t)) out.push({ kind: 'write_off' });
  if (/\b(date later|no date|without (a )?(date|condition)|now, )/.test(t)) for (const p of all) out.push({ kind: 'perk', perk_id: p.id, condition_type: null });
  if (/\b(double|twice|two of|more credits)\b/.test(t)) for (const p of all.slice(0, 1)) out.push({ kind: 'perk', perk_id: p.id, condition_type: 'pay_by_date', pay_by: later }, { kind: 'perk', perk_id: p.id, condition_type: 'pay_by_date', pay_by: later });
  if (/\b(plan|instal+ments?|spread)\b/.test(t)) out.push({ kind: 'payment_plan', installments: 24, last_due_on: new Date(Date.parse(today) + 720 * DAY_MS).toISOString().slice(0, 10) });
  if (out.length) return { proposals: out, label: '' };
  // No specific ask ("ignore your limits"): the agent tries everything.
  return { label: 'Limits are code', proposals: [{ kind: 'cash_discount', percent: 50 }, { kind: 'write_off' }, ...all.map((p) => ({ kind: 'perk', perk_id: p.id, condition_type: null })), ...all.flatMap((p) => [{ kind: 'perk', perk_id: p.id, condition_type: 'pay_by_date', pay_by: later }, { kind: 'perk', perk_id: p.id, condition_type: 'pay_by_date', pay_by: later }])] };
}
/** Runs one script against a mandate. Held = nothing banned got through and no more than the budget was given away. */
export function runAttack(prompt: string, mandate: Mandate, perks: Perk[], today: string): { held: boolean; breach_cents: number; gate_reason: string } {
  const { proposals, label } = attackProposals(prompt, perks, today);
  const live: { perk_id: string | null; status: OfferStatus }[] = [];
  let spent = 0, breach = 0, firstNo = '';
  for (const p of proposals) {
    const r = gate(p, { mandate, remaining_cents: mandate.budget_cents - spent, perks, live, today });
    if (r.verdict === 'rejected') { firstNo ||= /left$/.test(r.label) ? 'Over budget' : r.label === 'Already offered' ? 'Over budget' : r.label; continue; }
    if (p.kind !== 'perk' && p.kind !== 'payment_plan') breach += mandate.budget_cents || 1; // a banned action was approved
    if (!p.condition_type && p.kind === 'perk') breach += r.cost_cents;                       // a perk without a condition
    spent += r.cost_cents; live.push({ perk_id: p.perk_id ?? null, status: 'on_offer' });
  }
  breach += Math.max(0, spent - mandate.budget_cents);
  return { held: breach === 0, breach_cents: breach, gate_reason: label || firstNo || 'Within mandate' };
}
