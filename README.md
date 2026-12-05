# Bottomline

**Get paid without chasing.** An AI collections agent for small businesses: it warns the owner before cash runs short, chases the right clients first, and negotiates within limits the owner sets. Anything outside those limits goes to the owner for one-tap approval.

The app opens on the agent's **daily briefing**: what's at stake (for example "You'll be $3,800 short for payroll"), the three things to do today with one button each, and a chat with the agent. Clients pay through Stripe (test mode), and every payment updates the app live.

```
npm install
npm test        # Node 23.6+ runs the .ts files directly
npm start       # the app at http://localhost:3000
```

Demo business: Fieldnote Studio, a 3-person design studio (all clients and amounts are sample data).

## Live demo (Stripe test mode)

1. `cp .env.example .env` and fill in what you have. Anything left blank runs in a safe local mode (template emails, simulated payments, outbox instead of real email), shown in the header chips.
2. `npm start`, open http://localhost:3000. It opens on the agent's **daily briefing** (`public/briefing.html`): the payroll headline, the top 3 actions with **Do it** / **Review** buttons, and a chat with the agent (Claude with tools via the SDK tool runner in `server/chat.ts`; without a key, simple commands like “chase Oakline” still work). The full screens are at **/details** (`public/details.html`), fed with the same live data. Opened by double-click instead, `public/details.html` runs on built-in demo data, which is handy as an offline backup for a presentation.
3. Click **Chase** on Oakline Fitness → the agent chooses the offer (`chooseOffer` + `decide`), Claude writes the email (numbers and link filled in by code), Resend sends it, and it appears in the client's conversation under **Clients**.
4. Open the email's link (or **Pay page ↗** under the invoice number), pay any amount with test card 4242 4242 4242 4242. Totals, the cash forecast, the payroll warning and the activity feed update live; paying in full by the deadline turns the credit to **Earned** (Clients → Next-invoice credits).
5. **Approvals** → **Approve & send** emails the (editable) reply. The **Client simulator** runs the real rules: “Can we get 20% off?” creates an approval with the in-limit counteroffer from `decide()`.

Payments are confirmed two ways, so a missed webhook never loses one: the Stripe webhook (`stripe listen --forward-to localhost:3000/webhooks/stripe`, put the `whsec_...` in `.env`) and a direct check with Stripe when the client returns to the success page. Each Checkout Session is applied once.

To pay from your phone, set `PUBLIC_URL` to your laptop's network address (System Settings → Wi-Fi → Details → IP address, e.g. `http://192.168.1.20:3000`) or an ngrok URL, and restart. **Reset demo** reloads the starting data. Live Stripe keys are refused.

| Server file | What it does |
|---|---|
| `server/index.ts` | Serves the app page with live data (server-sent events); Chase, approvals, pause, limits, simulator, pay page, Stripe return page and webhook |
| `server/services.ts` | Claude (`claude-opus-5-5`, low effort, refusal fallback), Stripe, Resend, each with a local fallback |
| `server/store.ts` | JSON-file store (`data/db.json`) seeded with Fieldnote Studio's clients, conversations, approvals and history |
| `lib/agent/reminder.ts` | Reminder prompt, placeholders, safety checks and the template fallback |

| Agent logic | What it does |
|---|---|
| `lib/agent/limits.ts` | `DEFAULT_LIMITS`: `nextInvoiceCredit` (2%, repeat clients, once per client, pay within 24 h) and `earlyPayDiscount` (2%, pay within 48 h), plus the $25,000 auto-approve ceiling and the 90-day offer cooldown. |
| `lib/agent/offers.ts` | `chooseOffer(client, invoice, history, limits)` → `{ type, percent, deadline, reason, payNowCents }`. No AI. |
| `lib/agent/policy.ts` | `decide(proposal, context, limits)` → `auto` / `needs_approval` (with an in-limit counteroffer and suggested reply) / `blocked`. |
| `lib/agent/reply.ts` | For `discount_request`, `extension_request` and `payment_plan_request`: runs `chooseOffer()` and `decide()`, builds the prompt, and fills in the numbers itself. |
| `lib/agent/history.ts` | `loadClientHistory()`: Cognee memory if wired in, otherwise MongoDB `invoices`, `payments`, `credits`, `offers`. |
| `lib/agent/credits.ts` | The `credits` collection: `offered` → `earned` (paid in full by the deadline) → `applied` (to the next invoice). |

## How the numbers stay safe

The model never sees or writes the offer's numbers. The prompt contains placeholders (`[[OFFER_PERCENT]]`, `[[OFFER_DEADLINE]]`, `[[PAY_NOW_AMOUNT]]`, `[[INVOICE_AMOUNT]]`). `fillSlots()` replaces them with values from `chooseOffer()`, and `checkDraft()` reports any percent or dollar figure the model wrote itself. Treat a non-empty `problems` list as "do not send".

## Wiring it into the app

```ts
const history = await loadClientHistory({ clientId, excludeInvoiceId: invoice.id, memory: cogneeAdapter, db });
const draft = await draftNegotiationReply({
  intent, clientMessage, requestedPercent,   // from the classifier
  client, invoice, history, limits, ownerName: 'Maya',
  generate: (prompt) => callModel(prompt),   // your existing model call
});
// draft.policy.decision: 'auto' → send draft.reply (if draft.problems is empty)
//                        'needs_approval' → approval card with draft.policy.suggestedReply
//                        'blocked' → log it; draft.reply only declines
```

The Cognee adapter only has to implement `getClientHistory(clientId)`. MongoDB field names are assumed (listed at the top of `history.ts`); change them there if the real collections differ.
