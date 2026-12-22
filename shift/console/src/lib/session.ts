import type { OrganizationCapability } from "@lictory/shift-contracts";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, Failure, onSignedOut, read, send } from "./api.ts";
import { client } from "./queries.ts";

const current = (signal: AbortSignal) => read(api.me.$get({}, { init: { signal } }));
export type Me = Awaited<ReturnType<typeof current>>;
/** Who is signed in, with which rights. Null: nobody. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async ({ signal }): Promise<Me | null> => {
    const previous = client.getQueryData<Me>(["me"]);
    try {
      const me = await current(signal);
      signal.throwIfAborted();
      if (previous && previous.person.id !== me.person.id) forget();
      return me;
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      if (error.kind === "unauthenticated") return null;
      // Their membership ended, or their way in is no longer enough: start over from what is true now.
      if (previous && (error.kind === "forbidden" || error.kind === "second_factor"))
        location.reload();
      throw error;
    }
  },
});
/** What this hub is and how to sign in to it. Known to everyone. */
export const instanceQuery = queryOptions({
  queryKey: ["instance"],
  queryFn: () => read(api.instance.$get()),
});
export function useMe() {
  const { data } = useQuery(meQuery);
  return {
    me: data ?? null,
    can: (capability: OrganizationCapability) => data?.capabilities.includes(capability) ?? false,
  };
}

const forget = () =>
  client.removeQueries({
    predicate: (q) => q.queryKey[0] !== "me" && q.queryKey[0] !== "instance",
  });
onSignedOut.run = () => {
  if (client.getQueryData(meQuery.queryKey)) client.setQueryData(meQuery.queryKey, null);
};

async function authenticate(path: string, body: object): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Failure("offline", "The hub cannot be reached. Check your connection and try again.");
  }
  const answer = (await response.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  if (response.ok) return answer;
  throw new Failure(
    response.status === 401 ? "unauthenticated" : "unavailable",
    answer?.error?.message ??
      (response.status === 401
        ? "Email or password is wrong."
        : `Signing in failed (${response.status}). Try again.`),
  );
}
async function enter() {
  // Nothing an earlier person loaded may show up in this session.
  forget();
  // Whoever still has to set up their second factor is asked to by the root.
  await client.fetchQuery({ ...meQuery, staleTime: 0 }).catch((error: unknown) => {
    if (!(error instanceof Failure && error.kind === "second_factor")) throw error;
  });
}
/** Signs in, or answers `code` when the second factor is still to come. */
export async function signIn(email: string, password: string): Promise<"code" | "done"> {
  const answer = await authenticate("sign-in/email", { email, password });
  if ((answer as { secondFactor?: boolean }).secondFactor) return "code";
  await enter();
  return "done";
}
export async function sendCode(code: string): Promise<void> {
  await authenticate("second-factor", { code });
  await enter();
}
/** Changes one's own second factor. */
export const secondFactor = async <T>(
  step: "set-up" | "confirm" | "remove",
  body: { password: string } | { code: string },
): Promise<T> =>
  (
    await send(`/api/auth/second-factor/${step}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json() as Promise<T>;
export async function signOut(): Promise<void> {
  await send("/api/auth/sign-out", { method: "POST" });
  client.setQueryData(meQuery.queryKey, null);
  forget();
}
