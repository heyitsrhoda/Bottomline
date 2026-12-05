# Bottomline

**Get paid without chasing.** A collections agent for small businesses. It looks at who owes what and how each client has paid before, decides what free perk it may offer in exchange for paying part of the debt, lets an AI agent make that offer on a phone call, and records everything for the next conversation.

Demo business: Fieldnote Studio, a 3-person design studio (all clients and amounts are sample data).

## Who builds what

| Part | Where it lives | Status |
|---|---|---|
| Data, rules, API (this repo) | `server/`, `lib/agent/` | Done |
| AI agent that talks to the client | separate service, plugs into the **call API** below | Built by someone else. A reference agent is included for tests |
| Voice (phone calls, speech↔text) | separate service, plugs into the **call API** or `server/voice.ts` | Built by someone else. Nothing here dials a phone |
| Web design | `public/` today; reads the **JSON API** below | Built by someone else. The existing pages keep working |

The one rule everything is built around: **the model only talks; plain code decides money.** What may be offered, to whom and for how much is computed by code. Every action the agent wants to take and every sentence it wants to say goes through code first.

```
Payment history (MongoDB) ─┐
Customer memory (Cognee) ──┼─► Assessor ─► Mandate ─► AI agent ◄─► Client
Cited news (You.com) ──────┘                │           │
                                            ▼           ▼
                                     Mandate gate ◄── every action, every sentence
                                            │
                          approved / rejected / escalated to the owner
                                            ▼
                                        Audit log
```

## Setup

Needs Node 23.6+ (runs the `.ts` files directly) and MongoDB. MongoDB is the only service that is required; everything else has a local fallback.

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

The app is at http://localhost:3000. An empty database is filled with demo data on first start. `npm run seed` puts the demo data back at any time (it replaces everything in the database).

MongoDB Atlas works the same way: put its connection string in `MONGODB_URI`. The replica set (Atlas has one; the Docker command above makes one) is what lets a payment, its invoice and the offers it earns be written all-or-nothing. On a plain single MongoDB the app still runs and prints a warning.

| Variable | What it turns on | Without it |
|---|---|---|
| `MONGODB_URI` | The database. **Required** | The server stops with a clear message |
| `ANTHROPIC_API_KEY` | Claude writes reminder emails and call summaries; the reference agent uses Claude | Safe templates, summaries written by code, scripted reference agent |
| `RESEND_API_KEY`, `DEMO_CLIENT_EMAIL` | Real emails, only to `DEMO_CLIENT_EMAIL` | Emails are saved to the outbox |
| `COGNEE_API_URL`, `COGNEE_API_KEY` | Long-term memory of conversations in Cognee | Memory comes from MongoDB only |
| `YOU_API_KEY` | Cited news about each client, for the risk score | No news signals |
| `DEMO_CLIENT_PHONE` | The only number the system may ever dial | No call can be placed |
| `AGENT_API_SECRET` | The call API requires the `x-agent-secret` header | The call API is open (fine on localhost) |

No client is ever really called or emailed: calls go only to `DEMO_CLIENT_PHONE`, emails only to `DEMO_CLIENT_EMAIL`.

## How a conversation works

1. **Assessor** (`lib/agent/assessor.ts`). From the client's paid invoices: risk (low / medium / high) and tier (`watch < new < standard < preferred`). A cited bad-news item from You.com raises the risk one step; good news never lowers it.
2. **Mandate** (`lib/agent/mandate.ts`). What may be offered to this client in this conversation: a short menu of "pay at least X by date D and get perk P". A perk's cost may be at most `budgetPercent` of the payment it rewards (3% by default). A better tier never gets a worse menu, so paying on time never costs a client. No menu if the invoice is disputed, an offer is already open on it, or the client got an offer in the last 90 days.
3. **The agent talks.** It can only propose actions (the tools in `lib/agent/negotiator.ts`).
4. **Mandate gate** (`decideAction` in `lib/agent/policy.ts`) rules on every action: approved, rejected, or escalated to the owner. Nothing about the account before the person is confirmed as the contact; only offers from the menu; one offer per conversation; payments at or above the auto-approve limit and promises more than 30 days out go to the owner.
5. **Speech guard** (`lib/agent/speech.ts`) checks every sentence before it is spoken: every dollar amount, percentage and date must come from the account or an approved offer, and there are no threats of legal action, collections or late fees. A sentence that fails is replaced with "Let me double-check that and get back to you."
6. **Audit log.** Every decision is written to the `audit` collection with the rule that made it.
7. **After the call** (`lib/agent/postcall.ts`). The outcome comes from what was recorded through the gate, never from the model's opinion. Claude adds a summary; if it reads a promise that was not recorded, the call is flagged for review. The summary goes to Cognee and is recalled before the next call.
8. **Payments** (`lib/agent/payments.ts`). The owner records money that arrived, with the date. If enough arrived by the offer's deadline day, the perk is **earned**; the owner delivers it and marks it **fulfilled**. Promises are marked kept or broken, and a broken one queues a follow-up call.

