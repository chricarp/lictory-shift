/**
 * The secret of a setup, invitation or reset link. It arrives after the `#`, which browsers never
 * send, and leaves the address at once so it stays out of history, bookmarks and screenshots.
 */
export function takeToken(
  location: Pick<Location, "hash" | "pathname" | "search">,
  forget: (url: string) => void,
) {
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  if (location.hash) forget(location.pathname + location.search);
  return token;
}
/** Links name their organization, so an invitation can offer that organization's own sign-in. */
export const organizationOf = (token: string) =>
  token.slice(0, Math.max(0, token.lastIndexOf(".")));
