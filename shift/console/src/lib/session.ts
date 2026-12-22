import type { OrganizationCapability } from "@lictory/shift-contracts";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, Failure, onSignedOut, organization, read, send } from "./api.ts";
import { client } from "./queries.ts";

const fetchMe = () => read(api.me.$get());
export type Me = Awaited<ReturnType<typeof fetchMe>>;
/** Who is signed in, in which organization, with which rights. Null: nobody. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async (): Promise<Me | null> => {
    try {
      return await fetchMe();
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      if (error.kind === "unauthenticated") return null;
      // The organization this browser remembers may be one the person has left.
      if (error.kind !== "forbidden" || !organization.get()) throw error;
      organization.set(null);
      return fetchMe();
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

export async function signIn(email: string, password: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  } catch {
    throw new Failure("offline", "The hub cannot be reached. Check your connection and try again.");
  }
  if (response.status === 401) throw new Failure("unauthenticated", "Email or password is wrong.");
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Failure(
      "unavailable",
      body?.error?.message ?? `Signing in failed (${response.status}). Try again.`,
    );
  }
  // Nothing an earlier person loaded may show up in this session.
  forget();
  await client.fetchQuery({ ...meQuery, staleTime: 0 });
}
export async function signOut(): Promise<void> {
  await send("/api/auth/sign-out", { method: "POST" });
  client.setQueryData(meQuery.queryKey, null);
  forget();
}
export async function switchOrganization(id: string): Promise<void> {
  organization.set(id);
  forget();
  await client.fetchQuery({ ...meQuery, staleTime: 0 });
}
