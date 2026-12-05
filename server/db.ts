// MongoDB data layer. Every collection is loaded into memory at start; the server works on that copy and
// commit() writes back whatever changed, all collections in ONE transaction (payment → invoice → offer land together).
// MongoDB is the record: restart the server and everything is read back from it.
// One server process owns the data. Another service may read the collections freely, but should write through the HTTP API.
import { MongoClient, type Db } from 'mongodb';
import type { Limits, NewsSignal, OfferType, Perk } from '../lib/agent/types.ts';
import type { NegotiatorSession } from '../lib/agent/negotiator.ts';
import type { OfferStatus } from '../lib/agent/payments.ts';
import type { CallAnalysis } from '../lib/agent/postcall.ts';

export interface Settings { id: 'main'; owner: { name: string; business: string }; limits: Limits }
export interface ClientDoc {
  id: string; name: string; contactName: string; contactFull: string;
  displayEmail: string;      // shown in the UI
  email: string;             // where emails really go (DEMO_CLIENT_EMAIL)
  phone: string;             // where calls really go (DEMO_CLIENT_PHONE)
  timeZone: string;
  paused: boolean; doNotCall: boolean; consent: { calls: boolean; email: boolean };
  tip: string; expect: boolean;
  /** Cited news from You.com, refreshed at most once a day. Feeds the risk score only. */
  news?: { signals: NewsSignal[]; fetchedAt: string };
}
export interface InvoiceDoc { id: string; clientId: string; amountCents: number; paidCents: number; dueDate: string; status: 'open' | 'paid' | 'void'; disputed?: boolean; remindersSent: number; statusNote?: string; paidOn?: string | null }
/** receivedOn is the day the money arrived (YYYY-MM-DD); recordedAt is when it was entered. */
export interface PaymentDoc { id: string; invoiceId: string; clientId: string; amountCents: number; receivedOn: string; recordedAt: string; via: 'manual' | 'simulated' | 'seed' }
export type PerkDoc = Perk;
export interface OfferDoc {
  id: string; clientId: string; invoiceIds: string[];
  kind: 'perk' | 'early_pay_discount' | 'next_invoice_credit';
  /** proposed (waiting for the owner) → approved (told to the client) → accepted → earned → fulfilled; or expired. */
  status: OfferStatus;
  payCents: number; deadline: string; createdAt: string;
  percent?: number; perkId?: string; perkName?: string; sayAs?: string; costCents?: number;
  source: 'email' | 'call' | 'approval' | 'seed'; callId?: string; earnedAt?: string; fulfilledAt?: string;
}
export interface CallDoc {
  id: string; clientId: string; channel: 'voice' | 'simulator'; status: 'in_progress' | 'done';
  startedAt: string; endedAt?: string; answeredBy?: 'human' | 'machine' | 'no_answer';
  outcome?: string; summary?: string; extracted?: CallAnalysis; needsReview?: boolean; mismatches?: string[];
  recordingUrl?: string; provider?: string; providerCallId?: string; model?: string;
  session: NegotiatorSession;
}
export interface ApprovalDoc {
  id: string; invoiceId: string; clientId: string;
  ask: string; askBy: string; askAt: string; why: string; reply: string;
  offer: { type: OfferType; percent: number; deadline: string | null; reason: string; payNowCents: number | null };
  /** Set when the request came out of a call: approving it does not send an email. */
  callId?: string; offerId?: string; promise?: { amountCents: number; date: string };
}
export interface AuditDoc { id: string; at: string; label: string; action: string; client: string; reason: string; dec: 'Auto' | 'Asked' | 'Blocked'; feed: string; clientId?: string; callId?: string; rules?: string[] }
export interface QueueDoc { id: string; clientId: string; dueAt: string; reason: 'overdue' | 'callback' | 'promise_follow_up' | 'retry' | 'offer_approved'; status: 'pending' | 'done' | 'cancelled'; createdAt: string; note?: string; callId?: string }
export interface MessageDoc { id: string; clientId: string; k: 'agent' | 'client' | 'sys'; at: string; who?: string; t: string; q?: string; t2?: string; ok?: boolean }
export interface OutboxDoc { id: string; at: string; to: string; subject: string; body: string; invoiceId: string; delivered: 'resend' | 'outbox-only'; writtenBy: 'claude' | 'template' | 'maya'; note?: string }
export interface PromiseDoc { id: string; clientId: string; amountCents: number; date: string; status: 'open' | 'kept' | 'broken'; createdAt: string; callId?: string }

