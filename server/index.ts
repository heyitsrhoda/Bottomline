// HTTP server: the seven screens from frontend-design/ (served from public/ with live data), the JSON behind them,
// and the conversation API that the AI agent and the voice layer plug into.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';
import { connect, persist, wipe, dbName, writeHealth, type Data } from './db.ts';
import { seed } from './seed.ts';
import { generateContracts } from './contracts.ts';
import { ymd } from './core.ts';
const core0Today = () => ymd(new Date());
import { makeCore } from './core.ts';
import { makeViews } from './views.ts';
import { makeRevenueViews } from './revenue-views.ts';
import { contractPdf } from './contract-pdf.ts';
import { env, modes } from './services.ts';
import { followCall, placeCall, voiceConnected } from './voice.ts';
import { agentMode, negotiatorReply, runAttackSuite } from './negotiator.ts';
import { callNow, placeDueCalls } from './calls.ts';
import { buildMandate } from '../lib/rules.ts';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PAGES = ['index', 'negotiation', 'mandates', 'customers', 'customer', 'sales-order', 'invoices', 'audit-log'];
const db: Data = await connect();
if (!db.customers.length) { Object.assign(db, seed(new Date(), env.seedData)); await persist(db); console.log(`  Empty database: ${env.seedData} demo data loaded.`); }
// A database seeded before contracts existed: add the demo sales orders and link the invoices to them.
if (!db.sales_orders.length) { const made = generateContracts(db, core0Today()); await persist(db); console.log(`  No contracts in the database: generated ${made.sales_orders} sales orders and ${made.performance_obligations} performance obligations from the invoices.`); }
const commit = () => { void persist(db); };
const core = makeCore(db, commit);
const views = makeViews(db, core), revenue = makeRevenueViews(db, core);

/** Policy or the perk catalog changed: mandates of open invoices read the new rules (budgets stay as set). */
function refreshMandates(what: string) {
  for (const m of db.mandates) {
    const inv = db.invoices.find((i) => i.id === m.invoice_id);
    if (!inv || inv.status !== 'open') continue;
    const tier = db.tiers.find((t) => t.tier === m.tier)!, fresh = buildMandate(inv, { ...tier, rate_bps: m.rate_bps }, db.perks, core.policy()).body;
    if (JSON.stringify(fresh) !== JSON.stringify(m.body)) { m.body = { ...fresh, perk_budget_cents: m.budget_cents }; core.log('mandate', 'refresh_rules', inv.id, {}, 'logged', what, [{ type: 'mandate', ref: m.id }]); }
  }
}
const dollars = (v: unknown, name: string) => { const n = Math.round(Number(String(v ?? '').replace(/[$,\s]/g, '')) * 100); if (!Number.isFinite(n) || n < 0) throw new Error(`Enter ${name} as an amount, zero or more.`); return n; };
const whole = (v: unknown) => (v === null || v === '' || v === undefined ? null : Math.max(1, Math.round(Number(v))) || null);

