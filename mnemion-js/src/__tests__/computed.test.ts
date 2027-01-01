// Computed facets (computed.ts): rollups across a relation and formulas, derived
// on every trusted read and never stored. The budget shape from
// src/system-docs/budgets.md is the fixture: budget lines, expenses charged to
// them, spent/remaining derived.

import { describe, it, expect } from "vitest";
import type { HiveDO } from "../../entities/Hive/hive";
import { getStore } from "./helpers";
import { parseFormula, evalFormula } from "../../entities/Hive/computed";
import { validateViewSpec } from "../../shared/core/view-palette";

type Store = DurableObjectStub<HiveDO>;

const propose = async (store: Store, change: Record<string, unknown>) =>
  JSON.parse(await store.proposeChange(`test ${change.type}`, JSON.stringify(change)));
const apply = async (store: Store, id: string) => JSON.parse(await store.applyChange(id));
async function evolve(store: Store, change: Record<string, unknown>) {
  const p = await propose(store, change);
  if (p.error) throw new Error(p.message);
  const a = await apply(store, p.change_id);
  if (a.error) throw new Error(a.message);
  return a;
}
/** Create an entry; returns the response with `id` lifted from `entry.id`. */
const create = async (store: Store, pattern: string, data: Record<string, unknown>) => {
  const r = JSON.parse(await store.mutate(pattern, "create", JSON.stringify(data)));
  return { ...r, id: r.entry?.id };
};

const BUDGET_COMPUTED = [
  { name: "spent", rollup: { relation: "charges", fn: "sum", facet: "amount" } },
  { name: "expense_count", rollup: { relation: "charges", fn: "count" } },
  { name: "remaining", formula: "planned - spent" },
  { name: "used_pct", formula: "spent / planned * 100" },
];

async function budgetHive(): Promise<Store> {
  const store = getStore();
  await evolve(store, {
    type: "create_pattern", pattern_name: "budgets", pattern_description: "Budget lines", doctrine: "One line per category",
    pattern_class: "dataset",
    facets: [{ name: "category", type: "text", required: true }, { name: "planned", type: "number" }],
  });
  await evolve(store, {
    type: "create_pattern", pattern_name: "expenses", pattern_description: "Expenses", doctrine: "One per transaction",
    pattern_class: "dataset",
    facets: [{ name: "description", type: "text" }, { name: "amount", type: "number", required: true }],
  });
  await evolve(store, {
    type: "declare_relation", name: "charged-to", inverse: "charges", cardinality: "one", behaviors: [],
    source: ["expenses"], target: ["budgets"],
    description: "An expense is charged to the budget line it comes out of. Use it for every expense so the line's spent and remaining are derived. Example: expenses/4 charged-to budgets/1.",
  });
  return store;
}

describe("formulas", () => {
  const known = new Set(["planned", "spent", "due-date"]);
  it("parse with precedence and parentheses, and evaluate", () => {
    const ast = parseFormula("planned - spent * 2", known);
    expect(typeof ast).not.toBe("string");
    expect(evalFormula(ast as any, { planned: 100, spent: 30 })).toBe(40);
    expect(evalFormula(parseFormula("(planned - spent) * 2", known) as any, { planned: 100, spent: 30 })).toBe(140);
    expect(evalFormula(parseFormula("-spent + 0.1 + 0.2", known) as any, { spent: 0 })).toBe(0.3);
  });
  it("yield null for a missing operand or a division by zero", () => {
    expect(evalFormula(parseFormula("spent / planned", known) as any, { spent: 5, planned: 0 })).toBeNull();
    expect(evalFormula(parseFormula("planned - spent", known) as any, { spent: 5, planned: null })).toBeNull();
  });
  it("refuse unknown names, stray tokens and unbalanced parentheses", () => {
    expect(parseFormula("planned - rent", known)).toContain('"rent"');
    expect(parseFormula("planned-spent", known)).toContain("put spaces around -");
    expect(parseFormula("(planned - spent", known)).toContain("closing parenthesis");
    expect(parseFormula("planned spent", known)).toContain("Unexpected");
    expect(parseFormula("planned; drop", known)).toContain("Unexpected character");
  });
});