## Call API: the plug point for the AI agent and the voice layer

JSON over HTTP. If `AGENT_API_SECRET` is set, send it as the `x-agent-secret` header on every `POST`.

| Request | What it does |
|---|---|
| `POST /api/calls` `{clientId, channel?}` | Starts a conversation. `channel` is `"simulator"` (default, no restrictions) or `"voice"` (calling hours, weekly limits, consent, and the number must be `DEMO_CLIENT_PHONE`). Returns `{callId, say, voicemail, mandate, tools, system}`. Speak `say` first: it carries the AI and recording disclosure. If a machine answers, speak `voicemail` (it has no amount in it) and end |
| `POST /api/calls/:id/heard` `{text}` | What the client said, for the transcript |
| `POST /api/calls/:id/actions` `{tool, input}` | **The gate.** The agent proposes one action. Returns `{decision, reason, ...}`: for `get_account` the account, for `list_offers` the menu, for `propose_offer` the sentence it may now say |
| `POST /api/calls/:id/say` `{text}` | **The speech guard.** Returns `{ok, say, problems}`. Speak only `say` |
| `POST /api/calls/:id/end` `{recordingUrl?, answeredBy?}` | Ends the call and runs the after-call work. `answeredBy` is `human`, `machine` or `no_answer` |
| `POST /api/calls/:id/turn` `{text}` | One whole turn with the built-in reference agent: client text in, safe reply out, `{say, end, actions}` |
| `GET /api/calls`, `GET /api/calls/:id` | Transcript, actions, outcome, summary |

**For the AI agent.** Start a call, give your model the returned `tools` (and `system`, if you want our prompt), and for every tool call your model makes, send it to `/actions` and feed the result back. Before any sentence is spoken, pass it through `/say`. Report the client's words with `/heard`. Your model, prompts and framework are yours; the rules hold because they are on this side of the API. Tools: `confirm_right_party`, `get_account`, `list_offers`, `propose_offer`, `record_acceptance`, `record_promise`, `record_dispute`, `schedule_callback`, `escalate`, `mark_do_not_call`, `end_conversation`.

**For voice.** The pipeline must be speech → text → agent → text → speech, so the text passes through `/say` before it is spoken. A speech-to-speech model would skip the guard. Two ways to connect:

- Drive the call yourself: `POST /api/calls {clientId, channel:"voice"}`, then the calls above.
- Or let the server start calls: implement `VoiceProvider` from `server/voice.ts` and call `registerVoiceProvider(...)` at startup. Then **Call now** (`POST /api/clients/:id/call`) and the scheduler dial through it.

Until a voice service is connected, the scheduler only keeps the call queue up to date (`GET /api/queue`).

**Try it in text:**

```bash
npm run call -- oakline
```

You type what the client says. With no Claude key the reference agent is a scripted stand-in (`lib/agent/scripted.ts`); try "Yes, this is Jess", "Okay, deal", "No thanks, bye".

## JSON API for the web UI

Money is integer cents unless the field name says otherwise.

