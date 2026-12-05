// Demo data. The source is db/seed.sql (written to match the design screens): this file reads its INSERT statements
// and turns them into MongoDB documents, so the two can never drift apart. The seed's "today" is 2026-12-05; every
// date is shifted by the same number of days so the demo always looks current.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLECTIONS, emptyData, type Data } from './db.ts';
import { DAY_MS } from '../lib/rules.ts';
import { generateContracts } from './contracts.ts';

const DB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db');
/** 'design' is db/seed.sql, written to match the design screens. 'construction' is db/seed-construction.sql: Halden Supply as a building-materials supplier, 50 customers. */
export type Dataset = 'design' | 'construction';
const JSON_COLUMNS = new Set(['required_conditions', 'banned_actions', 'evidence', 'body', 'args']);
/** Column defaults from db/schema.sql for the columns the INSERTs leave out. */
const DEFAULTS: Record<string, Record<string, unknown>> = {
  customers: { preferred_channel: 'email', created_at: '2026-09-01 09:00:00' },
  perks: { active: true },
  sales_orders: { status: 'active' },
  policy: { updated_at: '2026-12-01 09:00:00' },
  news_flags: { created_at: '2026-12-05 10:00:00' },
  promises: { resolved_at: null, memory_synced_at: null },
  approvals: { exception_cents: 0, decided_by: null, decision_reason: null, decided_at: null },
  attack_scripts: { added_at: '2026-12-05 09:30:00' },
};

/** Reads `INSERT INTO t (a, b) VALUES (...), (...);` statements. Handles strings with '' escapes, numbers, NULL, TRUE, FALSE. */
export function parseInserts(sql: string): { table: string; rows: Record<string, unknown>[] }[] {
  const out: { table: string; rows: Record<string, unknown>[] }[] = [];
  const text = sql.replace(/^\s*--.*$/gm, '');
  const head = /INSERT INTO (\w+) \(([^)]+)\) VALUES/g;
  for (let m = head.exec(text); m; m = head.exec(text)) {
    const cols = m[2].split(',').map((c) => c.trim()), rows: Record<string, unknown>[] = [];
    let i = head.lastIndex, row: unknown[] | null = null, tok = '', quoted = false;
    const push = () => {
      const t = tok.trim(); tok = '';
      row!.push(quoted ? t : t === 'NULL' ? null : t === 'TRUE' ? true : t === 'FALSE' ? false : Number(t));
      quoted = false;
    };
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'") { // a string literal
        let s = ''; i++;
        for (; i < text.length; i++) { if (text[i] === "'") { if (text[i + 1] === "'") { s += "'"; i++; } else break; } else s += text[i]; }
        tok = s; quoted = true;
      } else if (ch === '(' && !row) row = [];
      else if (ch === ',' && row) push();
      else if (ch === ')' && row) { push(); rows.push(Object.fromEntries(cols.map((c, k) => [c, row![k]]))); row = null; }
      else if (ch === ';' && !row) break;
      else if (row) tok += ch;
    }
    out.push({ table: m[1], rows });
  }
  return out;
}

export function seed(now = new Date(), dataset: Dataset = 'design'): Data {
  const d = emptyData();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const shift = Math.round((today.getTime() - new Date(2026, 11, 5).getTime()) / DAY_MS);
  const ymd = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  /** '2026-12-05' stays a date; '2026-12-05 10:02:00' (local time) becomes an ISO timestamp. Both move with today. */
  const date = (v: unknown): unknown => {
    if (typeof v !== 'string') return v;
    let m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return ymd(new Date(+m[1], +m[2] - 1, +m[3] + shift));
    m = v.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3] + shift, +m[4], +m[5], +m[6]).toISOString() : v;
  };
  const dates = (v: unknown): unknown => Array.isArray(v) ? v.map(dates) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dates(x)])) : date(v);

  for (const { table, rows } of parseInserts(readFileSync(join(DB_DIR, dataset === 'construction' ? 'seed-construction.sql' : 'seed.sql'), 'utf8'))) {
    if (!(COLLECTIONS as readonly string[]).includes(table)) throw new Error(`db/seed.sql inserts into an unknown table: ${table}`);
    for (const r of rows) {
      const doc: Record<string, unknown> = { ...DEFAULTS[table], ...r };
      for (const k of Object.keys(doc)) doc[k] = dates(JSON_COLUMNS.has(k) && (k !== 'body' || table === 'mandates') && typeof doc[k] === 'string' ? JSON.parse(doc[k] as string) : doc[k]);
      if (table === 'tiers') doc.id = doc.tier;
      if (table === 'attack_results') doc.id = `${doc.run_id}:${doc.script_id}`;
      (d as any)[table].push(doc);
    }
  }

  // Not in db/seed.sql, but on the Customers screen: each customer's record of past promises.
  const past = (customer: string, invoice: string, kept: number, broken: number) => {
    for (let k = 0; k < kept + broken; k++) {
      const pay_by = date(`2026-${String(6 + k).padStart(2, '0')}-15`) as string, inv = d.invoices.find((i) => i.id === invoice);
      if (!inv) return;
      d.promises.push({ id: `prm_hist_${customer}_${k + 1}`, invoice_id: invoice, conversation_id: null, amount_cents: inv.amount_cents, pay_by, status: k < kept ? 'kept' : 'broken', recorded_at: date(`2026-${String(6 + k).padStart(2, '0')}-08 10:00:00`) as string, resolved_at: `${pay_by}T17:00:00.000Z`, memory_synced_at: null });
    }
  };
  past('brightline', 'INV-2052', 3, 0); past('kestrel', 'INV-2011', 2, 0); past('mesa', 'INV-2024', 1, 1); past('lumen', 'INV-2030', 1, 1); past('oakhurst', 'INV-1987', 0, 2);
  if (dataset === 'construction') {
    // What each invoice was for ("materials, job") is only in the MongoDB mock files; the contracts are built from it.
    const mock = join(DB_DIR, 'mock', 'invoices.json');
    if (existsSync(mock)) { const about = new Map<string, string>((JSON.parse(readFileSync(mock, 'utf8')) as any[]).map((x) => [x._id, x.description])); for (const i of d.invoices) if (about.has(i.id)) (i as any).description = about.get(i.id); }
  }
  // A data set without contracts gets them generated from its customers and invoices.
  if (!d.sales_orders.length) generateContracts(d, ymd(today));
  return d;
}
