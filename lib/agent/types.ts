// Shared types. Money is always integer cents so no amount is ever a float.
export type Cents = number;

export interface Client {
  id: string;
  name: string;
  contactName?: string;
}

export type AdjustmentKind = 'early_pay_discount' | 'next_invoice_credit';

export interface InvoiceAdjustment {
  kind: AdjustmentKind;
  percent: number;
  status: 'offered' | 'accepted' | 'applied';
}

export interface Invoice {
  id: string;
  clientId: string;
  amountCents: Cents;
  dueDate: string; // ISO date
  status: 'open' | 'paid' | 'void';
  disputed?: boolean;
  /** Discounts or credits already offered/applied on THIS invoice. */
  adjustments?: InvoiceAdjustment[];
}

/** One earlier invoice for the same client (never the invoice being negotiated). */
export interface PastInvoice {
  invoiceId: string;
  amountCents: Cents;
  dueDate: string;
  paidDate: string | null; // null = still unpaid
}

export interface ClientHistory {
  clientId: string;
  pastInvoices: PastInvoice[];
  /** Next-invoice credits this client has ever been given (offered, earned or applied). */
  creditsReceived: number;
  /** Last time the agent made this client any offer (credit or discount). */
  lastOfferAt: string | null;
  source: 'cognee' | 'mongo';
}

export interface Limits {
  nextInvoiceCredit: {
    enabled: boolean;
    maxPercent: number;
    onlyRepeatClients: boolean;
    oncePerClient: boolean;
    payWithinHours: number;
  };
  earlyPayDiscount: {
    enabled: boolean;
    maxPercent: number;
    payWithinHours: number;
  };
  /** Offers on invoices at or above this amount always go to the owner. */
  autoApproveUnderCents: Cents;
  /** No new offer if the client got one within this many days. */
  offerCooldownDays: number;
  /** Free perks in exchange for paying part or all of the debt. */
  perks: {
    enabled: boolean;
    /** A perk's cost to us may be at most this percent of the payment it rewards. */
    budgetPercent: number;
    /** The client has this many days to get the money to us. */
    payWithinDays: number;
  };
  /** A promise to pay further out than this goes to the owner. */
  maxPromiseDays: number;
  /** When and how often the agent may phone a client. */
  calls: CallRules;
}

export interface CallRules {
  startHour: number; // local hour in the client's time zone, inclusive
  endHour: number;   // exclusive
  maxPerDay: number;
  maxPerWeek: number;
  maxUnansweredInRow: number;
}

// ---------- assessment, perks and the mandate ----------
export type Risk = 'low' | 'medium' | 'high';
/** Lowest to highest. A perk open to a tier is also open to every tier above it. */
export const TIERS = ['watch', 'new', 'standard', 'preferred'] as const;
export type Tier = (typeof TIERS)[number];

/** One cited news item about the client (from You.com search), classified by keyword in code. */
export interface NewsSignal {
  kind: 'negative' | 'positive';
  label: string; // the keyword group that matched, e.g. "layoffs"
  title: string;
  url: string;
  publishedAt?: string;
}

export interface Assessment {
  tier: Tier;
  risk: Risk;
  /** Invoiced in the last 365 days. */
  valueCents: Cents;
  invoices: number;
  onTimeShare: number;
  avgDaysLate: number;
  reasons: string[];
  news: NewsSignal[];
}

export interface Perk {
  id: string;
  name: string;
  description?: string;
  /** How the agent names the perk out loud. */
  sayAs: string;
  /** What the perk costs us. */
  costCents: Cents;
  minPayCents: Cents;
  minPayPercentOfDebt: number;
  tiers: Tier[];
  maxPerClient: number;
  active: boolean;
}

/** One thing the agent is allowed to offer: "pay at least X by D and get P". */
export interface MenuItem {
  id: string;
  perkId: string;
  perkName: string;
  sayAs: string;
  costCents: Cents;
  payCents: Cents;
  invoiceIds: string[];
  deadline: string; // ISO timestamp; met when the money arrives on or before that day
}

export interface MandateInvoice { id: string; balanceCents: Cents; amountCents: Cents; dueDate: string; daysOverdue: number; disputed: boolean }
export interface ActiveOffer { id: string; kind: 'perk' | 'early_pay_discount' | 'next_invoice_credit'; label: string; payCents: Cents; percent?: number; deadline: string; invoiceIds: string[] }

export interface ClientMemoryNotes {
  lastCalls: { at: string; outcome: string; summary: string }[];
  unkeptPromises: { amountCents: Cents; date: string }[];
  openPromises: { amountCents: Cents; date: string }[];
  objections: string[];
  bestTime: string | null;
  /** Free-text recall from Cognee. Never a source of numbers. */
  notes: string[];
}

/** Everything the agent may do for one client in one conversation. Built by code before the conversation starts. */
export interface Mandate {
  clientId: string;
  clientName: string;
  /** Names the agent may accept as "the right person". */
  contacts: string[];
  tier: Tier;
  risk: Risk;
  totalDueCents: Cents;
  /** Debt on invoices that are not disputed. */
  offerableDueCents: Cents;
  budgetCents: Cents;
  invoices: MandateInvoice[];
  menu: MenuItem[];
  activeOffers: ActiveOffer[];
  /** Why the menu is what it is (shown to the owner, never read out). */
  notes: string[];
  memory: ClientMemoryNotes;
  autoApproveUnderCents: Cents;
  maxPromiseDays: number;
  timeZone: string;
  builtAt: string;
  expiresAt: string;
}

export type OfferType = 'next_invoice_credit' | 'early_pay_discount' | 'none';

export interface Offer {
  type: OfferType;
  percent: number;
  deadline: string | null; // ISO timestamp
  reason: string; // one plain sentence
  /** What the client pays now if they accept. Credit: full amount. Discount: discounted amount. */
  payNowCents: Cents | null;
}
