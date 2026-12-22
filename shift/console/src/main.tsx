import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { client } from "./lib/queries.ts";
import "./lib/theme.ts";
import { router } from "./router.tsx";
import "./styles.css";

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