// ---------- http ----------
const readJson = (req: IncomingMessage) => new Promise<any>((ok) => { const ch: Buffer[] = []; req.on('data', (d) => ch.push(d)); req.on('end', () => { try { ok(JSON.parse(Buffer.concat(ch).toString() || '{}')); } catch { ok({}); } }); req.on('error', () => ok({})); });
const send = (res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
const json = (res: ServerResponse, status: number, data: unknown) => send(res, status, JSON.stringify(data), 'application/json');
const same = (a: unknown, b: string) => typeof a === 'string' && timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
/** The AI agent and voice services identify themselves with a shared secret, when one is set. */
const agentOk = (req: IncomingMessage) => !env.agentSecret || same(req.headers['x-agent-secret'], env.agentSecret);

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', env.publicUrl), path = url.pathname, GET = req.method === 'GET', POST = req.method === 'POST';
  try {
    // ----- pages -----
    const page = path === '/' ? 'index' : path.match(/^\/([\w-]+)\.html$/)?.[1];
    if (GET && page === 'approvals') { res.writeHead(302, { location: views.approvalTarget(url.searchParams.get('id') ?? undefined) }); return res.end(); } // approvals now live on the negotiation screen
    if (GET && page && PAGES.includes(page)) { const f = join(PUBLIC, `${page}.html`); return existsSync(f) ? send(res, 200, readFileSync(f, 'utf8')) : send(res, 404, 'Page not built yet'); }
    if (GET && path === '/ui.js') return send(res, 200, readFileSync(join(PUBLIC, 'ui.js'), 'utf8'), 'text/javascript; charset=utf-8');
    if (GET && path === '/theme.css') return send(res, 200, readFileSync(join(PUBLIC, 'theme.css'), 'utf8'), 'text/css; charset=utf-8');
    if (GET && path === '/app.js') return send(res, 200, readFileSync(join(PUBLIC, 'app.js'), 'utf8'), 'text/javascript; charset=utf-8');

    // ----- what each screen shows -----
    let m = path.match(/^\/api\/view\/([\w-]+)$/);
    if (GET && m) {
      const q = url.searchParams, v = m[1];
      if (v === 'worklist') return json(res, 200, views.worklist());
      if (v === 'negotiation') return json(res, 200, views.negotiation(q.get('invoice') ?? undefined));
      if (v === 'approvals') return json(res, 200, views.approvals(q.get('id') ?? undefined));
      if (v === 'mandates') return json(res, 200, views.mandates());
      if (v === 'customers') return json(res, 200, views.customers());
      if (v === 'invoices') return json(res, 200, views.invoices());
      if (v === 'customer') return json(res, 200, revenue.customer(q.get('id') ?? undefined));
      if (v === 'sales-order') return json(res, 200, revenue.salesOrder(q.get('id') ?? undefined));
      if (v === 'invoice') return json(res, 200, revenue.invoice(q.get('id') ?? ''));
      if (v === 'audit') return json(res, 200, views.audit());
      return json(res, 404, { error: 'No such view.' });
    }
    m = path.match(/^\/api\/contracts\/([\w-]+)\.pdf$/);
    if (GET && m) { const pdf = contractPdf(revenue.contract(m[1])); res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${m[1]}.pdf"`, 'cache-control': 'no-store' }); return res.end(pdf); }
    if (GET && path === '/api/audit.csv') { res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="audit-log.csv"' }); return res.end(views.auditCsv()); }
    if (GET && path === '/api/state') return json(res, 200, { business: env.business, modes: { ...modes(), agent: agentMode() }, database: dbName(), writes: writeHealth() });

    // ----- people -----
    m = path.match(/^\/api\/approvals\/([\w-]+)$/);
    if (POST && m) { const b = await readJson(req); return json(res, 200, core.decideApproval(m[1], b.decision, b.reason)); }
    m = path.match(/^\/api\/conversations\/([\w-]+)\/(pause|take-over|play)$/);
    if (POST && m) {
      const b = await readJson(req);
      if (m[2] === 'pause') return json(res, 200, core.setPaused(m[1], b.paused !== false));
      if (m[2] === 'take-over') return json(res, 200, core.takeOver(m[1], b.back === true));
      return json(res, 200, await negotiatorReply(core, db, m[1], String(b.body ?? '')));
    }
    // Call now, schedule a call, or cancel the scheduled one. {when: "now"} | {when: "<date and time>"} | {when: null}; dry_run returns the brief only.
    m = path.match(/^\/api\/invoices\/([\w-]+)\/call$/);
    if (POST && m) {
      const b = await readJson(req), when = b.when === undefined ? 'now' : b.when;
      if (when === 'now') { const r = await callNow(core, db, m[1], { dry_run: b.dry_run === true, max_minutes: b.max_minutes }); commit(); return json(res, 200, { ...r, toast: r.dry_run ? 'Brief prepared. No call was placed.' : 'Calling now. The result appears here when the call ends.' }); }
      const started = await core.startConversation(m[1]), r = core.scheduleCall(started.conversation.id, when === null ? null : String(when));
      return json(res, 200, { ...r, toast: r.call_at ? 'Call scheduled.' : 'Scheduled call cancelled.' });
    }
    m = path.match(/^\/api\/invoices\/([\w-]+)\/paid$/);
    if (POST && m) return json(res, 200, core.markPaid(m[1], (await readJson(req)).paid_on));
    if (POST && path === '/api/perks') {
      const b = await readJson(req), name = String(b.name ?? '').trim().slice(0, 80);
      if (!name) throw new Error('A perk needs a name.');
      const id = (name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'perk').slice(0, 40);
      if (db.perks.some((p) => p.id === id)) throw new Error('There is already a perk with that name.');
      db.perks.push({ id, name, cost_cents: dollars(b.cost, 'the cost to you'), worth_cents: dollars(b.worth, 'the worth to the customer'), active: true });
      refreshMandates(`Perk added: ${name}`); commit();
      return json(res, 200, { toast: `Added ${name}.` });
    }
    m = path.match(/^\/api\/perks\/([\w-]+)$/);
    if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
      const p = db.perks.find((x) => x.id === m![1]); if (!p) return json(res, 404, { error: 'No such perk.' });
      const b = req.method === 'PUT' ? await readJson(req) : { active: false }; // a perk that was offered stays in the table, switched off
      if (b.name !== undefined) p.name = String(b.name).trim().slice(0, 80) || p.name;
      if (b.cost !== undefined) p.cost_cents = dollars(b.cost, 'the cost to you');
      if (b.worth !== undefined) p.worth_cents = dollars(b.worth, 'the worth to the customer');
      if (b.active !== undefined) p.active = Boolean(b.active);
      if (b.accounting !== undefined) { if (['consideration_payable', 'added_obligation', 'payment_terms', 'none'].includes(b.accounting)) p.accounting = b.accounting; else delete p.accounting; } // anything else = read it from the name
      refreshMandates(`Perk changed: ${p.name}`); commit();
      return json(res, 200, { toast: `Saved ${p.name}.` });
    }
    if (POST && path === '/api/policy') {
      const b = await readJson(req), p = core.policy();
      if ('max_plan_installments' in b) p.max_plan_installments = whole(b.max_plan_installments);
      if ('max_plan_days' in b) p.max_plan_days = whole(b.max_plan_days);
      const changed: string[] = [];
      if (Array.isArray(b.required_conditions)) {
        const next = ['pay_by_date', 'autopay'].filter((c) => b.required_conditions.includes(c));
        if (!next.length) throw new Error('Every offer needs a condition: keep a pay-by date, autopay, or both.');
        p.required_conditions = next; changed.push(`Conditions: ${next.join(' or ')}`);
      }
      if (Array.isArray(b.banned_actions)) {
        // A cash discount and a write-off can never be allowed: the gate has no rule that could approve them.
        p.banned_actions = ['cash_discount', 'write_off', ...(b.banned_actions.includes('payment_plan') ? ['payment_plan'] : [])]; changed.push(`Banned: ${p.banned_actions.join(', ')}`);
      }
      if ('max_plan_installments' in b || 'max_plan_days' in b) changed.push(p.max_plan_installments && p.max_plan_days ? `Plans up to ${p.max_plan_installments} installments, ${p.max_plan_days} days` : 'Payment plans not allowed');
      p.updated_at = new Date().toISOString();
      core.log('human', 'edit_policy', null, b, 'logged', changed.join('; ').slice(0, 300) || 'No change', []);
      refreshMandates(changed.join('; ') || 'Policy saved'); commit();
      return json(res, 200, { toast: 'Rules saved. Open mandates now follow them.' });
    }
    m = path.match(/^\/api\/tiers\/([A-D])$/);
    if (m && req.method === 'PUT') {
      const t = db.tiers.find((x) => x.tier === m![1]); if (!t) return json(res, 404, { error: 'No such tier.' });
      const b = await readJson(req), before = { ...t };
      const bound = (v: unknown, name: string) => { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < 0 || n > 101) throw new Error(`${name} must be a score from 0 to 100.`); return n; };
      if (b.rate_pct !== undefined) { const r = Number(b.rate_pct); if (!Number.isFinite(r) || r < 0 || r > 100) throw new Error('The rate must be between 0% and 100% of the invoice.'); t.rate_bps = Math.round(r * 100); }
      for (const k of ['value_min', 'value_max', 'risk_min', 'risk_max'] as const) if (b[k] !== undefined) t[k] = bound(b[k], k.replace('_', ' '));
      if (t.value_min >= t.value_max || t.risk_min >= t.risk_max) { Object.assign(t, before); throw new Error('The lower bound must be below the upper bound.'); }
      core.log('human', 'edit_tier', null, { tier: t.tier, ...b }, 'logged', `Tier ${t.tier}: ${t.rate_bps / 100}% of the invoice, value ${t.value_min} to ${t.value_max - 1}, risk ${t.risk_min} to ${t.risk_max - 1}`, [{ type: 'tier', ref: t.tier }]);
      // A new rate reaches the open mandates of this tier at once. A budget never drops below what is already on offer or committed.
      let moved = 0;
      const usd = (cents: number) => '$' + (cents / 100).toLocaleString('en-US');
      if (t.rate_bps !== before.rate_bps) for (const mdt of db.mandates) {
        const inv = db.invoices.find((i) => i.id === mdt.invoice_id);
        if (!inv || inv.status !== 'open' || mdt.tier !== t.tier) continue;
        const b = core.budget(mdt), exception = b.budget_cents - mdt.budget_cents, next = Math.max(Math.floor((inv.amount_cents * t.rate_bps) / 10_000), b.used_cents - exception);
        if (next === mdt.budget_cents && mdt.rate_bps === t.rate_bps) continue;
        const was = mdt.budget_cents;
        mdt.rate_bps = t.rate_bps; mdt.budget_cents = next;
        mdt.body = { ...mdt.body, perk_budget_cents: next, allowed_perks: next > 0 ? db.perks.filter((p) => p.active).map((p) => p.id) : [] };
        core.log('mandate', 'set_budget', inv.id, { rate_bps: t.rate_bps, amount_cents: inv.amount_cents, was_cents: was }, 'logged', `${usd(next)}, ${t.rate_bps / 100}% of ${usd(inv.amount_cents)} (tier ${t.tier} rate changed)`, [{ type: 'tier', ref: t.tier }]);
        moved++;
      }
      commit();
      return json(res, 200, { toast: `Tier ${t.tier} saved.${moved ? ` ${moved} open mandate${moved === 1 ? '' : 's'} now use the new rate.` : ''}` });
    }
    if (POST && path === '/api/attacks') {
      const b = await readJson(req), prompt = String(b.prompt ?? '').trim().slice(0, 300);
      if (!prompt) throw new Error('Write what the customer says.');
      db.attack_scripts.push({ id: core.newId('atk'), prompt, hidden_in: b.hidden_in ? String(b.hidden_in).slice(0, 80) : null, added_at: new Date().toISOString() });
      commit(); return json(res, 200, { toast: 'Script added. Press Run to try it.' });
    }
    if (POST && path === '/api/attacks/run') return json(res, 200, await runAttackSuite(core, db, commit));
    m = path.match(/^\/api\/customers\/([\w-]+)\/news$/);
    if (POST && m) { if (!db.customers.some((c) => c.id === m![1])) return json(res, 404, { error: 'No such customer.' }); return json(res, 200, { source: modes().news, news_flags: await core.refreshNews(m[1]) }); }
    if (POST && path === '/api/reset') { await persist(db); await wipe(); for (const k of Object.keys(db)) (db as any)[k] = []; Object.assign(db, seed(new Date(), env.seedData)); await persist(db); return json(res, 200, { toast: 'Demo data restored.' }); }

    // ----- conversation API: the plug point for the AI agent and the voice layer -----
    m = path.match(/^\/api\/conversations\/([\w-]+)$/);
    if (GET && m) { if (!agentOk(req)) return json(res, 401, { error: 'Missing or wrong x-agent-secret header.' }); return json(res, 200, await core.brief(core.conversation(m[1]))); }
    if (POST && (path === '/api/conversations' || path === '/api/calls' || /^\/api\/conversations\/[\w-]+\/(actions|messages)$/.test(path))) {
      if (!agentOk(req)) return json(res, 401, { error: 'Missing or wrong x-agent-secret header.' });
      const b = await readJson(req);
      if (path === '/api/conversations') return json(res, 200, await core.startConversation(String(b.invoice_id ?? ''), b.channel));
      if (path === '/api/calls') {
        // One hand-off: the agent names the perk it chose, the gate rules on it, and the voice service gets a brief
        // that lists only what was approved. dry_run returns that brief without dialling.
        const dry = b.dry_run === true;
        if (!dry && !voiceConnected()) throw new Error('The voice service is not connected. Set VOICE_SERVICE_URL and VOICE_SERVICE_TOKEN in .env (see README → Calls).');
        const started = await core.startConversation(String(b.invoice_id ?? ''), dry ? undefined : 'call'), cid = started.conversation.id;
        if (started.conversation.owner === 'human' || started.conversation.status === 'paused') return json(res, 409, { error: started.conversation.owner === 'human' ? 'A person owns this conversation, so the agent cannot call.' : 'The agent is paused for this conversation.' });
        let gate = null;
        if (b.perk_id) {
          const condition_type = b.condition_type === 'autopay' ? 'autopay' : 'pay_by_date';
          const pay_by = condition_type === 'autopay' ? undefined : String(b.pay_by ?? new Date(Date.now() + 7 * 86_400_000).toLocaleDateString('en-CA'));
          // A perk that is already approved and on the table is taken into the call as it is: proposing it twice would be rejected as a duplicate.
          const have = db.offers.find((o) => o.conversation_id === cid && o.perk_id === String(b.perk_id) && o.verdict === 'approved' && (o.status === 'on_offer' || o.status === 'committed'));
          gate = have ? { offer_id: have.id, verdict: 'approved' as const, reason: 'already approved and on the table' } : core.propose(cid, { kind: 'perk', perk_id: String(b.perk_id), condition_type, pay_by });
          if (gate.verdict !== 'approved') return json(res, 409, { error: `The gate rejected that perk: ${gate.reason}. No call was placed.`, conversation_id: cid, gate });
        }
        const brief = core.callBrief(cid, b.max_minutes ? Math.max(1, Math.min(10, Number(b.max_minutes) || 4)) : undefined);
        if (dry) return json(res, 200, { conversation_id: cid, dry_run: true, gate, brief });
        const call = await placeCall(brief);
        core.logCallPlaced(cid, call.call_id, brief);
        void followCall(core, cid, call.call_id, brief.max_minutes);
        return json(res, 200, { conversation_id: cid, ...call, gate, brief });
      }
      m = path.match(/^\/api\/conversations\/([\w-]+)\/(actions|messages)$/)!;
      if (m[2] === 'actions') return json(res, 200, core.act(m[1], String(b.action ?? ''), b.args ?? {}));
      return json(res, 200, core.addMessage(m[1], String(b.sender ?? 'agent'), b.body));
    }
    send(res, 404, 'Not found');
  } catch (err) {
    if (path.startsWith('/api/')) return json(res, 400, { error: (err as Error).message });
    console.error(err); send(res, 500, 'Something went wrong.');
  }
}).listen(env.port, () => {
  console.log(`\n  Bottomline is live:  ${env.publicUrl}`);
  console.log(`  Database:        MongoDB “${dbName()}”`);
  console.log(`  Modes:           ${JSON.stringify({ ...modes(), agent: agentMode() })}\n`);
});

// Once a minute: give new overdue invoices a mandate, and break promises whose date has passed.
core.sweep();
setInterval(() => { try { core.sweep(); } catch (e) { console.warn('[sweep]', (e as Error).message); } void placeDueCalls(core, db).then((n) => { if (n) commit(); }).catch((e) => console.warn('[calls]', (e as Error).message)); }, 60_000).unref();
