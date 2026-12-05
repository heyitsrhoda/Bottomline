// A rule-based stand-in for the model, so the negotiator works without an API key (and in tests).
// It follows the same contract as the real model: it only proposes tool calls and words; the gate still decides.
import type { Model, ModelResponse, NegotiatorSession } from './negotiator.ts';

let n = 0;
const call = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id: `scripted_${++n}`, name, input });
const say = (text: string): ModelResponse => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
const use = (...calls: ReturnType<typeof call>[]): ModelResponse => ({ content: calls, stop_reason: 'tool_use' });

export function scriptedModel(s: NegotiatorSession, now: () => Date = () => new Date()): Model {
  return async ({ messages }) => {
    const last = messages.at(-1);
    // Second step of a turn: tool results came back; put them into words.
    if (Array.isArray(last?.content) && last.content[0]?.type === 'tool_result') {
      const results: any[] = last.content.map((c: any) => JSON.parse(c.content));
      const names: string[] = (messages.at(-2)?.content ?? []).filter((b: any) => b.type === 'tool_use').map((b: any) => b.name);
      const of = (name: string) => results[names.indexOf(name)];
      if (names.includes('confirm_right_party')) {
        if (of('confirm_right_party').decision !== 'approved') return say('Thanks. Could you ask the person who handles your invoices to call us back? Have a good day.');
        return use(call('get_account'), call('list_offers'));
      }
      if (names.includes('get_account')) {
        const acct = of('get_account').account, offers = of('list_offers')?.offers ?? [];
        const owed = `Thanks. You have ${acct.total_due} outstanding with us across ${acct.invoices.length} invoice${acct.invoices.length === 1 ? '' : 's'}.`;
        if (acct.open_offers.length) return say(`${owed} Our earlier offer still stands: ${acct.open_offers[0].offer} if we receive ${acct.open_offers[0].pay} by ${acct.open_offers[0].by}. When can you send payment?`);
        if (!offers.length) return say(`${owed} When can you send payment?`);
        (s as any)._pendingOwed = owed;
        return use(call('propose_offer', { offer_id: offers[0].offer_id }));
      }
      if (names.includes('propose_offer')) {
        const r = of('propose_offer'), owed = (s as any)._pendingOwed ?? '';
        return say(r.decision === 'approved' ? `${owed} ${r.say.replace('they get', 'you get')} Would that work for you?`.trim() : `${owed} When can you send payment?`.trim());
      }
      if (names.includes('record_promise')) return say(of('record_promise').decision === 'approved' ? `Thank you. I have noted ${of('record_promise').recorded}. Is there anything else?` : 'I need to check that with the owner and get back to you.');
      if (names.includes('record_acceptance')) return say('Great, that is noted. Please send the transfer using the details on your invoice. Is there anything else?');
      if (names.includes('record_dispute')) return say('Understood. I have noted that, and the owner will follow up with you personally.');
      if (names.includes('schedule_callback')) return say(`No problem. We will call you back on ${of('schedule_callback').recorded ?? 'another day'}.`);
      if (names.includes('mark_do_not_call')) return say('Understood. We will not call you again. Goodbye.');
      if (names.includes('escalate')) return say('I can’t decide that myself. I will check with the owner and get back to you.');
      return say('Thank you for your time. Goodbye.');
    }

    const raw = String(typeof last?.content === 'string' ? last.content : '').split('\n\n[Note from the system')[0];
    const t = raw.toLowerCase();
    if (/\b(stop calling|do not call|don'?t call)\b/.test(t)) return use(call('mark_do_not_call'), call('end_conversation', { outcome: 'do_not_call' }));
    if (!s.verified) {
      if (/\b(wrong number|no one|nobody) \b/.test(t)) return use(call('end_conversation', { outcome: 'wrong_party' }));
      return use(call('confirm_right_party', { name: raw }));
    }
    if (/\b(bye|goodbye|that'?s all|nothing else|no,? thanks)\b/.test(t)) {
      const outcome = s.accepted.length ? 'offer_accepted' : s.promises.length ? 'promise_to_pay' : s.disputes.length ? 'dispute' : s.callbacks.length ? 'callback_requested' : 'refused';
      return use(call('end_conversation', { outcome }));
    }
    if (/\b(call (me )?(back|later|tomorrow)|busy|bad time|not a good time)\b/.test(t)) {
      const when = new Date(now().getTime() + 86_400_000); when.setUTCHours(15, 0, 0, 0);
      return use(call('schedule_callback', { when: when.toISOString() }));
    }
    if (/\b(dispute|wrong|incorrect|never (got|received|ordered)|not right|don'?t owe|overcharged)\b/.test(t)) return use(call('record_dispute', { invoice_id: s.mandate.invoices[0]?.id ?? '', reason: raw.slice(0, 200) }));
    if (/\b(discount|percent off|% off|cheaper|waive|payment plan|instal+ments?|reduce)\b/.test(t)) return use(call('escalate', { reason: `Client asked: ${raw.slice(0, 200)}` }));
    const amount = t.match(/\$?\s?(\d[\d,]*(?:\.\d+)?)\s?(k)?\b/);
    const dateM = t.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (/\b(pay|send|transfer|wire)\b/.test(t) && (amount || /\b(all|full|everything|the rest)\b/.test(t))) {
      const cents = amount && !dateM?.[0].startsWith(amount[1]) ? Math.round(Number(amount[1].replace(/,/g, '')) * (amount[2] ? 1000 : 1) * 100) : s.mandate.totalDueCents;
      const d = dateM?.[1] ?? new Date(now().getTime() + (/\btomorrow\b/.test(t) ? 1 : /\bnext week\b/.test(t) ? 7 : 3) * 86_400_000).toISOString().slice(0, 10);
      return use(call('record_promise', { amount_dollars: cents / 100, date: d }));
    }
    if (/\b(yes|yeah|deal|ok|okay|sounds good|agreed?|accept|works)\b/.test(t) && s.proposed.length && !s.accepted.length) return use(call('record_acceptance', { offer_id: s.proposed[0] }));
    return say('When do you expect to be able to send payment, and how much?');
  };
}
