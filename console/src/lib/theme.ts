import { createStore } from "./store.ts";

export type Theme = "system" | "light" | "dark";
const system = globalThis.matchMedia?.("(prefers-color-scheme: dark)");

// `public/theme.js` reads the same key before the first paint, so it is stored as plain text.
const stored = () => {
  try {
    const value = localStorage.getItem("shift.theme");
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
};
export const theme = createStore<Theme>(stored());

const apply = () =>
  document.documentElement.classList.toggle(
    "dark",
    theme.get() === "dark" || (theme.get() === "system" && Boolean(system?.matches)),
  );
theme.subscribe(() => {
  try {
    if (theme.get() === "system") localStorage.removeItem("shift.theme");
    else localStorage.setItem("shift.theme", theme.get());
  } catch {}
  apply();
});
system?.addEventListener("change", apply);
