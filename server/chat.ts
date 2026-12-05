// "Ask the agent" chat. With a Claude key: Claude + tools (via the SDK tool runner).
// Without one: a small command parser, so the demo still answers simple requests.
import { betaTool } from '@anthropic-ai/sdk/helpers/beta/json-schema';
import { anthropic } from './services.ts';

export interface ChatDeps {
  overview(): any;
  chase(invoiceId: string): Promise<{ toast: string }>;
  approvals(): { id: string; client: string; ask: string }[];
  payLink(invoiceId: string): string | null;
  setPaused(clientName: string, paused: boolean): { toast: string };
  recent(limit: number): { time: string; feed: string }[];
  ownerName: string;
  business: string;
}
export type Card = { type: 'approval'; id: string } | { type: 'link'; invoiceId: string; url: string };
export interface ChatTurn { role: 'user' | 'assistant'; content: string }

const money = (d: number) => '$' + Math.round(d).toLocaleString('en-US');

export async function chat(deps: ChatDeps, history: ChatTurn[], message: string): Promise<{ reply: string; cards: Card[]; by: 'claude' | 'rules' }> {
  const cards: Card[] = [];
  if (!anthropic) return { ...(await rules(deps, message, cards)), cards, by: 'rules' };

  const tools = [
    betaTool({
      name: 'get_overview',
      description: 'Current money picture: totals, payroll shortfall, every invoice (balance, days late, status, whether chasing is paused) and requests waiting for approval. Call this before answering any question about who owes what.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => JSON.stringify(deps.overview()),
    }),
    betaTool({
      name: 'chase_invoice',
      description: 'Send a payment reminder email for one invoice now. The agent picks any discount or credit by the owner\'s rules; you do not choose amounts. Only call this when the owner asks you to chase, remind or follow up.',
      inputSchema: { type: 'object', properties: { invoice_id: { type: 'string', description: 'e.g. INV-1045' } }, required: ['invoice_id'], additionalProperties: false },
      run: async ({ invoice_id }) => { try { return (await deps.chase(String(invoice_id))).toast; } catch (e) { return `Could not chase: ${(e as Error).message}`; } },
    }),
    betaTool({
      name: 'show_approval',
      description: 'Show the owner a request that needs her approval (for example a discount request), with the suggested reply and Approve/Reject buttons. You cannot approve anything yourself.',
      inputSchema: { type: 'object', properties: { approval_id: { type: 'string' } }, required: ['approval_id'], additionalProperties: false },
      run: async ({ approval_id }) => {
        const a = deps.approvals().find((x) => x.id === approval_id);
        if (!a) return 'No such approval. Call get_overview for the current list.';
        cards.push({ type: 'approval', id: a.id });
        return `Shown to the owner: ${a.client} asked "${a.ask}".`;
      },
    }),
    betaTool({
      name: 'get_payment_link',
      description: 'Get the link to an invoice\'s client page (balance, current offer and how to pay), to share with the owner.',
      inputSchema: { type: 'object', properties: { invoice_id: { type: 'string' } }, required: ['invoice_id'], additionalProperties: false },
      run: async ({ invoice_id }) => {
        const url = deps.payLink(String(invoice_id));
        if (!url) return 'No such invoice.';
        cards.push({ type: 'link', invoiceId: String(invoice_id), url });
        return url;
      },
    }),
    betaTool({
      name: 'set_chasing',
      description: 'Pause or resume reminders for a client. Only when the owner asks.',
      inputSchema: { type: 'object', properties: { client_name: { type: 'string' }, paused: { type: 'boolean' } }, required: ['client_name', 'paused'], additionalProperties: false },
      run: async ({ client_name, paused }) => { try { return deps.setPaused(String(client_name), Boolean(paused)).toast; } catch (e) { return (e as Error).message; } },
    }),
    betaTool({
      name: 'recent_activity',
      description: 'What the agent has done recently (reminders, payments, replies).',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 20 } }, additionalProperties: false },
      run: async ({ limit }) => JSON.stringify(deps.recent(Number(limit ?? 8))),
    }),
  ];

  const system = [
    `You are the collections agent for ${deps.business}, talking with its owner, ${deps.ownerName}. You help her get paid without chasing clients herself.`,
    'Answer in 1 to 4 short sentences, warm and plain. No headings. Use exact numbers from your tools; never estimate or invent amounts, dates or names.',
    'When she asks you to do something (chase, send a link, pause someone), do it with the tools, then say what you did.',
    'Requests that need her decision (discounts above her limits, disputes) go to her with show_approval; you never approve them yourself.',
    'Never threaten legal action or collections, and never share one client\'s details with another.',
  ].join('\n');

  try {
    const final: any = await (anthropic.beta.messages as any).toolRunner({
      model: 'claude-opus-5-5',
      max_tokens: 8000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low' },
      system,
      tools,
      max_iterations: 8,
      messages: [...history.slice(-10).map((t) => ({ role: t.role, content: t.content })), { role: 'user', content: message }],
    });
    if (final.stop_reason === 'refusal') return { reply: 'I can’t help with that one. Try asking about invoices, payments or chasing a client.', cards, by: 'claude' };
    const reply = final.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
    return { reply: reply || 'Done.', cards, by: 'claude' };
  } catch (e) {
    console.warn('[chat] Claude failed, using simple commands:', (e as Error).message);
    return { ...(await rules(deps, message, cards)), cards, by: 'rules' };
  }
}

