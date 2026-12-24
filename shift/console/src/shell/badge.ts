import { useEffect } from "react";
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
  void navigator.setAppBadge?.(n).catch(() => {});
}
export function useBadge() {
  const { count } = useNeedsYou();
  useEffect(() => badge(count), [count]);
  useEffect(
    () => () => {
      name = "";
      badge(0);
    },
    [],
  );
}
