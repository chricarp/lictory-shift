import { budgetInput, usageQuery } from "@lictory/shift-contracts";
import { createBudget, listBudgets, removeBudget, updateBudget } from "../domain/budgets.ts";
import { outcomes, readUsage } from "../domain/usage.ts";
import { body, done, query, router } from "./kit.ts";

export const usage = router()
  .get("/usage/outcomes", query(usageQuery), async (c) => {
    const { mine, ...rest } = c.req.valid("query");
    return c.json(await outcomes(c.var.hub, c.var.principal, { ...rest, mine: String(mine) }));
  })
  .get("/usage", query(usageQuery), async (c) => {
    // The parsed flag is a boolean; the domain takes what a client sends.
    const { mine, ...rest } = c.req.valid("query");
    return c.json(
      await readUsage(c.var.hub, c.var.principal, { ...rest, mine: mine ? "true" : "false" }),
    );
  })
  .get("/budgets", async (c) => c.json({ budgets: await listBudgets(c.var.hub, c.var.principal) }))
  .post("/budgets", body(budgetInput), async (c) =>
    c.json({ id: await createBudget(c.var.hub, c.var.principal, c.req.valid("json")) }, 201),
  )
  .put("/budgets/:id", body(budgetInput), async (c) => {
    await updateBudget(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .delete("/budgets/:id", async (c) => {
    await removeBudget(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  });