| Request | What it returns or does |
|---|---|
| `GET /api/state`, `GET /api/events` | Everything the current pages render; `events` pushes it live (server-sent events) |
| `GET /api/clients` | Every client: debt, days overdue, tier, risk, news, last call |
| `GET /api/clients/:id` | One client: assessment with cited news, invoices, payments, offers, promises, calls, and the menu the agent would get now |
| `GET /api/clients/:id/mandate` | The full mandate for that client |
| `POST /api/clients/:id/news` | Refreshes You.com news for the client now |
| `POST /api/clients/:id/pause` `{paused}` | Pauses or resumes chasing |
| `POST /api/clients/:id/call` | Places a call through the connected voice service |
| `GET /api/perks`, `POST /api/perks`, `PUT /api/perks/:id`, `DELETE /api/perks/:id` | The perk catalog. Body: `{name, cost, sayAs?, description?, minPay?, minPayPercentOfDebt?, tiers?, maxPerClient?, active?}` with `cost` and `minPay` in dollars |
| `GET /api/offers`, `POST /api/offers/:id/fulfil` | Every offer and its status; mark an earned perk as delivered |
| `POST /api/invoices/:id/payments` `{amount, receivedOn}` | Records a payment (dollars, `YYYY-MM-DD`) |
| `POST /api/invoices/:id/chase` | Sends a reminder email |
| `POST /api/approvals/:id` `{action, reply}` | `approve` or `reject`. Requests that came from a call are answered on the next call, not by email |
| `GET /api/queue` | Who to call next, most urgent first, and whether the calling rules allow it now |
| `GET /api/metrics?days=30` | Collected, perk cost, dollars collected per perk dollar, promises kept, calls with a result |
| `GET /api/audit?clientId=&callId=&limit=` | The audit log |
| `POST /api/limits` | The owner's limits, including `perksOn`, `perkBudgetPercent`, `perkPayWithinDays`, `maxPromiseDays`, `autoApproveUnder`, `callStartHour`, `callEndHour`, `callsPerDay`, `callsPerWeek` |
| `POST /api/reset` | Puts the demo data back |

Offer statuses: `proposed` (waiting for the owner) → `approved` (told to the client) → `accepted` → `earned` → `fulfilled`, or `expired`.

## Data

MongoDB collections: `settings`, `clients`, `invoices`, `payments`, `perks`, `offers`, `promises`, `calls`, `call_queue`, `approvals`, `audit`, `messages`, `outbox`. Shapes are in `server/db.ts`.

The server loads the collections at start, works on that copy, and writes every change back in one transaction. So one server process owns the data: other services can read the collections freely, but should change data through the API (a direct write is not seen until the server restarts).

## Cognee and You.com

- **Cognee** (`cogneeRemember`, `cogneeRecall` in `server/services.ts`). After each call with the right person, a paragraph about it (outcome, summary, objections, best time to reach them) is added to a dataset for that client and the graph is rebuilt. Before the next call the server asks Cognee what to remember and puts the answer in the mandate's `memory.notes`. Recall is context for the agent only: the speech guard still refuses any number that is not from the account.
- **You.com** (`searchNews`). Before a call, and at most once a day per client, the server searches for news about the client by name. Headlines are sorted by keyword rules in `lib/agent/news.ts` (bankruptcy, layoffs, closure, legal trouble; funding, expansion), and only if the headline names the client. Each signal keeps its link, shows in the client's assessment and in the audit log, and is never mentioned to the client. The demo clients are made up, so real searches find nothing about them.

## Files

| File | What it does |
|---|---|
| `server/index.ts` | HTTP server: pages, live state, emails, approvals, payments, the APIs above, and the once-a-minute scheduler |
| `server/agent.ts` | Builds mandates, runs call sessions, records what the gate decided, after-call work, call queue, metrics |
| `server/db.ts`, `server/seed.ts` | MongoDB layer and demo data |
| `server/services.ts` | Claude, Resend, Cognee, You.com, each with a fallback |
| `server/voice.ts` | The `VoiceProvider` interface |
| `lib/agent/*.ts` | The rules. Pure functions, no network, no database; `tests/` covers them, including the attack suite (`tests/attacks.test.ts`) |
| `PLAN.md` | The original plan. Since it was written, Cognee and You.com were added back, and voice, the AI agent and the design moved to other people |

## Emails

The earlier email flow still works: **Chase** picks a discount or credit within the owner's limits (`chooseOffer` + `decide`), Claude writes the email with placeholders, code fills in the numbers, and `checkReminder` refuses a draft with a number the model wrote itself. A deadline counts as met when the money arrived on or before the deadline's day: bank statements give a day, not an hour.
