# Bottomline frontend design

Static design reference for the Bottomline receivables UI. Seven screens, plain HTML with inline styles, no build step and no JavaScript. Open `index.html` in a browser and use the sidebar to move between screens.

## Screens

| File | Screen | What it shows |
| --- | --- | --- |
| `index.html` | Worklist | Overdue totals, aging, and the prioritized table of overdue invoices |
| `negotiation.html` | Negotiation | One invoice: assessment, mandate, `mandate.json`, the conversation with gate verdicts, and the audit trail |
| `approvals.html` | Approvals | Asks the agent could not decide, with the budget math and the human decision |
| `mandates.html` | Mandates | Tier rates, perk catalog, required conditions, banned actions, attack suite |
| `customers.html` | Customers | Tier, value and risk scores, overdue balance, promise history |
| `invoices.html` | Invoices | Every invoice with due date, status and promise date |
| `audit-log.html` | Audit log | Every assessor, mandate, gate and agent action with its result and evidence |

`canvas-source/` holds the original design-canvas files the pages were exported from. They need the canvas runtime and will not open on their own.

## Design tokens

| Token | Value |
| --- | --- |
| Page background | `#F5F5F7` |
| Surface | `#FFFFFF` |
| Sidebar | `#FBFBFD` |
| Divider | `#E5E5EA` |
| Control border | `#D1D1D6` |
| Text | `#1D1D1F` |
| Secondary text | `#636366` |
| Accent (buttons, links, selected) | `#047857` |
| Accent tint | `#E7F3EE` with `#065F46` text |
| Attention | `#C2410C` |
| Card radius | 12px |
| Control radius | 8px |
| Control height | 36px |

Type is the system UI font (`-apple-system`, falling back to Inter), 14px body, with tabular numbers. Monospace is used only for tool calls and JSON.

Status chips: Scheduled `#F2F2F7`, Promised `#FFF4D1`, Needs human `#FFE9D6`, Negotiating `#E3EEFF`, Rejected `#FFE5E3`, Approved or Paid `#E7F3EE`.

## Data

Everything on screen is invented seed data. Tier cutoffs (value 60, risk 30 and 50) and the payment-plan limits (`[PLAN LIMITS]`, `[MAX INSTALLMENTS]`, `[MAX LENGTH]`) are placeholders. Tier rates and the perk catalog come from the idea statement.
