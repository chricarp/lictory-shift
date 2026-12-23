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
// Kept outside React: it is gone from the address after the first look, and React may look twice.
let held: string | null = null;
export const heldToken = () => held;
export const holdToken = () =>
  (held =
    takeToken(window.location, (url) =>
      window.history.replaceState(window.history.state, "", url),
    ) ?? held);
/** The same page at the address the hub takes changes from. Null: this is it. */
export const elsewhere = (
  shift: string,
  { origin, pathname, search }: Pick<Location, "origin" | "pathname" | "search">,
  token: string | null,
) =>
  origin === shift
    ? null
    : shift + pathname + search + (token ? `#${new URLSearchParams({ token })}` : "");
/** Links name their organization, so an invitation can offer that organization's own sign-in. */
export const organizationOf = (token: string) =>
  token.slice(0, Math.max(0, token.lastIndexOf(".")));
