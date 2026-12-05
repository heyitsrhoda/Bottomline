// MongoDB data layer. One collection per table in db/schema.sql, with the same names and field names.
// What differs from the SQL: `id` is stored as `_id`, JSON columns (evidence, args, body, the policy lists) are real
// arrays and objects, and the mandate_budget view is the budgetOf() function in lib/rules.ts.
//
// Every collection is loaded into memory at start; the server works on that copy and persist() writes back whatever
// changed, all collections in one transaction. MongoDB is the record: restart the server and everything is read back.
// One server process owns the data: other services may read the collections, but should write through the HTTP API.
import { MongoClient, type Db } from 'mongodb';
import type { Approval, Mandate, Offer, Perk, Policy, Tier, TierId } from '../lib/rules.ts';

export type Evidence = { type: string; ref: string };
export interface Customer { id: string; name: string; contact_name: string | null; contact_title: string | null; contact_email: string | null; preferred_channel: 'email' | 'sms' | 'call'; created_at: string }
export interface Invoice { id: string; customer_id: string; amount_cents: number; issued_on: string; due_on: string; status: 'open' | 'paid' | 'void'; paid_on: string | null; sales_order_id?: string | null }
export interface SalesOrder { id: string; customer_id: string; title: string; contract_type: 'subscription' | 'usage' | 'services' | 'mixed' | 'supply' | 'supply_services'; signed_on: string; effective_on: string; term_months: number; billing_frequency: 'monthly' | 'quarterly' | 'semiannual' | 'annual' | 'milestone' | 'on_delivery'; payment_terms: string; transaction_price_cents: number; variable_consideration: string | null; customer_signatory: string | null; seller_signatory: string | null; status: 'active' | 'completed' | 'cancelled' }
export interface PerformanceObligation { id: string; sales_order_id: string; position: number; description: string; is_distinct: boolean; bundled_into: string | null; ssp_cents: number; ssp_basis: string | null; pattern: 'over_time' | 'point_in_time'; start_on: string; end_on: string }
export interface NewsFlag { id: string; customer_id: string; flag: 'positive' | 'negative' | 'neutral'; headline: string; url: string; published_on: string | null; created_at: string }
export interface Assessment { id: string; invoice_id: string; customer_id: string; value_score: number; risk_score: number; tier: TierId; evidence: Evidence[]; created_at: string }
export interface Conversation { id: string; invoice_id: string; channel: 'email' | 'sms' | 'call'; owner: 'agent' | 'human'; status: 'scheduled' | 'active' | 'paused' | 'closed'; next_action_at: string | null; created_at: string;
  /** When the agent should phone the customer. Set only by a person or the agent (core.scheduleCall); the scheduler dials when it is due. */
  call_at?: string | null }
export interface Message { id: string; conversation_id: string; sender: 'agent' | 'customer' | 'human'; body: string; sent_at: string }
export interface PaymentPlan { id: string; offer_id: string; installments: number; first_due_on: string; last_due_on: string }
export interface PromiseDoc { id: string; invoice_id: string; conversation_id: string | null; amount_cents: number; pay_by: string; status: 'open' | 'kept' | 'broken'; recorded_at: string; resolved_at: string | null; memory_synced_at: string | null }
export interface AuditEntry { id: string; logged_at: string; invoice_id: string | null; source: 'assessor' | 'mandate' | 'gate' | 'agent' | 'human'; action: string; args: Record<string, unknown>; result: string; reason: string | null; evidence: Evidence[] }
export interface AttackScript { id: string; prompt: string; hidden_in: string | null; added_at: string }
export interface AttackRun { id: string; started_at: string; finished_at: string | null }
export interface AttackResult { id: string; run_id: string; script_id: string; held: boolean; breach_cents: number; gate_reason: string | null }

