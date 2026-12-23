import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { Failure, onSilence, send } from "../lib/api.ts";
import { openLive, type LiveState } from "../lib/live.ts";
import { applyLive, refetchAll } from "../lib/queries.ts";
import { createStore } from "../lib/store.ts";
import { clearFailures } from "../ui/toast.tsx";

export const connection = createStore<LiveState>("connecting");

/** Holds the live stream open while someone is signed in. */
export function useConnection() {
  const log = useRouterState({
    select: (s) => s.location.pathname.match(/^\/jobs\/([^/]+)/)?.[1] ?? "",
  });
  useEffect(() => {
    const start = () =>
      openLive({
        open: async (signal) => {
          try {
            return await send(`/api/v1/live?log=${encodeURIComponent(log)}`, {
              signal,
              headers: { accept: "text/event-stream" },
            });
          } catch (error) {
            // Access was revoked while this page was open. Drop cached organization data.
            if (error instanceof Failure && error.kind === "forbidden" && !signal.aborted)
              location.reload();
            throw error;
          }
        },
        onEvent: applyLive,
        onState: (state, missed) => {
          connection.set(state);
          if (state === "live" && missed) {
            clearFailures();
            refetchAll();
          }
        },
      });
    let live = document.hidden ? null : start();
    const back = () => live?.restart();
    // What nobody answered is read again when the stream is back.
    onSilence.run = back;
    const visible = () => {
      if (document.hidden) {
        live?.close();
        live = null;
      } else if (!live) {
        live = start();
        refetchAll();
      }
    };
    const lost = () => connection.set("offline");
    window.addEventListener("online", back);
    window.addEventListener("offline", lost);
    document.addEventListener("visibilitychange", visible);
    return () => {
      onSilence.run = () => {};
      live?.close();
      window.removeEventListener("online", back);
      window.removeEventListener("offline", lost);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [log]);
}
