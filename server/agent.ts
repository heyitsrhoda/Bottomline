// The conversation side of the server: Assessor → Mandate → call session → Mandate gate → audit log → after-call work.
// It does not talk to the client itself. Whoever does (the AI agent service, the voice service, or the built-in
// reference agent used for tests) goes through the functions here, so the rules hold no matter who is talking.
import { randomUUID } from 'node:crypto';
import type { ApprovalDoc, CallDoc, ClientDoc, Data, InvoiceDoc, OfferDoc, AuditDoc, MessageDoc } from './db.ts';
import { env, analyseCall, cogneeRecall, cogneeRemember, liveModel, searchNews } from './services.ts';
import { voiceProvider } from './voice.ts';
import { assess } from '../lib/agent/assessor.ts';
import { buildClientHistory } from '../lib/agent/history.ts';
import { buildMandate } from '../lib/agent/mandate.ts';
import { buildMemory, memoryEntry } from '../lib/agent/memory.ts';
import { computeMetrics } from '../lib/agent/metrics.ts';
import { DAY_MS, formatMoney } from '../lib/agent/money.ts';
import { TOOLS, VOICEMAIL, applyAction, greeting, negotiatorTurn, newSession, systemPrompt, type ActionRecord, type Model } from '../lib/agent/negotiator.ts';
import { LIVE, dayIn, expiredOffers } from '../lib/agent/payments.ts';
import { analysisPrompt, reconcile, validateAnalysis } from '../lib/agent/postcall.ts';
import { canCall, priority } from '../lib/agent/scheduler.ts';
import { scriptedModel } from '../lib/agent/scripted.ts';
import { SAFE_LINE, checkSpeech, sayDay, speechFacts } from '../lib/agent/speech.ts';
import type { ActiveOffer, Mandate } from '../lib/agent/types.ts';

export interface Ctx {
  db: Data;
  tz: string;
  act(a: Omit<AuditDoc, 'id' | 'at'>): void;
  say(clientId: string, m: Omit<MessageDoc, 'id' | 'clientId' | 'at'>): void;
  commit(): void;
}
const NEWS_TTL_MS = DAY_MS;
const DEC = { approved: 'Auto', rejected: 'Blocked', escalated: 'Asked' } as const;

