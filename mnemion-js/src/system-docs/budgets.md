---
slug: budgets
title: "Budgets and shared ledgers"
---
# Budgets and shared ledgers

A budget is records, not cells. Agents in separate conversations can all work on one budget at once when every change they make is a new entry, and every total is derived on read. Nothing a writer has to remember to keep in step is ever stored.

## The shape

Two dataset patterns and one relation:

1. **`budgets`** (dataset): one entry per line of the budget. Facets: `category` (text), `period` (datetime, resolution `day`, the month's first day), `planned` (number), optional `notes`.
2. **`expenses`** (dataset): one entry per transaction. Facets: `description` (text), `amount` (number), `spent_on` (datetime, resolution `day`), optional `payee`, `notes`.
3. **`charged-to`** relation: source `["expenses"]`, target `["budgets"]`, cardinality `one`, inverse `charges`. Declare it `required: true` so every expense names the line it comes out of.

Then set the derived facets on `budgets` with `set_computed`:

```json
{"type": "set_computed", "pattern_name": "budgets", "computed": [
  {"name": "spent", "rollup": {"relation": "charges", "fn": "sum", "facet": "amount"}},
  {"name": "expenses", "rollup": {"relation": "charges", "fn": "count"}},
  {"name": "remaining", "formula": "planned - spent"},
  {"name": "used_pct", "formula": "spent / planned * 100"}
]}
```

A rollup names the relation from this pattern's side: `budgets` is the target of `charged-to`, so it reads the relation by its inverse, `charges`. A formula can use numeric facets and any computed facet declared before it.

For the web app, give `budgets` a table view that totals its money columns, and `expenses` a table plus a chart:

```json
{"pattern": "budgets", "name": "default", "view_type": "table",
 "config": "{\"columns\": [\"category\", \"planned\", \"spent\", \"remaining\", \"used_pct\"], \"totals\": [\"planned\", \"spent\", \"remaining\"]}"}
```

The table shows computed facets as read-only columns and refreshes them live when any conversation records an expense.

## Recording, from any conversation

- **An expense is a create.** `mutate expenses create {description, amount, spent_on, _relate: {"charged-to": "budgets/3"}}`. Creates never conflict, so two conversations recording at the same moment both land. Several at once: one `batch`.
- **Never keep a running total in a stored facet.** Read `spent` and `remaining` instead. A stored total updated by two conversations loses one of the updates.
- **Changing a plan is an update.** Pass the `version` you read, so a change made meanwhile by another conversation is refused rather than overwritten: read again, then retry.
- **Correcting an expense**: update it, or archive it and create the right one. An archived expense drops out of every rollup.
- **Moving an expense to another line**: unlink `charged-to` and link the new line in one batch.

## Reading the budget

- Where the budget stands: `query budgets` (each row carries `spent`, `expenses`, `remaining`, `used_pct`), or `resolve` one line.
- Spending by period or payee: `query expenses` with `group_by` (`spent_on:month`, `payee`) and `aggregate: [{"fn": "sum", "facet": "amount"}]`.
- Over budget: read `budgets` and look for `remaining < 0`. Computed facets can't be filtered or sorted in the query itself; read the rows and compare.

Tell the human where the budget lives on the web and which line an expense went to. When a category doesn't exist yet, ask before adding a budget line for it.