describe("set_computed", () => {
  it("derives rollups and formulas on query and entry reads, from whatever is linked now", async () => {
    const store = await budgetHive();
    await evolve(store, { type: "set_computed", pattern_name: "budgets", computed: BUDGET_COMPUTED });
    const food = (await create(store, "budgets", { category: "Food", planned: 400 })).id;
    const rent = (await create(store, "budgets", { category: "Rent", planned: 1200 })).id;
    await create(store, "budgets", { category: "Travel" });

    // Two "conversations" each record an expense: creates never conflict.
    await create(store, "expenses", { description: "Groceries", amount: 120.5, _relate: { "charged-to": `budgets/${food}` } });
    await create(store, "expenses", { description: "Market", amount: 79.5, _relate: { "charged-to": `budgets/${food}` } });
    const late = (await create(store, "expenses", { description: "Rent", amount: 1250, _relate: { "charged-to": `budgets/${rent}` } })).id;

    const rows = JSON.parse(await store.query("budgets", "", "", "id", 100, false)).entries;
    const byCat = Object.fromEntries(rows.map((r: any) => [r.category, r]));
    expect(byCat.Food).toMatchObject({ spent: 200, expense_count: 2, remaining: 200, used_pct: 50 });
    expect(byCat.Rent).toMatchObject({ spent: 1250, remaining: -50 });
    // Nothing linked: sum and count are 0; a formula over a missing planned is null.
    expect(byCat.Travel).toMatchObject({ spent: 0, expense_count: 0, remaining: null, used_pct: null });

    // Archiving an expense drops it out of the rollup.
    await store.mutate("expenses", "archive", JSON.stringify({ id: late }));
    const entry = JSON.parse(await store.getEntry("budgets", rent)).entry;
    expect(entry).toMatchObject({ spent: 0, remaining: 1200 });

    // Nothing is stored: the table has no such columns.
    const schema = JSON.parse(await store.getSchema("budgets"));
    expect(schema.facets.map((f: any) => f.name)).not.toContain("spent");
    expect(schema.computed.map((c: any) => c.name)).toEqual(["spent", "expense_count", "remaining", "used_pct"]);
    const index = JSON.parse(await store.getIndex());
    expect(index.patterns.find((p: any) => p.name === "budgets").computed).toHaveLength(4);
  });

  it("projects computed facets on request and refuses to sort by one", async () => {
    const store = await budgetHive();
    await evolve(store, { type: "set_computed", pattern_name: "budgets", computed: BUDGET_COMPUTED });
    const food = (await create(store, "budgets", { category: "Food", planned: 400 })).id;
    await create(store, "expenses", { description: "Groceries", amount: 100, _relate: { "charged-to": `budgets/${food}` } });
    const rows = JSON.parse(await store.query("budgets", "", "category,remaining", "", 100, false)).entries;
    expect(rows).toEqual([{ id: food, category: "Food", remaining: 300 }]);
    const sorted = JSON.parse(await store.query("budgets", "", "", "-remaining", 100, false));
    expect(sorted.error).toBe(true);
    expect(sorted.message).toContain("computed facet");
  });

  it("refuses bad declarations with the reason", async () => {
    const store = await budgetHive();
    const refuse = async (computed: unknown) => (await propose(store, { type: "set_computed", pattern_name: "budgets", computed })).message as string;
    expect(await refuse([{ name: "planned", formula: "1" }])).toContain("already a stored facet");
    expect(await refuse([{ name: "x", rollup: { relation: "nope", fn: "sum", facet: "amount" } }])).toContain('No stored relation "nope"');
    expect(await refuse([{ name: "x", rollup: { relation: "charges", fn: "median", facet: "amount" } }])).toContain("fn");
    expect(await refuse([{ name: "x", rollup: { relation: "charges", fn: "sum" } }])).toContain("needs the facet");
    expect(await refuse([{ name: "x", formula: "category * 2" }])).toContain('"category"');
    // A formula may only use computed facets declared BEFORE it.
    expect(await refuse([{ name: "remaining", formula: "planned - spent" }, { name: "spent", rollup: { relation: "charges", fn: "sum", facet: "amount" } }])).toContain('"spent"');
    expect(await refuse([{ name: "x", formula: "1", rollup: { relation: "charges", fn: "count" } }])).toContain("exactly one");
    expect((await propose(store, { type: "set_computed", pattern_name: "_views", computed: [] })).message).toContain("user patterns");
  });

  it("clears with null, and blocks what would strand a computed facet", async () => {
    const store = await budgetHive();
    await evolve(store, { type: "set_computed", pattern_name: "budgets", computed: BUDGET_COMPUTED });

    // drop_facet: a formula reads planned; a rollup on budgets sums expenses.amount.
    const dropPlanned = await propose(store, { type: "drop_facet", pattern_name: "budgets", facet: "planned" });
    expect(JSON.stringify(dropPlanned)).toContain("budgets.remaining");
    const dropAmount = await propose(store, { type: "drop_facet", pattern_name: "expenses", facet: "amount" });
    expect(JSON.stringify(dropAmount)).toContain("budgets.spent");
    // retire_relation: a rollup reads it.
    const retire = await propose(store, { type: "retire_relation", name: "charged-to" });
    expect(retire.error).toBe(true);
    expect(retire.message).toContain("budgets.spent");
    // add_facet can't shadow a computed name.
    const shadow = await propose(store, { type: "add_facet", pattern_name: "budgets", facets: [{ name: "spent", type: "number" }] });
    expect(shadow.message).toContain("computed facet");

    await evolve(store, { type: "set_computed", pattern_name: "budgets", computed: null });
    expect(JSON.parse(await store.getSchema("budgets")).computed).toBeUndefined();
    const id = (await create(store, "budgets", { category: "Food", planned: 1 })).id;
    expect(JSON.parse(await store.getEntry("budgets", id)).entry.spent).toBeUndefined();
  });

  it("lets a table view name and total a computed facet", async () => {
    const store = await budgetHive();
    await evolve(store, { type: "set_computed", pattern_name: "budgets", computed: BUDGET_COMPUTED });
    const ok = await create(store, "_views", {
      pattern: "budgets", name: "default", view_type: "table",
      config: JSON.stringify({ columns: ["category", "planned", "spent", "remaining"], totals: ["planned", "spent", "remaining"] }),
    });
    expect(ok.error).toBeUndefined();
    const bad = await create(store, "_views", {
      pattern: "budgets", name: "other", view_type: "table", config: JSON.stringify({ totals: ["ghost"] }),
    });
    expect(bad.error).toBe(true);
    expect(validateViewSpec("table", JSON.stringify({ totals: "planned" }), null)).toEqual(["config.totals must be an array of facet names."]);
  });
});
