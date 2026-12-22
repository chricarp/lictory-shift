import { afterEach, expect, test, vi } from "vitest";
import { organization } from "./api.ts";
import { client } from "./queries.ts";
import { meQuery, switchOrganization } from "./session.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  client.clear();
  organization.set(null);
});

test("a refused organization switch leaves the current session, queries and write destination together", async () => {
  const member = (id: string) => ({ organization: { id }, person: { id: "p" } });
  const seen: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
    const org = new Headers(init.headers).get("x-shift-organization");
    seen.push(org);
    if (org === "revoked")
      return Response.json({ error: { kind: "forbidden", message: "Denied" } }, { status: 403 });
    return Response.json(member(org ?? "first"));
  });
  await client.fetchQuery(meQuery);
  client.setQueryData(["jobs"], ["first"]);
  await expect(switchOrganization("revoked")).rejects.toMatchObject({ kind: "forbidden" });
  expect(organization.get()).toBe("first");
  expect(client.getQueryData(["jobs"])).toEqual(["first"]);
  await switchOrganization("second");
  expect(seen).toEqual([null, "revoked", "second"]);
  expect(client.getQueryData(["jobs"])).toBeUndefined();
  expect(client.getQueryData(meQuery.queryKey)).toEqual(member("second"));
  expect(organization.get()).toBe("second");
});
