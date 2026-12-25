import { useEffect } from "react";
import { desktop } from "../lib/desktop.ts";
import { useMe } from "../lib/session.ts";
import { useNeedsYou } from "../work/needs.ts";

let count = 0;
let name = "";
export function titleFor(page: string) {
  name = page;
  document.title = (count ? `(${count}) ` : "") + (page ? page + " · " : "") + "Lictory Shift";
}
function badge(n: number) {
  count = n;
  titleFor(name);
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) {
    icon.type = n ? "image/png" : "image/svg+xml";
    icon.href = n ? "/attention.png" : "/favicon.svg";
  }
  if (desktop) desktop.setBadge(n);
  else void navigator.setAppBadge?.(n).catch(() => {});
}
export function useBadge() {
  const { count: waiting } = useNeedsYou();
  const organization = useMe().me?.organization.name;
  useEffect(() => badge(waiting), [waiting]);
  useEffect(() => desktop?.setOrganizationName?.(organization ?? null), [organization]);
  useEffect(
    () => () => {
      name = "";
      badge(0);
    },
    [],
  );
}