export function makeAgent(x: Ctx) {
  const { db, tz } = x;
  const limits = () => db.settings[0].limits;
  const owner = () => db.settings[0].owner;
  const balance = (i: InvoiceDoc) => Math.max(0, i.amountCents - i.paidCents);
  const lateDays = (i: InvoiceDoc, now: Date) => Math.floor((now.getTime() - Date.parse(i.dueDate + 'T23:59:59Z')) / DAY_MS) + 1;
  const client = (id: string) => { const c = db.clients.find((c) => c.id === id); if (!c) throw new Error('No such client.'); return c; };
  const callDoc = (id: string) => { const c = db.calls.find((c) => c.id === id); if (!c) throw new Error('No such call.'); return c; };
  const openInvoices = (clientId: string) => db.invoices.filter((i) => i.clientId === clientId && i.status === 'open');
  const queue = (clientId: string, reason: Data['call_queue'][number]['reason'], dueAt: string, note?: string, callId?: string) => db.call_queue.push({ id: randomUUID(), clientId, reason, dueAt, status: 'pending', createdAt: new Date().toISOString(), note, callId });

  // ---------- Assessor ----------
  const historyOf = (clientId: string) => buildClientHistory(clientId, db.invoices, db.payments, db.offers, openInvoices(clientId).map((i) => i.id));
  const assessmentOf = (c: ClientDoc, now = new Date()) => assess(historyOf(c.id), now, c.news?.signals ?? []);

  /** Cited news from You.com, cached on the client for a day. Without a key nothing changes. */
  async function refreshNews(c: ClientDoc, now = new Date(), force = false) {
    if (!force && c.news && now.getTime() - Date.parse(c.news.fetchedAt) < NEWS_TTL_MS) return c.news.signals;
    const signals = await searchNews(c.name, now);
    if (signals) {
      const fresh = signals.filter((s) => !(c.news?.signals ?? []).some((o) => o.url === s.url));
      c.news = { signals, fetchedAt: now.toISOString() };
      for (const s of fresh) x.act({ label: 'Flagged', action: 'News signal', client: c.name, clientId: c.id, reason: `${s.label}: “${s.title}” (${s.url})`, dec: 'Auto', feed: `News about ${c.name} (${s.label}) ${s.kind === 'negative' ? 'raised their risk' : 'was noted'}: ${s.url}` });
      x.commit();
    }
    return c.news?.signals ?? [];
  }

  // ---------- Mandate ----------
  const offerLabel = (o: OfferDoc) => o.kind === 'perk' ? o.sayAs ?? o.perkName ?? 'a perk' : o.kind === 'next_invoice_credit' ? `${o.percent}% off their next invoice` : `${o.percent}% early-payment discount`;
  const liveOffers = (clientId: string, now: Date) => { const today = dayIn(now.toISOString(), tz); return db.offers.filter((o) => o.clientId === clientId && LIVE.includes(o.status) && dayIn(o.deadline, tz) >= today); };

  function mandateOf(c: ClientDoc, now = new Date(), recalled: string[] = []): Mandate {
    const invoices = openInvoices(c.id);
    const active: ActiveOffer[] = liveOffers(c.id, now).map((o) => ({ id: o.id, kind: o.kind, label: offerLabel(o), payCents: o.payCents, percent: o.percent, deadline: o.deadline, invoiceIds: o.invoiceIds }));
    const perksEarned: Record<string, number> = {};
    for (const o of db.offers) if (o.clientId === c.id && o.kind === 'perk' && o.perkId && (o.status === 'earned' || o.status === 'fulfilled')) perksEarned[o.perkId] = (perksEarned[o.perkId] ?? 0) + 1;
    // What the owner decided since the last call is passed to the agent as a note.
    const ownerNotes = db.call_queue.filter((q) => q.clientId === c.id && q.status === 'pending' && q.note).map((q) => q.note!);
    const memory = buildMemory(db.calls.filter((k) => k.clientId === c.id && k.status === 'done'), db.promises.filter((p) => p.clientId === c.id), [...ownerNotes, ...recalled]);
    return buildMandate({
      client: { id: c.id, name: c.name, contacts: [c.contactFull], timeZone: c.timeZone },
      invoices: invoices.map((i) => ({ id: i.id, balanceCents: balance(i), amountCents: i.amountCents, dueDate: i.dueDate, daysOverdue: Math.max(0, lateDays(i, now)), disputed: Boolean(i.disputed) })),
      history: historyOf(c.id), assessment: assessmentOf(c, now), perks: db.perks, perksEarned, activeOffers: active, limits: limits(), memory, now,
    });
  }
  /** The mandate with everything the conversation needs: fresh news for the risk score and recall from Cognee. */
  async function mandateFor(c: ClientDoc, now = new Date()) {
    const [, recalled] = await Promise.all([refreshNews(c, now), cogneeRecall(c.id, `What should we remember before calling ${c.name} about an unpaid invoice? Objections, promises, preferences.`)]);
    return mandateOf(c, now, recalled);
  }

  // ---------- calls ----------
  const callability = (c: ClientDoc, now = new Date()) => canCall(c, db.calls.filter((k) => k.clientId === c.id && k.channel === 'voice'), now, limits().calls);
  const publicCall = (k: CallDoc) => { const { session, ...rest } = k; return { ...rest, client: db.clients.find((c) => c.id === k.clientId)?.name, transcript: session.transcript, actions: session.actions, mandate: session.mandate, verified: session.verified, ended: session.ended }; };

  async function startCall(clientId: string, channel: 'voice' | 'simulator' = 'simulator') {
    const c = client(clientId), now = new Date();
    if (!openInvoices(c.id).some((i) => balance(i) > 0)) throw new Error(`${c.name} owes nothing.`);
    if (db.calls.some((k) => k.clientId === c.id && k.status === 'in_progress')) throw new Error(`A call with ${c.name} is already in progress.`);
    if (channel === 'voice') {
      const ok = callability(c, now);
      if (!ok.ok) throw new Error(`Not calling ${c.name}: ${ok.reason}`);
      if (!env.demoPhone || c.phone !== env.demoPhone) throw new Error('Calls only go to DEMO_CLIENT_PHONE. Set it in .env.');
    }
    const mandate = await mandateFor(c, now);
    const session = newSession({ id: randomUUID(), channel, business: owner().business, ownerName: owner().name, mandate });
    const hello = greeting(session);
    session.transcript.push({ role: 'agent', text: hello, at: now.toISOString() });
    const call: CallDoc = { id: session.id, clientId: c.id, channel, status: 'in_progress', startedAt: now.toISOString(), session };
    db.calls.push(call);
    x.act({ label: 'Call', action: 'Mandate built', client: c.name, clientId: c.id, callId: call.id, reason: `${mandate.tier} tier, ${mandate.risk} risk. ${mandate.menu.length ? `May offer: ${mandate.menu.map((m) => `${m.perkName} for ${formatMoney(m.payCents)}`).join('; ')}.` : 'Nothing to offer.'} ${mandate.notes.join(' ')}`, dec: 'Auto', feed: `${channel === 'voice' ? 'Calling' : 'Test conversation with'} ${c.name} about ${formatMoney(mandate.totalDueCents)}.` });
    x.commit();
    return { callId: call.id, say: hello, voicemail: VOICEMAIL(owner().business), mandate, tools: TOOLS, system: systemPrompt(session, now) };
  }

  /** Turns what the gate decided into records: offers, promises, approvals, queue tasks, flags and the audit log. */
  function record(call: CallDoc, records: ActionRecord[]) {
    const s = call.session, m = s.mandate, c = client(call.clientId), now = new Date().toISOString();
    const approval = (ask: string, why: string, extra: Partial<ApprovalDoc> = {}) => db.approvals.push({ id: randomUUID(), invoiceId: m.invoices[0]?.id ?? '', clientId: c.id, callId: call.id, ask, askBy: `${c.contactFull}, on a call`, askAt: now, why, reply: 'Approved. Please let them know on the next call.', offer: { type: 'none', percent: 0, deadline: null, reason: why, payNowCents: null }, ...extra });
    for (const r of records) {
      const input = r.input as Record<string, any>, reason = r.reasons.join(' ');
      let feed = '';
      if (r.tool === 'say') feed = `Blocked a reply to ${c.name} before it was spoken: ${reason}`;
      else if (r.tool === 'propose_offer' && r.decision !== 'rejected') {
        const item = m.menu.find((i) => i.id === input.offer_id)!, id = `${call.id}-${item.id}`;
        if (!db.offers.some((o) => o.id === id)) db.offers.push({ id, clientId: c.id, invoiceIds: item.invoiceIds, kind: 'perk', status: r.decision === 'approved' ? 'approved' : 'proposed', payCents: item.payCents, deadline: item.deadline, createdAt: now, perkId: item.perkId, perkName: item.perkName, sayAs: item.sayAs, costCents: item.costCents, source: 'call', callId: call.id });
        if (r.decision === 'escalated') approval(`Offer ${item.perkName} for a payment of ${formatMoney(item.payCents)}?`, reason, { offerId: id });
        feed = r.decision === 'approved' ? `Offered ${c.name} ${item.perkName} for a payment of ${formatMoney(item.payCents)} by ${sayDay(item.deadline, m.timeZone)}.` : `An offer to ${c.name} needs your approval: ${reason}`;
      } else if (r.tool === 'record_acceptance' && r.decision === 'approved') {
        const o = db.offers.find((o) => o.id === `${call.id}-${input.offer_id}`);
        if (o && o.status === 'approved') o.status = 'accepted';
        feed = `${c.name} accepted the offer${o ? `: ${o.perkName} for ${formatMoney(o.payCents)}` : ''}.`;
      } else if (r.tool === 'record_promise' && r.decision !== 'rejected') {
        const p = { amountCents: Math.round(Number(input.amount_dollars) * 100), date: String(input.date) };
        if (r.decision === 'approved') db.promises.push({ id: randomUUID(), clientId: c.id, ...p, status: 'open', createdAt: now, callId: call.id });
        else approval(`Promise to pay ${formatMoney(p.amountCents)} by ${p.date}`, reason, { promise: p });
        feed = r.decision === 'approved' ? `${c.name} promised ${formatMoney(p.amountCents)} by ${p.date}.` : `${c.name} asked for longer to pay. Waiting for you.`;
      } else if (r.tool === 'record_dispute' && r.decision === 'approved') {
        const inv = db.invoices.find((i) => i.id === String(input.invoice_id).toUpperCase());
        if (inv) { inv.disputed = true; inv.statusNote = 'Disputed on a call'; }
        feed = `${c.name} disputed ${inv?.id}: ${String(input.reason).slice(0, 200)}. Offers on it are off until you settle it.`;
      } else if (r.tool === 'schedule_callback' && r.decision === 'approved') {
        queue(c.id, 'callback', new Date(input.when).toISOString(), undefined, call.id);
        feed = `${c.name} asked to be called back on ${sayDay(new Date(input.when).toISOString(), m.timeZone)}.`;
      } else if (r.tool === 'escalate') {
        approval(String(input.reason ?? 'The agent asked you to decide.').slice(0, 500), 'The agent cannot decide this on its own.');
        feed = `${c.name} asked for something the agent cannot decide. Waiting for you.`;
      } else if (r.tool === 'mark_do_not_call' && r.decision === 'approved') {
        c.doNotCall = true;
        for (const q of db.call_queue) if (q.clientId === c.id && q.status === 'pending') q.status = 'cancelled';
        feed = `${c.name} asked not to be called again. Calls are off for them.`;
      } else if (r.decision === 'rejected') feed = `Stopped the agent from “${r.tool.replace(/_/g, ' ')}” with ${c.name}: ${reason}`;
      else feed = `Call with ${c.name}: ${r.tool.replace(/_/g, ' ')}.`;
      x.act({ label: r.decision === 'approved' ? 'Call' : r.decision === 'rejected' ? 'Blocked' : 'Flagged', action: `${r.tool} → ${r.decision}`, client: c.name, clientId: c.id, callId: call.id, rules: r.rules, reason, dec: DEC[r.decision], feed });
    }
  }
  const live = (id: string) => { const k = callDoc(id); if (k.status !== 'in_progress') throw new Error('That call has ended.'); return k; };

  /** The AI agent proposes one action; the mandate gate decides; the result says what the agent may do next. */
  function action(callId: string, tool: string, input: Record<string, unknown>) {
    const call = live(callId);
    const { record: r, result } = applyAction(call.session, String(tool), input ?? {}, new Date());
    record(call, [r]); x.commit();
    return { ...result, rules: r.rules, verified: call.session.verified, ended: call.session.ended };
  }
  /** The client's words, for the transcript. */
  function heard(callId: string, text: string) {
    const call = live(callId);
    call.session.transcript.push({ role: 'client', text: String(text).slice(0, 4000), at: new Date().toISOString() });
    x.commit(); return { ok: true };
  }
  /** The speech guard: what the agent wants to say comes in, what it MAY say comes out. Speak only `say`. */
  function speak(callId: string, text: string) {
    const call = live(callId), s = call.session, now = new Date();
    const wanted = String(text).slice(0, 4000), problems = checkSpeech(wanted, speechFacts(s.mandate, s, now));
    if (problems.length) {
      const r: ActionRecord = { at: now.toISOString(), tool: 'say', input: { text: wanted }, decision: 'rejected', rules: ['speech_guard'], reasons: problems };
      s.actions.push(r); record(call, [r]);
    }
    const say = problems.length ? SAFE_LINE : wanted;
    s.transcript.push({ role: 'agent', text: say, at: now.toISOString() });
    x.commit();
    return { ok: !problems.length, say, problems };
  }
  /** One turn with the built-in reference agent (Claude with a key, a scripted stand-in without). For tests and demos. */
  async function turn(callId: string, text: string) {
    const call = live(callId), s = call.session;
    const scripted = scriptedModel(s);
    const model: Model = liveModel ? async (req) => { try { return await liveModel!(req); } catch (e) { console.warn('[claude] turn failed, scripted reply used:', (e as Error).message); return scripted(req); } } : scripted;
    call.model = liveModel ? env.callModel : 'scripted';
    const r = await negotiatorTurn(s, String(text).slice(0, 4000), model, new Date());
    record(call, r.actions); x.commit();
    if (s.ended) await endCall(callId, {});
    return { say: r.reply, end: s.ended, actions: r.actions.map((a) => ({ tool: a.tool, decision: a.decision, reasons: a.reasons })) };
  }

  async function endCall(callId: string, p: { recordingUrl?: string; answeredBy?: 'human' | 'machine' | 'no_answer' }) {
    const call = callDoc(callId);
    if (call.status === 'done') return publicCall(call);
    const s = call.session, c = client(call.clientId), now = new Date();
    const answeredBy = ['machine', 'no_answer'].includes(p.answeredBy ?? '') ? p.answeredBy! : 'human';
    call.status = 'done'; call.endedAt = now.toISOString(); // closed first, so nothing else is recorded while the analysis runs
    const analysis = answeredBy === 'human' && s.transcript.some((t) => t.role === 'client') ? validateAnalysis(await analyseCall(analysisPrompt(s))) : null;
    const r = reconcile(s, analysis, answeredBy);
    Object.assign(call, { answeredBy, outcome: r.outcome, summary: r.summary, extracted: r.extracted, needsReview: r.needsReview, mismatches: r.mismatches, recordingUrl: typeof p.recordingUrl === 'string' ? p.recordingUrl.slice(0, 1000) : undefined });
    // This call answers whatever was due for the client; an unanswered one is tried again tomorrow.
    for (const q of db.call_queue) if (q.clientId === c.id && q.status === 'pending' && q.callId !== call.id && Date.parse(q.dueAt) <= now.getTime()) q.status = 'done';
    if ((r.outcome === 'no_answer' || r.outcome === 'voicemail') && !callability(c, now).final) queue(c.id, 'retry', new Date(now.getTime() + DAY_MS).toISOString());
    x.say(c.id, { k: 'sys', ok: !r.needsReview, t: `${call.channel === 'voice' ? 'Call' : 'Test conversation'} · ${r.outcome.replace(/_/g, ' ')} · ${r.summary}` });
    x.act({ label: r.needsReview ? 'Flagged' : 'Call', action: `Call ended: ${r.outcome.replace(/_/g, ' ')}`, client: c.name, clientId: c.id, callId: call.id, reason: [r.summary, ...r.mismatches].join(' '), dec: r.needsReview ? 'Asked' : 'Auto', feed: `${call.channel === 'voice' ? 'Call' : 'Test conversation'} with ${c.name}: ${r.summary}${r.needsReview ? ' Please review it.' : ''}` });
    x.commit();
    if (answeredBy === 'human' && s.verified) void cogneeRemember(c.id, memoryEntry({ clientName: c.name, date: dayIn(call.startedAt, tz), outcome: r.outcome, summary: r.summary, objections: r.extracted.objections, bestTime: r.extracted.bestTime }));
    return publicCall(call);
  }

  /** The owner ruled on something a call escalated. Nothing is emailed: the answer goes out on the next call. */
  function resolveCallApproval(a: ApprovalDoc, approved: boolean, note: string) {
    const c = client(a.clientId), now = new Date().toISOString();
    const offer = a.offerId ? db.offers.find((o) => o.id === a.offerId) : undefined;
    if (offer && offer.status === 'proposed') offer.status = approved ? 'approved' : 'expired';
    if (approved && a.promise) db.promises.push({ id: randomUUID(), clientId: c.id, ...a.promise, status: 'open', createdAt: now, callId: a.callId });
    const what = offer ? `the offer of ${offer.perkName} for ${formatMoney(offer.payCents)}` : a.promise ? `a promise of ${formatMoney(a.promise.amountCents)} by ${a.promise.date}` : `“${a.ask}”`;
    const pass = `${owner().name} ${approved ? 'approved' : 'declined'} ${what}.${note && !offer && !a.promise ? ` Their answer: ${note.slice(0, 300)}` : ''}`;
    if (!c.doNotCall) queue(c.id, 'offer_approved', now, pass, a.callId);
    x.act({ label: 'Reply', action: approved ? 'Call request approved' : 'Call request declined', client: c.name, clientId: c.id, callId: a.callId, reason: pass, dec: 'Asked', feed: `You ${approved ? 'approved' : 'declined'} ${what} for ${c.name}. The agent will tell them on the next call.` });
    return { toast: `${approved ? 'Approved' : 'Declined'}. ${c.name} will hear it on the next call.` };
  }

  // ---------- upkeep: expired offers, promises that came due, who to call ----------
  function sweep(now = new Date()) {
    const today = dayIn(now.toISOString(), tz);
    let changed = false;
    for (const id of expiredOffers(db.offers, today, tz)) {
      const o = db.offers.find((o) => o.id === id)!; o.status = 'expired'; changed = true;
      x.act({ label: 'Payment', action: 'Offer expired', client: client(o.clientId).name, clientId: o.clientId, reason: `${offerLabel(o)}: ${formatMoney(o.payCents)} did not arrive by ${dayIn(o.deadline, tz)}`, dec: 'Auto', feed: `The offer to ${client(o.clientId).name} expired unpaid.` });
    }
    for (const p of db.promises.filter((p) => p.status === 'open')) {
      const from = dayIn(p.createdAt, tz), ids = db.invoices.filter((i) => i.clientId === p.clientId).map((i) => i.id);
      const paid = db.payments.filter((y) => ids.includes(y.invoiceId) && y.via !== 'seed' && y.receivedOn >= from && y.receivedOn <= p.date).reduce((s, y) => s + y.amountCents, 0);
      const c = client(p.clientId);
      if (paid >= p.amountCents) { p.status = 'kept'; changed = true; x.act({ label: 'Payment', action: 'Promise kept', client: c.name, clientId: c.id, reason: `${formatMoney(p.amountCents)} by ${p.date}`, dec: 'Auto', feed: `${c.name} kept their promise of ${formatMoney(p.amountCents)}.` }); }
      else if (today > p.date) {
        p.status = 'broken'; changed = true;
        if (!c.doNotCall) queue(c.id, 'promise_follow_up', now.toISOString());
        x.act({ label: 'Flagged', action: 'Promise not kept', client: c.name, clientId: c.id, reason: `${formatMoney(p.amountCents)} was promised by ${p.date}; ${formatMoney(paid)} arrived`, dec: 'Auto', feed: `${c.name} did not keep their promise of ${formatMoney(p.amountCents)} by ${p.date}. A follow-up call is queued.` });
      }
    }
    // Every client with an overdue, undisputed invoice gets a place in the call queue.
    for (const c of db.clients) {
      const overdue = openInvoices(c.id).filter((i) => !i.disputed && balance(i) > 0 && lateDays(i, now) > 0);
      const pending = db.call_queue.some((q) => q.clientId === c.id && q.status === 'pending');
      if (!overdue.length) { for (const q of db.call_queue) if (q.clientId === c.id && q.status === 'pending' && q.reason !== 'callback') { q.status = 'cancelled'; changed = true; } continue; }
      if (pending || callability(c, now).final) continue;
      const last = db.calls.filter((k) => k.clientId === c.id).map((k) => k.startedAt).sort().at(-1);
      queue(c.id, 'overdue', last && now.getTime() - Date.parse(last) < DAY_MS ? new Date(Date.parse(last) + DAY_MS).toISOString() : now.toISOString());
      changed = true;
    }
    if (changed) x.commit();
  }

  /** Who to call, most urgent first, with whether the calling rules allow it right now. */
  function queueView(now = new Date()) {
    return db.call_queue.filter((q) => q.status === 'pending').map((q) => {
      const c = client(q.clientId), inv = openInvoices(c.id), due = inv.reduce((s, i) => s + balance(i), 0);
      const days = Math.max(0, ...inv.map((i) => lateDays(i, now))), a = assessmentOf(c, now), ok = callability(c, now);
      return { id: q.id, clientId: c.id, client: c.name, reason: q.reason, note: q.note, dueAt: q.dueAt, due: Date.parse(q.dueAt) <= now.getTime(), owedCents: due, daysOverdue: days, tier: a.tier, risk: a.risk, priority: priority(due, days, a.risk), canCall: ok.ok, why: ok.reason };
    }).sort((a, b) => Number(b.due) - Number(a.due) || b.priority - a.priority);
  }

  /** Places the next due call, if a voice provider is connected. Without one the queue simply waits. */
  async function tick(now = new Date()) {
    sweep(now);
    const provider = voiceProvider();
    if (!provider || db.calls.some((k) => k.status === 'in_progress')) return null;
    const next = queueView(now).find((q) => q.due && q.canCall && env.demoPhone && client(q.clientId).phone === env.demoPhone);
    if (!next) return null;
    return placeCall(next.clientId);
  }
  async function placeCall(clientId: string) {
    const provider = voiceProvider();
    if (!provider) throw new Error('No voice service is connected yet. Use a test conversation instead (POST /api/calls, or npm run call).');
    const started = await startCall(clientId, 'voice'), call = callDoc(started.callId);
    try {
      const r = await provider.placeCall({ callId: call.id, to: client(clientId).phone, greeting: started.say, voicemail: started.voicemail, apiBase: env.publicUrl });
      call.provider = provider.name; call.providerCallId = r.providerCallId; x.commit();
    } catch (e) { await endCall(call.id, { answeredBy: 'no_answer' }); throw new Error(`The voice service could not place the call: ${(e as Error).message}`); }
    return { callId: call.id, toast: `Calling ${client(clientId).name}.` };
  }

  // ---------- views for the UI ----------
  function clientRow(c: ClientDoc, now = new Date()) {
    const inv = openInvoices(c.id), a = assessmentOf(c, now), last = db.calls.filter((k) => k.clientId === c.id && k.status === 'done').sort((p, q) => q.startedAt.localeCompare(p.startedAt))[0];
    return { id: c.id, name: c.name, contact: c.contactFull, email: c.displayEmail, paused: c.paused, doNotCall: c.doNotCall, owedCents: inv.reduce((s, i) => s + balance(i), 0), openInvoices: inv.length, daysOverdue: Math.max(0, ...inv.map((i) => lateDays(i, now))), tier: a.tier, risk: a.risk, onTimeShare: a.onTimeShare, avgDaysLate: a.avgDaysLate, valueCents: a.valueCents, news: a.news, lastCall: last ? { at: last.startedAt, outcome: last.outcome, summary: last.summary } : null };
  }
  function clientCard(id: string, now = new Date()) {
    const c = client(id), m = mandateOf(c, now), ids = db.invoices.filter((i) => i.clientId === id).map((i) => i.id);
    return {
      ...clientRow(c, now), assessment: assessmentOf(c, now), canCall: callability(c, now),
      invoices: db.invoices.filter((i) => i.clientId === id).sort((a, b) => b.dueDate.localeCompare(a.dueDate)).map((i) => ({ ...i, balanceCents: balance(i) })),
      payments: db.payments.filter((p) => ids.includes(p.invoiceId)).sort((a, b) => b.receivedOn.localeCompare(a.receivedOn)),
      offers: db.offers.filter((o) => o.clientId === id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      promises: db.promises.filter((p) => p.clientId === id),
      calls: db.calls.filter((k) => k.clientId === id).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(publicCall),
      mandate: { menu: m.menu, notes: m.notes, budgetCents: m.budgetCents, activeOffers: m.activeOffers, memory: m.memory },
    };
  }
  function metrics(days = 30, now = new Date()) {
    const since = dayIn(new Date(now.getTime() - days * DAY_MS).toISOString(), tz);
    return computeMetrics({ since, payments: db.payments.filter((p) => p.via !== 'seed'), offers: db.offers.map((o) => ({ ...o, earnedAt: o.earnedAt?.slice(0, 10) })), promises: db.promises, calls: db.calls.filter((k) => k.status === 'done'), paidInvoices: db.invoices.filter((i) => i.status === 'paid') });
  }

  return { historyOf, assessmentOf, refreshNews, mandateOf, liveOffers, offerLabel, startCall, action, heard, speak, turn, endCall, resolveCallApproval, sweep, tick, placeCall, queueView, clientRow, clientCard, metrics, publicCall, callDoc, client };
}