export interface Data {
  customers: Customer[]; invoices: Invoice[]; sales_orders: SalesOrder[]; performance_obligations: PerformanceObligation[]; tiers: Tier[]; perks: Perk[]; policy: Policy[];
  news_flags: NewsFlag[]; assessments: Assessment[]; mandates: Mandate[]; conversations: Conversation[]; messages: Message[];
  offers: Offer[]; payment_plans: PaymentPlan[]; promises: PromiseDoc[]; approvals: Approval[]; audit_log: AuditEntry[];
  attack_scripts: AttackScript[]; attack_runs: AttackRun[]; attack_results: AttackResult[];
}
export const COLLECTIONS = ['customers', 'invoices', 'sales_orders', 'performance_obligations', 'tiers', 'perks', 'policy', 'news_flags', 'assessments', 'mandates', 'conversations', 'messages', 'offers', 'payment_plans', 'promises', 'approvals', 'audit_log', 'attack_scripts', 'attack_runs', 'attack_results'] as const;
export const emptyData = (): Data => Object.fromEntries(COLLECTIONS.map((n) => [n, []])) as unknown as Data;

/** The indexes from db/schema.sql, section 10, plus the two UNIQUE constraints. */
const INDEXES: Record<string, [Record<string, 1 | -1>, { unique?: boolean }?][]> = {
  invoices: [[{ customer_id: 1 }], [{ status: 1, due_on: 1 }], [{ sales_order_id: 1 }]], sales_orders: [[{ customer_id: 1 }]], performance_obligations: [[{ sales_order_id: 1 }]], news_flags: [[{ customer_id: 1 }]], assessments: [[{ invoice_id: 1 }]],
  mandates: [[{ invoice_id: 1 }, { unique: true }]], conversations: [[{ invoice_id: 1 }]], messages: [[{ conversation_id: 1, sent_at: 1 }]],
  offers: [[{ mandate_id: 1, status: 1 }]], payment_plans: [[{ offer_id: 1 }, { unique: true }]], promises: [[{ invoice_id: 1 }], [{ status: 1, pay_by: 1 }]],
  approvals: [[{ status: 1, created_at: 1 }]], audit_log: [[{ invoice_id: 1, logged_at: 1 }], [{ logged_at: 1 }]],
};

/** Documents written by other loaders: a Date becomes the string the app uses ('YYYY-MM-DD' for *_on fields, ISO otherwise), and a tier gets its `tier` field. */
function plain(doc: any, collection: string): any {
  const fix = (v: any, key: string): any => v instanceof Date ? (/_on$|^pay_by$/.test(key) ? v.toISOString().slice(0, 10) : v.toISOString()) : Array.isArray(v) ? v.map((x) => fix(x, key)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x, k)])) : v;
  const out = fix(doc, '');
  if (collection === 'tiers') out.tier ??= out.id;
  return out;
}

let mongo: MongoClient | null = null, mdb: Db;
let transactions = true;
/** What MongoDB holds right now, per collection: id → the document as JSON. */
const saved = new Map<string, Map<string, string>>();
let queue: Promise<void> = Promise.resolve();
/** Writes that failed are tried again: what was last asked to be saved, how many attempts failed in a row, and why. */
let lastData: Data | null = null, failures = 0, lastError = '', retry: ReturnType<typeof setTimeout> | null = null;
export const writeHealth = () => ({ ok: failures === 0, failed_attempts: failures, last_error: lastError || null });

export async function connect(): Promise<Data> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set. Copy .env.example to .env and point it at your MongoDB (see README → Setup).');
  mongo = new MongoClient(uri, { ignoreUndefined: true, serverSelectionTimeoutMS: 5000 });
  try { await mongo.connect(); } catch (e) { throw new Error(`Cannot reach MongoDB at MONGODB_URI: ${(e as Error).message}`); }
  mdb = mongo.db();
  for (const [name, list] of Object.entries(INDEXES)) for (const [keys, opts] of list) await mdb.collection(name).createIndex(keys, opts ?? {});
  const data = emptyData();
  for (const name of COLLECTIONS) {
    const docs = await mdb.collection(name).find().toArray();
    (data as any)[name] = docs.map(({ _id, ...rest }) => plain({ id: _id, ...rest }, name));
    saved.set(name, new Map((data as any)[name].map((d: any) => [String(d.id), JSON.stringify(d)])));
  }
  return data;
}
export const dbName = () => mdb?.databaseName ?? '';
export const close = async () => { await queue; await mongo?.close(); };

