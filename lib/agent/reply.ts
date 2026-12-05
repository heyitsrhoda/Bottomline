// Builds the reply prompt for negotiation intents. The model writes the words; code writes the numbers.
import type { Client, ClientHistory, Invoice, Limits, Offer } from './types.ts';
import { chooseOffer } from './offers.ts';
import { decide, type PolicyResult } from './policy.ts';
import { formatDeadline, formatMoney } from './money.ts';

export const OFFER_INSTRUCTION =
  'Politely decline anything above the offer. Present the offer once, clearly, with the exact percent and deadline from the data provided. Never change the numbers. Keep it under 100 words and warm.';

export const NEGOTIATION_INTENTS = ['discount_request', 'extension_request', 'payment_plan_request'] as const;
export type NegotiationIntent = (typeof NEGOTIATION_INTENTS)[number];
export const isNegotiationIntent = (i: string): i is NegotiationIntent =>
  (NEGOTIATION_INTENTS as readonly string[]).includes(i);

/** Placeholders the model must copy verbatim; code swaps in the real values. */
export const SLOTS = {
  percent: '[[OFFER_PERCENT]]',
  deadline: '[[OFFER_DEADLINE]]',
  payNow: '[[PAY_NOW_AMOUNT]]',
  invoiceAmount: '[[INVOICE_AMOUNT]]',
} as const;

export interface PromptInput {
  intent: NegotiationIntent;
  clientMessage: string;
  client: Client;
  invoice: Invoice;
  offer: Offer;
  ownerName: string;
}

export function buildReplyPrompt(p: PromptInput): { system: string; user: string } {
  const offerData =
    p.offer.type === 'none'
      ? 'OFFER: none. Do not offer any discount, credit or new deadline. Say the owner will follow up personally.'
      : [
          `OFFER TYPE: ${p.offer.type === 'next_invoice_credit' ? 'Pay the full invoice amount now, get a credit on the NEXT invoice' : 'Discount on this invoice if paid early'}`,
          `OFFER PERCENT: ${SLOTS.percent}`,
          `PAY BY: ${SLOTS.deadline}`,
          `AMOUNT TO PAY NOW: ${SLOTS.payNow}`,
          `INVOICE AMOUNT: ${SLOTS.invoiceAmount}`,
        ].join('\n');

  const system = [
    `You write payment replies on behalf of ${p.ownerName}, a small business owner.`,
    p.offer.type === 'none' ? 'Politely decline. Keep it under 100 words and warm.' : OFFER_INSTRUCTION,
    `Write every number by copying the placeholders exactly as given (${Object.values(SLOTS).join(', ')}). Do not write any other percentages, dollar amounts or dates.`,
    'Never threaten legal action or collections, and never mention other clients.',
  ].join('\n');

  const user = [
    `Client: ${p.client.name}${p.client.contactName ? ` (${p.client.contactName})` : ''}`,
    `Invoice: ${p.invoice.id}`,
    `Client's message (${p.intent}): """${p.clientMessage}"""`,
    '',
    offerData,
  ].join('\n');

  return { system, user };
}

export function slotValues(offer: Offer, invoice: Invoice, timeZone?: string): Record<string, string> {
  return {
    [SLOTS.percent]: `${offer.percent}%`,
    [SLOTS.deadline]: offer.deadline ? formatDeadline(offer.deadline, timeZone) : '',
    [SLOTS.payNow]: formatMoney(offer.payNowCents ?? invoice.amountCents),
    [SLOTS.invoiceAmount]: formatMoney(invoice.amountCents),
  };
}

export function fillSlots(text: string, values: Record<string, string>): string {
  let out = text;
  for (const [slot, v] of Object.entries(values)) out = out.split(slot).join(v);
  return out;
}

/**
 * Checks the model kept to the placeholders: no leftover slots, no percent or dollar
 * figure it invented. Returns the problems found (empty = safe to send).
 */
export function checkDraft(raw: string, offer: Offer): string[] {
  const problems: string[] = [];
  const stripped = Object.values(SLOTS).reduce((t, s) => t.split(s).join(''), raw);
  const pct = stripped.match(/\d+(?:\.\d+)?\s?%/g);
  const usd = stripped.match(/\$\s?\d[\d,]*(?:\.\d+)?/g);
  if (pct) problems.push(`Model wrote its own percentage: ${pct.join(', ')}`);
  if (usd) problems.push(`Model wrote its own amount: ${usd.join(', ')}`);
  if (offer.type !== 'none' && !raw.includes(SLOTS.percent)) problems.push('Offer percent is missing.');
  if (offer.type !== 'none' && !raw.includes(SLOTS.deadline)) problems.push('Offer deadline is missing.');
  return problems;
}

export interface DraftResult {
  offer: Offer;
  policy: PolicyResult | null;
  reply: string;
  problems: string[];
}

/** Classifier output → chooseOffer → policy → prompt → model → code-filled reply. */
export async function draftNegotiationReply(args: {
  intent: string;
  clientMessage: string;
  requestedPercent?: number;
  client: Client;
  invoice: Invoice;
  history: ClientHistory;
  limits: Limits;
  ownerName: string;
  generate: (prompt: { system: string; user: string }) => Promise<string>;
  now?: Date;
  timeZone?: string;
}): Promise<DraftResult | null> {
  if (!isNegotiationIntent(args.intent)) return null;
  let offer = chooseOffer(args.client, args.invoice, args.history, args.limits, args.now);
  const policy =
    offer.type === 'none'
      ? null
      : decide(
          { kind: offer.type, percent: offer.percent, requestedPercent: args.requestedPercent },
          { client: args.client, invoice: args.invoice, history: args.history, now: args.now, timeZone: args.timeZone },
          args.limits,
        );
  // A blocked offer is never presented; the reply just declines and the owner follows up.
  if (policy?.decision === 'blocked') {
    offer = { type: 'none', percent: 0, deadline: null, reason: policy.reasons.join(' '), payNowCents: null };
  }
  const prompt = buildReplyPrompt({ ...args, intent: args.intent, offer });
  const raw = await args.generate(prompt);
  const problems = checkDraft(raw, offer);
  const reply = fillSlots(raw, slotValues(offer, args.invoice, args.timeZone));
  return { offer, policy, reply, problems };
}
