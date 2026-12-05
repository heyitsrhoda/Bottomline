// Mandate: what the agent may offer one client in one conversation. Plain code, no AI.
import { TIERS, type ActiveOffer, type Assessment, type Cents, type ClientHistory, type ClientMemoryNotes, type Limits, type Mandate, type MandateInvoice, type MenuItem, type Perk, type Tier } from './types.ts';
import { DAY_MS, formatMoney } from './money.ts';

/** How much of the perk budget each tier gets. Never lower for a better tier, so paying on time never costs a client. */
const BUDGET_FACTOR: Record<Tier, number> = { watch: 0.5, new: 0.75, standard: 1, preferred: 1 };
const ROUND_TO: Cents = 50_00;
const MAX_MENU = 5;
export const EMPTY_MEMORY: ClientMemoryNotes = { lastCalls: [], unkeptPromises: [], openPromises: [], objections: [], bestTime: null, notes: [] };

/** A perk open to a tier is also open to every tier above it. */
export function perkOpenTo(perk: Perk, tier: Tier): boolean {
  const rank = TIERS.indexOf(tier);
  return perk.tiers.some((t) => TIERS.indexOf(t) <= rank);
}

export interface MandateInput {
  client: { id: string; name: string; contacts: string[]; timeZone?: string };
  /** Open invoices with what is still owed on each. */
  invoices: MandateInvoice[];
  history: ClientHistory;
  assessment: Assessment;
  perks: Perk[];
  /** How many times this client has already earned each perk. */
  perksEarned: Record<string, number>;
  /** Offers already made that are still open. */
  activeOffers: ActiveOffer[];
  limits: Limits;
  memory?: ClientMemoryNotes;
  now: Date;
}

export function buildMandate(m: MandateInput): Mandate {
  const { limits, now, assessment } = m;
  const notes: string[] = [...assessment.reasons];
  const offerable = m.invoices.filter((i) => !i.disputed && i.balanceCents > 0);
  const offerableDue = offerable.reduce((s, i) => s + i.balanceCents, 0);
  const totalDue = m.invoices.reduce((s, i) => s + i.balanceCents, 0);
  const pct = limits.perks.budgetPercent * BUDGET_FACTOR[assessment.tier];
  const budgetCents = Math.floor((offerableDue * pct) / 100);
  const deadline = new Date(now.getTime() + limits.perks.payWithinDays * DAY_MS).toISOString();

  let menu: MenuItem[] = [];
  const taken = new Set(m.activeOffers.flatMap((o) => o.invoiceIds));
  const cooldown = m.history.lastOfferAt ? (now.getTime() - Date.parse(m.history.lastOfferAt)) / DAY_MS : Infinity;

  if (!limits.perks.enabled) notes.push('Perks are turned off in your limits.');
  else if (offerableDue === 0) notes.push(totalDue > 0 ? 'Every open invoice is disputed, so there is nothing to offer on.' : 'Nothing is owed.');
  else if (offerable.some((i) => taken.has(i.id))) notes.push('An earlier offer is still open. One offer per invoice, so the agent only reminds them of it.');
  else if (cooldown < limits.offerCooldownDays) notes.push(`Already got an offer ${Math.floor(cooldown)} days ago (limit: one every ${limits.offerCooldownDays} days).`);
  else {
    for (const perk of m.perks) {
      if (!perk.active) continue;
      if (!perkOpenTo(perk, assessment.tier)) { notes.push(`${perk.name}: not open to the ${assessment.tier} tier.`); continue; }
      if ((m.perksEarned[perk.id] ?? 0) >= perk.maxPerClient) { notes.push(`${perk.name}: already received the maximum of ${perk.maxPerClient}.`); continue; }
      // The smallest payment that satisfies the perk's own thresholds and keeps its cost within the budget percent.
      const needed = Math.max(perk.minPayCents, Math.ceil((offerableDue * perk.minPayPercentOfDebt) / 100), pct > 0 ? Math.ceil((perk.costCents * 100) / pct) : Infinity);
      if (needed > offerableDue) { notes.push(`${perk.name}: needs a payment of ${formatMoney(Math.ceil(needed / 100) * 100)}, more than the ${formatMoney(offerableDue)} owed.`); continue; }
      const payCents = Math.min(offerableDue, Math.ceil(needed / ROUND_TO) * ROUND_TO);
      menu.push({ id: '', perkId: perk.id, perkName: perk.name, sayAs: perk.sayAs, costCents: perk.costCents, payCents, invoiceIds: offerable.map((i) => i.id), deadline });
    }
    // For the same payment keep the most valuable perk; then cheapest payments first.
    menu.sort((a, b) => a.payCents - b.payCents || b.costCents - a.costCents);
    menu = menu.filter((item, i) => i === 0 || item.payCents !== menu[i - 1].payCents).slice(0, MAX_MENU);
    menu.forEach((item, i) => { item.id = `offer-${i + 1}`; });
    if (!menu.length) notes.push('No perk fits this debt and tier.');
  }

  return {
    clientId: m.client.id, clientName: m.client.name, contacts: m.client.contacts,
    tier: assessment.tier, risk: assessment.risk,
    totalDueCents: totalDue, offerableDueCents: offerableDue, budgetCents,
    invoices: m.invoices, menu, activeOffers: m.activeOffers, notes,
    memory: m.memory ?? EMPTY_MEMORY,
    autoApproveUnderCents: limits.autoApproveUnderCents, maxPromiseDays: limits.maxPromiseDays,
    timeZone: m.client.timeZone ?? 'America/New_York',
    builtAt: now.toISOString(), expiresAt: new Date(now.getTime() + DAY_MS).toISOString(),
  };
}