/** Offline fallback: understands a few common requests. */
async function rules(deps: ChatDeps, message: string, cards: Card[]): Promise<{ reply: string }> {
  const m = message.toLowerCase();
  const o = deps.overview();
  const find = () => o.invoices.find((i: any) => m.includes(i.client.toLowerCase().split(' ')[0]) || m.includes(i.id.toLowerCase()));

  if (/\b(chase|remind|follow up|nudge)\b/.test(m)) {
    const inv = find();
    if (!inv) return { reply: `Who should I chase? Open invoices: ${o.invoices.filter((i: any) => i.balance > 0).map((i: any) => i.client).join(', ')}.` };
    try { return { reply: (await deps.chase(inv.id)).toast }; } catch (e) { return { reply: (e as Error).message }; }
  }
  if (/\b(pause|stop chasing|resume|unpause|start chasing)\b/.test(m)) {
    const inv = find();
    if (!inv) return { reply: 'Which client should I pause or resume?' };
    try { return { reply: deps.setPaused(inv.client, !/\b(resume|unpause|start)\b/.test(m)).toast }; } catch (e) { return { reply: (e as Error).message }; }
  }
  if (/\b(link|pay page|payment page|invoice page)\b/.test(m)) {
    const inv = find();
    if (!inv) return { reply: 'Which client’s invoice link do you need?' };
    const url = deps.payLink(inv.id)!; cards.push({ type: 'link', invoiceId: inv.id, url });
    return { reply: `Here’s the invoice page for ${inv.client} (${inv.id}).` };
  }
  if (/\b(approv|discount|20%|request|harbor)\b/.test(m) && o.approvals.length) {
    o.approvals.forEach((a: any) => cards.push({ type: 'approval', id: a.id }));
    return { reply: `${o.approvals.length === 1 ? 'One request needs' : `${o.approvals.length} requests need`} your decision.` };
  }
  if (/\b(payroll|short|cash|forecast)\b/.test(m)) {
    return { reply: o.payroll.shortfall > 0 ? `If the late invoices stay unpaid, you’ll be ${money(o.payroll.shortfall)} short for payroll on ${o.payroll.date}. Getting Oakline or Lumen paid closes most of it.` : `Payroll on ${o.payroll.date} is covered, with ${money(-o.payroll.shortfall)} to spare.` };
  }
  if (/\b(paid|payment|received|collected)\b/.test(m)) {
    return { reply: o.collected > 0 ? `You’ve collected ${money(o.collected)} so far. ${o.invoices.filter((i: any) => i.balance > 0).length} invoices are still open.` : 'No payments have come in yet. Want me to chase someone?' };
  }
  if (/\b(owe|owes|late|overdue|who|open|outstanding)\b/.test(m)) {
    const late = o.invoices.filter((i: any) => i.balance > 0).sort((a: any, b: any) => b.balance - a.balance);
    return { reply: `You’re owed ${money(o.owed)} in total. ` + late.map((i: any) => `${i.client} ${money(i.balance)}${i.days_late > 0 ? ` (${i.days_late} day${i.days_late === 1 ? '' : 's'} late)` : ' (not due yet)'}`).join(', ') + '.' };
  }
  return { reply: 'I can tell you who owes what, chase a client (“chase Oakline”), share an invoice link, or show requests waiting for you. Connect Claude for free-form questions.' };
}
