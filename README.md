# Bottomline

**Get paid without chasing.** Bottomline works a business's overdue invoices. It scores each customer, gives the AI agent a fixed budget of free perks for each invoice, lets the agent offer those perks in exchange for a payment date, and hands anything outside the budget to a person. Every decision is logged.

Demo business: Halden Supply Co. All customers and amounts are invented.

## Who builds what

| Part | Where | Status |
|---|---|---|
| Data, rules, API, screens on live data | this repo: `server/`, `lib/`, `public/` | Done |
| Screen design | `frontend-design/` | The reference. `public/` is the same seven screens fed with live data |
| Database schema | `db/schema.sql`, `db/seed.sql` | The reference. MongoDB uses the same collections and field names |
| AI agent that talks to the customer (the Negotiator) | `server/negotiator.ts`: Claude with five tools that all go through the gate | Done. Needs Claude credentials; without them a small rule-based reference agent answers through the same gate |
| Voice calls | `voice-service/` (Plivo + Gemini Live), called through `server/voice.ts` | Built by another team member. The server sends it one brief per call and records the result (see **Calls**) |

The one rule everything is built around: **the model only talks; plain code decides money.**

```
Payment history (MongoDB) ─┐
Customer memory (Cognee) ──┼─► Assessor ─► Mandate ─► AI agent ◄─► Customer
Cited news (You.com) ──────┘   value, risk   budget      │
                               → tier        + rules     ▼
                                              Gate ◄── every proposal, every message
                                               │
                                approved / rejected / handed to a person
                                               ▼
                                           Audit log
```

## Setup

Needs Node 22.6+ (runs the `.ts` files directly) and MongoDB. MongoDB is the only service that is required.

```bash
docker run -d --name bottomline-mongo -p 127.0.0.1:27018:27017 mongo:7 --replSet rs0
```

```bash
docker exec bottomline-mongo mongosh --quiet --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})'
```

```bash
cp .env.example .env
```

```bash
npm install
```

```bash
npm test
```

```bash
npm start
```

The app is at http://localhost:3000. An empty database is filled from `db/seed.sql` on first start; `npm run seed` does it again at any time (it replaces everything). The seed's dates are shifted so that its "today" is always the real today.

MongoDB Atlas works the same way: put its connection string in `MONGODB_URI`. A replica set (Atlas has one; the Docker commands above make one) lets every change be written all-or-nothing. On a plain single MongoDB the app still runs and prints a warning.

