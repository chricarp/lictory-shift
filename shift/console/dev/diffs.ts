import type { DiffFile } from "@lictory/shift-contracts/work";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Changes for the seed: two versions of files, and what git says is between them.

type Versions = Record<string, readonly [before: string | null, after: string | null]>;

export function diffOf(files: Versions): DiffFile[] {
  const dir = mkdtempSync(join(tmpdir(), "shift-seed-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=Seed", "-c", "user.email=seed@example.test", ...args],
      {
        encoding: "utf8",
        maxBuffer: 1 << 28,
      },
    );
  const put = (which: 0 | 1) => {
    for (const [path, versions] of Object.entries(files)) {
      const text = versions[which];
      const at = join(dir, path);
      if (text === null) rmSync(at, { force: true });
      else {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
    }
    git("add", "-A");
  };
  try {
    git("init", "-q");
    put(0);
    git("commit", "-q", "--allow-empty", "-m", "before");
    put(1);
    const lines = new Map(
      git("diff", "--cached", "--numstat")
        .trim()
        .split("\n")
        .map((row) => row.split("\t") as [string, string, string])
        .map(([added, deleted, path]) => [path, [Number(added), Number(deleted)]] as const),
    );
    const patches = new Map(
      git("diff", "--cached")
        .split(/^(?=diff --git )/m)
        .map((patch) => [/^diff --git a\/(.+) b\//.exec(patch)?.[1], patch] as const),
    );
    return Object.entries(files).map(([path, [before, after]]) => ({
      path,
      status: before === null ? "added" : after === null ? "deleted" : "modified",
      additions: lines.get(path)![0]!,
      deletions: lines.get(path)![1]!,
      patch: patches.get(path) ?? null,
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const refundBefore = `import { db } from "../db.ts";
import { append } from "../ledger/entries.ts";
import { Conflict } from "../errors.ts";
import type { Payment, Refund } from "../types.ts";

/** Gives the whole payment back. */
export async function refund(payment: Payment, reason: string): Promise<Refund> {
  if (payment.refundedAt) throw new Conflict("This payment was already refunded.");
  return db.transaction(async (tx) => {
    const entry = await append(tx, {
      paymentId: payment.id,
      amount: -payment.amount,
      currency: payment.currency,
      reason,
    });
    await tx.payments.update(payment.id, { refundedAt: entry.at });
    return { id: entry.id, amount: payment.amount };
  });
}

export const isRefunded = (payment: Payment) => payment.refundedAt !== null;
`;
const refundAfter = `import { db } from "../db.ts";
import { append, sumOf } from "../ledger/entries.ts";
import { Conflict, Invalid } from "../errors.ts";
import type { Payment, Refund } from "../types.ts";

type Options = { amount?: number; reason: string };

/** Gives a payment back, in full or in part. Without an amount: everything that is left. */
export async function refund(payment: Payment, { amount, reason }: Options): Promise<Refund> {
  if (amount !== undefined && !(Number.isInteger(amount) && amount > 0))
    throw new Invalid("The amount is a positive whole number of the smallest unit.");
  return db.transaction(async (tx) => {
    // Read again under the lock: another refund may have finished since the caller looked.
    const row = await tx.payments.lock(payment.id);
    const left = row.amount + (await sumOf(tx, row.id, "refund"));
    const back = amount ?? left;
    if (left === 0) throw new Conflict("This payment was already refunded.");
    if (back > left) throw new Conflict(\`Only \${left} can still be refunded.\`, { left });
    const entry = await append(tx, {
      paymentId: row.id,
      kind: "refund",
      amount: -back,
      currency: row.currency,
      reason,
    });
    if (back === left) await tx.payments.update(row.id, { refundedAt: entry.at });
    return { id: entry.id, amount: back, remaining: left - back };
  });
}

export const isRefunded = (payment: Payment) => payment.refundedAt !== null;
`;
const apiBefore = `import { Hono } from "hono";
import { z } from "zod";
import { refund } from "../refunds/refund.ts";
import { load } from "../payments/load.ts";

const input = z.object({ reason: z.string().max(200) });

export const refunds = new Hono().post("/payments/:id/refunds", async (c) => {
  const { reason } = input.parse(await c.req.json());
  const payment = await load(c.req.param("id"));
  return c.json(await refund(payment, reason), 201);
});
`;
const apiAfter = `import { Hono } from "hono";
import { z } from "zod";
import { refund } from "../refunds/refund.ts";
import { load } from "../payments/load.ts";

const input = z.object({
  reason: z.string().max(200),
  /** In the smallest unit. Left out: everything that is left. */
  amount: z.number().int().positive().optional(),
});

export const refunds = new Hono().post("/payments/:id/refunds", async (c) => {
  const { reason, amount } = input.parse(await c.req.json());
  const payment = await load(c.req.param("id"));
  return c.json(await refund(payment, { reason, amount }), 201);
});
`;
const refundTest = `import { expect, it } from "vitest";
import { paid } from "../test/payments.ts";
import { refund } from "./refund.ts";

it("gives back a part", async () => {
  const payment = await paid(5000);
  expect(await refund(payment, { amount: 1250, reason: "damaged" })).toMatchObject({
    amount: 1250,
    remaining: 3750,
  });
});
it("gives back what is left when no amount is named", async () => {
  const payment = await paid(5000);
  await refund(payment, { amount: 1250, reason: "damaged" });
  expect(await refund(payment, { reason: "returned" })).toMatchObject({ amount: 3750 });
});
it("refuses more than what is left", async () => {
  const payment = await paid(5000);
  await refund(payment, { amount: 4000, reason: "damaged" });
  await expect(refund(payment, { amount: 1001, reason: "again" })).rejects.toThrow("Only 1000");
});
it("never gives back more than was paid when two arrive together", async () => {
  const payment = await paid(5000);
  const both = await Promise.allSettled([
    refund(payment, { amount: 3000, reason: "one" }),
    refund(payment, { amount: 3000, reason: "two" }),
  ]);
  expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
});
`;
export const refundChange = () =>
  diffOf({
    "src/refunds/refund.ts": [refundBefore, refundAfter],
    "src/api/refunds.ts": [apiBefore, apiAfter],
    "src/refunds/partial.test.ts": [null, refundTest],
    "docs/api/refunds.md": [
      "# Refunds\n\nRefunds give the whole payment back.\n\n| Field | Meaning |\n| --- | --- |\n| `reason` | Shown on the statement |\n",
      "# Refunds\n\nRefunds give a payment back, in full or in part.\n\n| Field | Meaning |\n| --- | --- |\n| `reason` | Shown on the statement |\n| `amount` | In the smallest unit. Left out: everything that is left |\n\nMore than what is left answers `409` with `left`.\n",
    ],
  });
export const cartChange = () =>
  diffOf({
    "app/cart/store.ts": [
      `import { cookies } from "../http.ts";\n\nconst carts = new Map<string, Cart>();\n\nexport function cartOf(request: Request): Cart {\n  const { session } = cookies(request);\n  if (!carts.has(session)) carts.set(session, { items: [] });\n  return carts.get(session)!;\n}\n\nexport function add(request: Request, item: Item) {\n  cartOf(request).items.push(item);\n}\n`,
      `import { cookies } from "../http.ts";\n\nconst carts = new Map<string, Cart>();\n\nexport function cartOf(request: Request): Cart {\n  const { visitor } = cookies(request);\n  if (!carts.has(visitor)) carts.set(visitor, { items: [] });\n  return carts.get(visitor)!;\n}\n\nexport function add(request: Request, item: Item) {\n  const cart = cartOf(request);\n  const same = cart.items.find((i) => i.sku === item.sku);\n  if (same) same.count += item.count;\n  else cart.items.push(item);\n}\n`,
    ],
    "app/session.ts": [
      `export function renew(response: Response) {\n  response.headers.append("set-cookie", session(crypto.randomUUID()));\n}\n`,
      `export function renew(response: Response, visitor: string) {\n  response.headers.append("set-cookie", session(crypto.randomUUID()));\n  // The visitor outlives the session, so the cart does too.\n  response.headers.append("set-cookie", \`visitor=\${visitor}; Path=/; HttpOnly; Max-Age=2592000\`);\n}\n`,
    ],
    ".github/workflows/test.yml": [
      "name: test\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: pnpm test\n",
      "name: test\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n    steps:\n      - run: pnpm test --retry 2\n",
    ],
  });
export const chargeChange = () =>
  diffOf({
    "src/charge.ts": [
      "export async function charge(card: Card, amount: number) {\n  return processor.charge(card.token, amount);\n}\n",
      'export async function charge(card: Card, amount: number) {\n  if (hasExpired(card)) throw new PaymentRequired("This card has expired.");\n  return processor.charge(card.token, amount);\n}\n\n/** A card is good until the end of the month printed on it. */\nexport const hasExpired = ({ year, month }: Card, now = new Date()) =>\n  now >= new Date(Date.UTC(year, month, 1));\n',
    ],
  });
/** `count` handlers that all changed the same way. */
export const handlerChange = (count: number) =>
  diffOf(
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => {
        const area = ["orders", "payouts", "disputes", "customers"][i % 4]!;
        const lines = Array.from(
          { length: 6 + (i % 30) },
          (_, n) => `  const field${n} = body.field${n} ?? null;`,
        ).join("\n");
        return [
          `src/http/${area}/handler-${i + 1}.ts`,
          [
            `import { json } from "../body.ts";\n\nexport async function handler${i + 1}(request: Request) {\n  const body = await json(request);\n${lines}\n  return Response.json({ ok: true });\n}\n`,
            `import type { Context } from "../router.ts";\n\nexport async function handler${i + 1}({ body, reply }: Context) {\n${lines}\n  return reply({ ok: true });\n}\n`,
          ],
        ] as const;
      }),
    ),
  );
