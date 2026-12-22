import { afterEach, expect, test, vi } from "vitest";
import { client } from "./queries.ts";
import { meQuery, sendCode, signIn } from "./session.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  client.clear();
});

test("a right password signs nobody in while the second factor is missing", async () => {
  let complete = false;
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const path = String(input);
    if (path.endsWith("/sign-in/email")) return Response.json({ secondFactor: true });
    if (path.endsWith("/second-factor")) {
      complete = true;
      return Response.json({ user: { id: "p" } });
    }
    return complete
      ? Response.json({ person: { id: "p" } })
      : Response.json({ error: { kind: "unauthenticated", message: "No" } }, { status: 401 });
  });
  client.setQueryData(["jobs"], ["of somebody else"]);
  expect(await signIn("a@example.test", "password")).toBe("code");
  expect(client.getQueryData(meQuery.queryKey)).toBeUndefined();
  await sendCode("123456");
  expect(client.getQueryData(meQuery.queryKey)).toEqual({ person: { id: "p" } });
  expect(client.getQueryData(["jobs"])).toBeUndefined();
});
