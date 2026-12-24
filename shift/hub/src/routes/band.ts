import { z } from "zod";
import { readBand, readDoing } from "../domain/band.ts";
import { query, router } from "./kit.ts";

const scope = z.object({ projectId: z.string().optional(), mine: z.stringbool().optional() });

export const band = router()
  .get(
    "/band",
    query(
      scope.extend({
        machineId: z.string().optional(),
        hours: z.coerce.number().int().min(1).max(168).default(24),
      }),
    ),
    async (c) => c.json(await readBand(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .get("/doing", query(scope), async (c) =>
    c.json({ jobs: await readDoing(c.var.hub, c.var.principal, c.req.valid("query")) }),
  );
