import { useEffect } from "react";
import { organization, send } from "../lib/api.ts";
import { openLive, type LiveState } from "../lib/live.ts";
import { applyLive, refetchAll } from "../lib/queries.ts";
import { createStore } from "../lib/store.ts";

export const connection = createStore<LiveState>("connecting");

/** Holds the live stream open while someone is signed in. */
export function useConnection() {
  useEffect(() => {
    const start = () =>
      openLive({
        open: (signal) =>
          send("/api/v1/live", { signal, headers: { accept: "text/event-stream" } }),
        onEvent: applyLive,
        onState: (state, missed) => {
          connection.set(state);
          if (state === "live" && missed) refetchAll();
        },
      });
    let live = start();
    const back = () => live.restart();
    const visible = () => document.visibilityState === "visible" && live.retry();
    const lost = () => connection.set("offline");
    const stop = organization.subscribe(() => {
      live.close();
      live = start();
    });
    window.addEventListener("online", back);
    window.addEventListener("offline", lost);
    document.addEventListener("visibilitychange", visible);
    return () => {
      live.close();
      stop();
      window.removeEventListener("online", back);
      window.removeEventListener("offline", lost);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
}
