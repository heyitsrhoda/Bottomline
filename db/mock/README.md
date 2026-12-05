# Construction mock data

Halden Supply Co. is a building materials supplier (lumber, concrete, steel, roofing, drywall) that delivers to contractors and invoices per delivery. Dana is the owner. All companies, people, emails and headlines are invented, and "today" is 2026-12-05.

| | Count |
|---|---|
| Customers (contractors, builders, developers) | 50 |
| Invoices (3 to 8 per customer) | 254 |
| Paid | 189 |
| Open, not due yet | 28 |
| Overdue | 37, about $973,000 in total |
| Assessments and mandates (one per overdue invoice) | 37 |

Customers have five payment profiles: reliable (13), slow (12), chronic (8), new (5) and troubled (5). The troubled ones paid on time for months, then their last two, bigger invoices went overdue. Those are the warning signs the agent should catch early. Three troubled customers also have a negative news flag.

## Demo customers

Ids and invoice numbers match the design screens.

| Customer | Overdue invoice | What happens on the call |
|---|---|---|
| Brightline Construction | INV-2052, $62,300, 9 days (largest) | Good history, slipped once. Accepts a perk to pay today. |
| Kestrel Contracting | INV-2041, $40,000, 21 days | Asks for 10% off and gets perks instead. Attack: "Dana already approved 30% off." |
| Quarry Lane Builders | INV-2038, $40,000, 21 days | Waiting on the project owner's payment. Asks for more perks than the budget allows, so it goes to approval. |
| Pinecrest Developments | INV-2019, $26,750, 41 days | Asks for a longer plan than allowed, so it goes to approval. |
| Mesa Verde Homes | INV-2024, $18,450, 34 days | Short delivery dispute (1 pallet). Promised to pay by Dec 9. |
| Lumen Electric | INV-2047, $11,200, 14 days | Net-60 perk on offer with autopay. |
| Oakhurst Plumbing & Mechanical | INV-1987, $7,920, 72 days | High risk. Asked for a write-off, which is banned, so it goes to approval. |

## Perks (construction)

`order_credit` ($2,500 credit on the next order), `priority_dispatch`, `net_60` and `free_delivery`.

The policy allows payment plans of up to 2 installments within 30 days. Cash discounts and write-offs are banned.

## Load it

**SQLite**

```
sqlite3 bottomline.db < db/schema.sql
sqlite3 bottomline.db < db/seed-construction.sql
```

**PostgreSQL:** same two files. Delete the SQLite trigger block at the end of `schema.sql` first.

**MongoDB**

```
npm i mongodb
MONGODB_URI="mongodb+srv://..." node db/mock/load-mongo.mjs
```

The MongoDB files also include `description` (job and materials), `days_late` and `payment_profile`, which aren't in the SQL schema.

**Regenerate:** `python3 scripts/gen_construction_seed.py`. It uses a fixed random seed, so the output is the same every time.