export interface Data {
  settings: Settings[]; clients: ClientDoc[]; invoices: InvoiceDoc[]; payments: PaymentDoc[]; perks: PerkDoc[]; offers: OfferDoc[];
  calls: CallDoc[]; approvals: ApprovalDoc[]; audit: AuditDoc[]; call_queue: QueueDoc[]; messages: MessageDoc[]; outbox: OutboxDoc[]; promises: PromiseDoc[];
}
export const COLLECTIONS = ['settings', 'clients', 'invoices', 'payments', 'perks', 'offers', 'calls', 'approvals', 'audit', 'call_queue', 'messages', 'outbox', 'promises'] as const;
export const emptyData = (): Data => Object.fromEntries(COLLECTIONS.map((n) => [n, []])) as unknown as Data;

const INDEXES: Record<string, Record<string, 1 | -1>[]> = {
  invoices: [{ clientId: 1, status: 1 }], payments: [{ invoiceId: 1 }, { clientId: 1, receivedOn: 1 }], offers: [{ clientId: 1, status: 1 }],
  calls: [{ clientId: 1, startedAt: -1 }], audit: [{ at: -1 }], call_queue: [{ status: 1, dueAt: 1 }], messages: [{ clientId: 1, at: 1 }], promises: [{ clientId: 1, status: 1 }],
};

let mongo: MongoClient | null = null, mdb: Db;
let transactions = true;
/** What MongoDB holds right now, per collection: id → the document as JSON. */
const saved = new Map<string, Map<string, string>>();
let queue: Promise<void> = Promise.resolve();

export async function connect(): Promise<Data> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set. Copy .env.example to .env and point it at your MongoDB (see README → Setup).');
  mongo = new MongoClient(uri, { ignoreUndefined: true, serverSelectionTimeoutMS: 5000 });
  try { await mongo.connect(); } catch (e) { throw new Error(`Cannot reach MongoDB at MONGODB_URI: ${(e as Error).message}`); }
  mdb = mongo.db();
  for (const [name, list] of Object.entries(INDEXES)) for (const keys of list) await mdb.collection(name).createIndex(keys);
  const data = emptyData();
  for (const name of COLLECTIONS) {
    const docs = await mdb.collection(name).find().toArray();
    (data as any)[name] = docs.map(({ _id, ...rest }) => ({ id: String(_id), ...rest }));
    saved.set(name, new Map((data as any)[name].map((d: any) => [d.id, JSON.stringify(d)])));
  }
  return data;
}
export const dbName = () => mdb?.databaseName ?? '';
export const close = async () => { await queue; await mongo?.close(); };

/** Writes every change since the last persist. Calls are queued, so writes never interleave. */
export function persist(data: Data): Promise<void> {
  // Snapshot now, synchronously: later changes belong to the next persist.
  const ops: { name: string; write: any[]; after: Map<string, string> }[] = [];
  for (const name of COLLECTIONS) {
    const before = saved.get(name) ?? new Map(), after = new Map<string, string>(), write: any[] = [];
    for (const doc of (data as any)[name] as { id: string }[]) {
      const json = JSON.stringify(doc); after.set(doc.id, json);
      if (before.get(doc.id) !== json) { const { id, ...rest } = JSON.parse(json); write.push({ replaceOne: { filter: { _id: id }, replacement: rest, upsert: true } }); }
    }
    for (const id of before.keys()) if (!after.has(id)) write.push({ deleteOne: { filter: { _id: id } } });
    if (write.length) ops.push({ name, write, after });
    saved.set(name, after);
  }
  if (!ops.length) return queue;
  queue = queue.then(async () => {
    const run = async (session?: any) => { for (const o of ops) await mdb.collection(o.name).bulkWrite(o.write, { session, ordered: true }); };
    if (transactions) {
      const session = mongo!.startSession();
      try { await session.withTransaction(() => run(session)); return; }
      catch (e: any) {
        if (e?.code !== 20 && !/replica set|Transaction numbers/i.test(String(e?.message))) throw e;
        transactions = false;
        console.warn('[mongo] This MongoDB is not a replica set, so writes are not wrapped in a transaction. Use a replica set (see README) for all-or-nothing payments.');
      } finally { await session.endSession(); }
    }
    await run();
  }).catch((e) => { console.error('[mongo] write failed:', e.message); });
  return queue;
}
