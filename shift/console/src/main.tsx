import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { client } from "./lib/queries.ts";
import "./lib/theme.ts";
import { router } from "./router.tsx";
import { toast } from "./ui/toast.tsx";
import "./styles.css";

const error = new URLSearchParams(location.search).get("error");
if (error === "sso")
  toast("Single sign-on failed. Try again, or ask an owner: they see why in its settings.", true);
if (error === "github") toast("GitHub setup failed. Check your organization and reconnect.", true);
if (error === "sso" || error === "github")
  history.replaceState(history.state, "", location.pathname + location.hash);

// A new release removes the old one's files; a page still running the old one loads the new.
window.addEventListener("vite:preloadError", (event) => {
  const last = Number(sessionStorage.getItem("shift.reloaded"));
  if (Date.now() - last < 30_000) return;
  sessionStorage.setItem("shift.reloaded", String(Date.now()));
  event.preventDefault();
  location.reload();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* The hub's content policy allows no style elements. */}
    <CSPProvider disableStyleElements>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </CSPProvider>
  </StrictMode>,
);
