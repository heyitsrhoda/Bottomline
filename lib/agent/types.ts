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
