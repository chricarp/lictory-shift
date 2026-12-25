import { Failure } from "../lib/api.ts";
import { desktop, needsBrowser } from "../lib/desktop.ts";

/** Leaves for another site with a form post, the way GitHub takes an app's description. */
export function openForm(action: string, fields: Record<string, string>) {
  if (desktop) throw new Failure("unavailable", needsBrowser);
  const url = new URL(action);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1")
    throw new Error("Refusing to post to an address without HTTPS.");
  const form = Object.assign(document.createElement("form"), {
    method: "post",
    action: url.href,
    hidden: true,
  });
  for (const [name, value] of Object.entries(fields))
    form.append(Object.assign(document.createElement("input"), { type: "hidden", name, value }));
  document.body.append(form);
  form.submit();
  form.remove();
}