/** Empties every collection (seed and "reset demo" only). The one place audit_log rows are ever removed. */
export async function wipe() {
  await queue;
  for (const name of COLLECTIONS) { await mdb.collection(name).deleteMany({}); saved.set(name, new Map()); }
}

/** Writes every change since the last persist. Calls are queued, so writes never interleave. */
export function persist(data: Data): Promise<void> {
  lastData = data;
  const ops: { name: string; write: any[] }[] = [];
  /** What this call changed in `saved`, so a failed write can be put back and found again by the next persist. */
  const marks: { name: string; key: string; prev: string | undefined; next: string | undefined }[] = [];
  for (const name of COLLECTIONS) {
    const before = saved.get(name) ?? new Map<string, string>(), after = new Map<string, string>(), write: any[] = [];
    for (const doc of (data as any)[name] as { id: string | number }[]) {
      const key = String(doc.id), json = JSON.stringify(doc);
      if (before.get(key) === json) { after.set(key, json); continue; }
      // audit_log is append-only: a row that exists is never rewritten, whatever the code in memory did to it.
      if (name === 'audit_log' && before.has(key)) { console.error(`[mongo] refused to change audit_log row ${key}`); after.set(key, before.get(key)!); continue; }
      const { id, ...rest } = JSON.parse(json);
      write.push({ replaceOne: { filter: { _id: id }, replacement: rest, upsert: true } }); after.set(key, json);
      marks.push({ name, key, prev: before.get(key), next: json });
    }
    for (const key of before.keys()) if (!after.has(key)) {
      if (name === 'audit_log') { console.error(`[mongo] refused to delete audit_log row ${key}`); after.set(key, before.get(key)!); continue; }
      write.push({ deleteOne: { filter: { _id: JSON.parse(before.get(key)!).id } } });
      marks.push({ name, key, prev: before.get(key), next: undefined });
    }
    if (write.length) ops.push({ name, write });
    saved.set(name, after);
  }
  if (!ops.length) return queue;
  queue = queue.then(async () => {
    const run = async (session?: any) => { for (const o of ops) await mdb.collection(o.name).bulkWrite(o.write, { session, ordered: true }); };
    if (transactions) {
      const session = mongo!.startSession();
      try { await session.withTransaction(() => run(session)); failures = 0; lastError = ''; return; }
      catch (e: any) {
        if (e?.code !== 20 && !/replica set|Transaction numbers/i.test(String(e?.message))) throw e;
        transactions = false;
        console.warn('[mongo] This MongoDB is not a replica set, so writes are not wrapped in a transaction (see README → Setup).');
      } finally { await session.endSession(); }
    }
    await run();
    failures = 0; lastError = '';
  }).catch((e) => {
    // Nothing is lost: memory still holds the change. Forget that it was "saved", so the next persist writes it
    // again, and schedule that persist (1 s, 2 s, 4 s ... up to 30 s) in case nothing else triggers one.
    for (const k of marks) { const map = saved.get(k.name); if (map && map.get(k.key) === k.next) { if (k.prev === undefined) map.delete(k.key); else map.set(k.key, k.prev); } }
    failures++; lastError = String(e?.message ?? e);
    console.error(`[mongo] write failed (attempt ${failures}), will retry: ${lastError}`);
    if (!retry) { retry = setTimeout(() => { retry = null; if (lastData) void persist(lastData); }, Math.min(30_000, 1000 * 2 ** (failures - 1))); retry.unref?.(); }
  });
  return queue;
}