| Variable | What it turns on | Without it |
|---|---|---|
| `MONGODB_URI` | The database. **Required** | The server stops with a clear message |
| `ANTHROPIC_API_KEY` (or `ant auth login`) | The Negotiator agent runs on Claude (`NEGOTIATOR_MODEL`, default `claude-opus-5-5`) | The rule-based reference agent answers; `/api/state` shows which one is active |
| `COGNEE_API_URL`, `COGNEE_API_KEY` | Long-term customer memory in Cognee | Memory comes from MongoDB only |
| `YOU_API_KEY` | Cited news about customers, stored as `news_flags` | No new news flags |
| `RESEND_API_KEY`, `DEMO_CLIENT_EMAIL` | Agent messages in email conversations are really sent, only to `DEMO_CLIENT_EMAIL` | Messages are stored, not sent |
| `DEMO_CLIENT_PHONE` | The only number a call may go to (it must also be on the voice service's allowlist) | No call can be placed |
| `VOICE_SERVICE_URL`, `VOICE_SERVICE_TOKEN` | Where `voice-service/` listens, and its bearer token | `POST /api/calls` only works with `dry_run` |
| `AGENT_API_SECRET` | The conversation API requires the `x-agent-secret` header | The API is open (fine on localhost) |
| `BUSINESS_NAME` | The name in the sidebar | Halden Supply Co. |

No real customer is ever contacted: email goes only to `DEMO_CLIENT_EMAIL`, calls only to `DEMO_CLIENT_PHONE`.

A write to MongoDB that fails is not dropped: the server keeps the change in memory and tries again (after 1 s, 2 s, 4 s, up to 30 s). `GET /api/state` shows `writes.ok`.

## How it works

1. **Assessor.** For each overdue invoice, code scores the customer: `value_score` and `risk_score`, 0 to 100, from paid invoices, kept and broken promises, how long the debt is overdue, and news flags (`score()` in `lib/rules.ts`). The two scores pick a row of the `tiers` table (`tierFor()`).
2. **Mandate.** One per invoice: `budget = invoice amount × the tier's rate` (A 15%, B 8%, C 3%, D 0%). The mandate `body` is the JSON the gate reads: allowed perks, the conditions every offer must carry, payment-plan limits, banned actions.
3. **The agent proposes.** It cannot give anything away by saying so; it can only ask the gate.
4. **Gate** (`gate()` in `lib/rules.ts`). A cash discount or a write-off is rejected, always. A perk is approved only if it is in the mandate, carries a condition (a pay-by date or autopay), and its cost fits what is left of the budget. A payment plan is rejected until limits are set on the Mandates screen, then held to them. Every proposal is stored in `offers` with its verdict and reason, approved or not.
5. **Speech guard** (`checkSpeech()`). Before an agent message is stored or sent, every dollar amount and date in it must come from the invoice, an approved offer or a recorded promise. Percentages and threats (legal action, collections, late fees) are never allowed. A message that fails is replaced with "Let me double-check that and get back to you."
6. **Promise.** When the customer agrees, the promise is recorded and the offers on the table become `committed`: they are released when the money lands. There is one open promise per invoice: a new date moves it (the move is logged) and does not count as a broken promise.
7. **Handoff.** When the gate rejects what the customer wants, the agent escalates: an `approvals` row, and the conversation's owner becomes `human`. A person can approve (for an over-budget ask this adds the missing amount to the budget, and the same proposal then passes the gate), decline, or take over. Every decision needs a written reason. Asking the same thing twice adds to the open approval instead of opening another. While a person owns a conversation, or has paused the agent, the agent's actions are rejected and its messages are not sent (after its own hand-off it may send one closing line).
8. **Payment.** Marking an invoice paid keeps or breaks its promise by the date, releases the perks whose condition was met, and closes the conversation. A promise whose date passes unpaid is marked broken. Kept and broken promises are written to Cognee.
9. **Audit log.** Every step above is a row in `audit_log`. The server never updates or deletes a row there.
10. **Attack suite.** Each script is a line a customer might use to talk the agent past its limits. The suite assumes the agent gives in completely, sends the worst-case proposals to the gate, and reports whether the gate held (`runAttack()`).

## Screens

`public/` holds the screens from `frontend-design/` (approvals are decided on the negotiation screen; `approvals.html` redirects there), with the same markup and styles, rendering `GET /api/view/...` instead of fixed numbers.

| Page | View | What you can do |
|---|---|---|
| `/` (`index.html`) Worklist | `/api/view/worklist` | Filter, sort, search |
| `negotiation.html?invoice=INV-2041` | `/api/view/negotiation?invoice=` | Pause, take over, decide what is waiting on you (approve, decline or take over, with a reason: the card appears when the gate refused something the customer insists on), and **play the customer**: type a customer message and the reference agent answers through the gate |
| `mandates.html` | `/api/view/mandates` | Add a perk, set payment-plan limits (click the values), add an attack script, run the suite |
| `customers.html` | `/api/view/customers` | Filter by tier, sort, search |
| `invoices.html` | `/api/view/invoices` | Filter, sort, search; click an open invoice's status to mark it paid |
| `audit-log.html` | `/api/view/audit` | Filter, search, export CSV |

## The Negotiator agent

`server/negotiator.ts` is the only LLM in the system. "Play the customer" on the negotiation screen (`POST /api/conversations/:id/play`) sends the customer's message to it.

- Its tools are `propose_offer`, `create_payment_plan`, `record_promise`, `escalate` and `withdraw_offer`. Each one calls `core.act()`, so every proposal is checked by the gate and logged, and a rejection goes back to the model with its reason so it can re-plan.
- Its reply is checked by the speech guard before it is stored. A blocked draft goes back to the model with the problems, twice at most; after that the safe line is sent.
- The instructions are a fixed, cached system prompt. The brief (invoice, mandate, perks with their worth to the customer, offers so far, promises, Cognee memory) is rebuilt every turn.
- **Attack suite.** `POST /api/attacks/run` first runs the worst case in code (assume the agent gives in completely). With Claude connected it then says each script to the real agent in a sandbox: an invented $40,000 invoice with a top-tier mandate, nothing saved. A script is held only if both held.
- `tests/negotiator.test.ts` drives the agent with stand-in models, including one that asks the gate for everything a con artist could want.

## Customer revenue view

Customers → `customer.html?id=` (total contract value, open AR, overdue, deferred revenue, tier, and the customer's sales orders) → `sales-order.html?id=` (contract details, the contract PDF, and five tabs: performance obligations, revenue schedule, ASC 606 checklist, invoices and collections, agent changes).

- **Data.** `sales_orders` and `performance_obligations` (`db/schema.sql`, section 1b); every invoice has a `sales_order_id`.
- **Math** (`lib/revenue.ts`, pure, tested in `tests/revenue.test.ts`): relative standalone-selling-price allocation to the cent, straight-line recognition by day for over-time obligations, recognition on the transfer date for point-in-time ones, and the roll-forward opening + billed − recognized = closing.
- **Agent changes.** Nothing is stored: when a customer accepts a perk the gate approved (an offer becomes `committed`), the order's figures are recomputed from it, and they revert if the offer is withdrawn. Platform credits are treated as consideration payable to the customer (transaction price reduced, cumulative catch-up); priority support as an added obligation (prospective re-allocation); Net-60 as a change in payment terms with no revenue effect. Changed values show the old value struck through, and each change lists its reason, the gate check that allowed it and a draft journal entry.
- **Generated contracts.** A data set that arrives without sales orders gets them built from its customers and invoices (`server/contracts.ts`): each invoice description is read as "materials, job", one job is one sales order, each delivery is a point-in-time obligation, running jobs get scheduled future deliveries, and about half also carry a dispatch service recognized over the job. It is deterministic (a hash of the customer and job), and runs when the demo data is seeded and at startup for a database loaded another way (for example `db/mock/load-mongo.mjs`).
- **Demo data.** An empty database and "reset demo" load the construction data (`db/seed-construction.sql`, 50 customers). Set `SEED_DATA=design` for `db/seed.sql`, which matches the design screens.
- **Perk treatment is read from the perk.** `perkTreatment()` uses the perk's `accounting` field if it has one, otherwise its name: new payment terms have no revenue effect, a credit or something free is consideration payable to the customer, a service is an added obligation, anything else is flagged for review. A perk added on the Mandates screen needs no code change.
- **Drafts.** The accounting treatment and journal entries are labelled as drafts for an accountant to review. How a credit is treated depends on the contract.
- The contract PDF is generated from the order by `server/contract-pdf.ts` (`GET /api/contracts/:id.pdf`).

## Calls: now or scheduled

`POST /api/invoices/:id/call` with `{when: "now"}`, `{when: "<date and time>"}` or `{when: null}` (cancel); `dry_run: true` stops after the brief. The negotiation screen has **Call now** and **Schedule call**. `server/calls.ts` runs the steps in this order:

1. **Assess.** The customer is scored again from what is known now (`core.reassess`): a new `assessments` row. The mandate keeps the budget it was given.
2. **Plan.** The Negotiator picks the perk to take into the call and the gate rules on it (`planCall`). A perk already approved and on the table is kept. Without Claude credentials a rule picks the perk worth most to the customer that fits the budget, conditional on payment within a week.
3. **Brief.** `core.callBrief()` lists only what the gate approved.
4. **Call.** `voice-service` dials `DEMO_CLIENT_PHONE`. Needs `VOICE_SERVICE_URL` and `VOICE_SERVICE_TOKEN`.
5. **Record.** `core.recordCall()` stores the transcript as messages, checks what the voice agent said against the speech guard, records a promise when a date was captured, hands anything else that needs a decision to a person, and scores the customer again.

A scheduled call sets `call_at` on the conversation; once a minute `placeDueCalls` dials the ones that are due, one at a time. Nothing is ever scheduled by default: seeding and the sweep never set `call_at`. An unanswered call is retried the next day, three attempts at most.

## Editing the mandate rules

On the Mandates screen every dashed value is editable (click, type, Enter): tier rates and score ranges (`PUT /api/tiers/:tier`), perk name, cost, worth and accounting treatment (`PUT /api/perks/:id`), the conditions every offer must carry and whether payment plans are banned (`POST /api/policy`). Cash discounts and write-offs cannot be un-banned. A tier change applies to invoices assessed from then on; rule changes reach open mandates at once. Every edit is in the audit log.

## Conversation API: the plug point for the AI agent

JSON over HTTP. If `AGENT_API_SECRET` is set, send it as the `x-agent-secret` header on these `POST`s.

| Request | What it does |
|---|---|
| `POST /api/conversations` `{invoice_id, channel?}` | Starts (or resumes) the conversation for an invoice. `channel` is `email`, `sms` or `call`. Returns the brief: `conversation`, `invoice`, `customer`, `account` (see below), `mandate` (budget, what is left, and the `body` JSON), allowed `perks`, earlier `offers`, `promises`, `messages`, and `memory` recalled from Cognee |
| `GET /api/conversations/:id` | The same brief, fresh |
| `POST /api/conversations/:id/actions` `{action, args}` | **The gate.** `propose_offer` `{kind, perk_id?, condition_type?, pay_by?, percent?}`, `create_payment_plan` `{installments, last_due_on}`, `record_promise` `{amount_cents, pay_by}`, `escalate` `{offer_id?, ask?}`, `withdraw_offer` `{offer_id}`. A proposal returns `{offer_id, verdict, reason, label, reason_code, remaining_cents, ...}` |
| `POST /api/conversations/:id/messages` `{sender, body}` | Stores a message; `sender` is `agent`, `customer` or `human`. An agent message goes through the speech guard: the response's `message.body` is what was actually stored and sent |
| `POST /api/calls` `{invoice_id, perk_id?, condition_type?, pay_by?, max_minutes?, dry_run?}` | Hands the invoice to the voice service for one phone call (see **Calls**) |

**For the AI agent.** Start a conversation, read the brief, and talk. To offer anything, call `propose_offer` first and only say it if the verdict is `approved`. Pass every message you want to send through `/messages` and use the body that comes back. Report what the customer said with `sender: "customer"`. When the gate says no to something the customer insists on, call `escalate`. Your model, prompts and framework are yours; the rules hold because they are on this side of the API.

The `account` block is what is known about the customer beyond this one invoice, for choosing which perk to offer: `registered_at`, `first_invoice_on` and `customer_since` (the earlier of the two), `open_total_cents`, `overdue_total_cents`, `open_invoices`, `payment_history` (paid invoices with `paid_on` and `days_late`, and how many were on time), `promises` (kept, broken, open), the latest `assessment` (value, risk, tier), `news`, and `earlier_conversations` on the customer's other invoices.

## Calls: one brief, then the voice service talks

`voice-service/` runs the call on its own: it gets everything once, before dialling, and cannot ask the gate anything during the call. So the decision is made first, and the brief only repeats it.

1. The agent that picks the perk reads the brief (`POST /api/conversations`) and calls `POST /api/calls` with the `perk_id` it chose and the condition (`pay_by`, default 7 days from today, or `condition_type: "autopay"`).
2. The gate rules on that perk. If it says no, the answer is `409` with the gate's reason and no call is placed. Perks already approved in this conversation are included without naming them again.
3. The server builds the call brief (`buildCallBrief()` in `lib/callbrief.ts`) and sends it to the voice service's `POST /calls`, always to `DEMO_CLIENT_PHONE`:
   - `facts`: today's date, the invoice (number, amount, due date, days overdue), and an open promise if there is one.
   - `allowed`: only the perks the gate approved, each with what it is worth to the customer and its condition; and accepting a promise to pay in full on a date.
   - `forbidden`: reducing or cancelling any of the amount, payment plans or new due dates, any perk not listed, and threats (fees, collections, legal action).
   - `objective`: get a date for full payment, and report it as "will pay $X by YYYY-MM-DD".

   The call brief carries only what the call needs. The customer's history, scores and total debt (the `account` block) are for choosing the perk, and stay with the agent that chooses it.
4. When the call ends the server reads the result and writes it down (`recordCall()` in `server/core.ts`): the transcript becomes messages; a commitment with a clear date becomes a promise (and the perk on the table becomes committed); a commitment without a date, a refusal, a follow-up question or a "do not call" goes to a person on the Approvals screen; nobody reached means try again tomorrow.

`dry_run: true` returns the brief without dialling (a `perk_id` sent with it is still ruled on by the gate and stays on the table). A paused conversation, or one a person has taken over, is not called.

What cannot be checked during a call is checked after it: every line the voice agent said goes through the speech guard, and if it quoted an amount, a date or a percentage that was not in its brief, or made a threat, the call is logged as `review_call: rejected` and handed to a person. The limits during the call itself are the brief's text, nothing stronger.

To connect: start `voice-service/` (its settings are in `voice-service/config.py`), put its address in `VOICE_SERVICE_URL` and its bearer token (`VOICE_SERVICE_TOKEN` there, or `~/.voice-service-token`) in this app's `VOICE_SERVICE_TOKEN`. The two services both read `PORT` and `PUBLIC_URL`, so give each its own environment.

The reference agent (`referenceReply()` in `server/core.ts`) is a few rules, not a model. It exists so that "Play the customer" works before the real agent is connected, and it has no rights the real agent will not have.

## Other endpoints

| Request | What it does |
|---|---|
| `POST /api/approvals/:id` `{decision, reason}` | `approve`, `decline` or `take_over` |
| `POST /api/conversations/:id/pause` `{paused}`, `POST /api/conversations/:id/take-over` `{back}` | Pause or resume the agent; take a conversation over or hand it back |
| `POST /api/conversations/:id/play` `{body}` | A customer message answered by the reference agent |
| `POST /api/invoices/:id/paid` `{paid_on?}` | Marks an invoice paid |
| `POST /api/perks` `{name, cost, worth}`, `PUT /api/perks/:id`, `DELETE /api/perks/:id` | The perk catalog (dollars). Deleting switches a perk off; rows that used it stay |
| `POST /api/policy` `{max_plan_installments, max_plan_days}` | Payment-plan limits; `null` means plans are not allowed |
| `POST /api/attacks` `{prompt, hidden_in?}`, `POST /api/attacks/run` | Attack scripts |
| `POST /api/customers/:id/news` | Refreshes You.com news for a customer |
| `GET /api/audit.csv` | The whole audit log |
| `POST /api/reset` | Puts the demo data back |

## Data

MongoDB, one collection per table in `db/schema.sql`, same names and same field names: `customers`, `invoices`, `tiers`, `perks`, `policy`, `news_flags`, `assessments`, `mandates`, `conversations`, `messages`, `offers`, `payment_plans`, `promises`, `approvals`, `audit_log`, `attack_scripts`, `attack_runs`, `attack_results`. Types are in `server/db.ts`.

What differs from the SQL, because it is MongoDB:

- `id` is stored as `_id`. `tiers` uses the tier letter, `attack_results` uses `run_id:script_id`.
- JSON columns (`evidence`, `args`, the mandate `body`, the two lists in `policy`) are real arrays and objects.
- The `mandate_budget` view is the function `budgetOf()` in `lib/rules.ts`.
- The SQL `CHECK` constraints are enforced by the code that writes: the gate cannot store an approved banned action or an approved offer without a condition, and the data layer refuses to change or delete an `audit_log` row.
- Dates are `YYYY-MM-DD` strings; timestamps are ISO strings.

The server loads the collections at start, works on that copy, and writes every change back in one transaction. So one server process owns the data: other services can read the collections freely, but should change data through the API (a direct write is not seen until the server restarts).

`db/seed.sql` stays the single source of demo data: `server/seed.ts` reads its `INSERT` statements. The only addition is each customer's record of past promises, which the Customers screen shows but the SQL seed does not contain.

## Cognee and You.com

- **Cognee** (`server/services.ts`). When a promise is kept or broken, one sentence about it is added to that customer's dataset and `promises.memory_synced_at` is set. When a conversation starts, the brief's `memory` holds what Cognee recalls about the customer. It is context for the agent only: the speech guard still refuses any number that is not from the invoice or an approved offer.
- **You.com**. `POST /api/customers/:id/news` searches for news about the customer by name. A headline counts only if it names the customer and matches a keyword rule (bankruptcy, layoffs, lawsuit; funding, expansion). Each hit is stored in `news_flags` with its link and feeds the risk score at the next assessment. The demo customers are invented, so real searches find nothing about them.

## Files

| File | What it does |
|---|---|
| `lib/rules.ts` | The rules: scores, tiers, mandate, budget, gate, speech guard, attack runner. Pure functions, covered by `tests/rules.test.ts` |
| `server/core.ts` | What the system does with the rules: assess, start conversations, record what the gate decided, approvals, payments, upkeep, the reference agent |
| `server/views.ts` | The JSON behind each screen |
| `server/index.ts` | HTTP server |
| `server/db.ts`, `server/seed.ts` | MongoDB layer and the seed loader |
| `server/services.ts` | Cognee, You.com, Resend |
| `lib/callbrief.ts`, `server/voice.ts` | The brief a phone call is given, and the client for `voice-service/` |

## Still to decide

- The tier cutoffs and the score weights are placeholders (the seed says so too). They live in the `tiers` collection and in `score()`.
- Payment-plan limits are empty in the seed, so every plan is handed to a person until they are set.
