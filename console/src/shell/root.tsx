import { useBadge } from "./badge.ts";
import { useQuery } from "@tanstack/react-query";
import { Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { Suspense, useEffect, useState } from "react";
import { lazy } from "../lib/code.ts";
import { meQuery, signOut } from "../lib/session.ts";
import { api, Failure, read } from "../lib/api.ts";
import { untilAnswered } from "../lib/live.ts";
import { useStore } from "../lib/store.ts";
import { Button } from "../ui/button.tsx";
import { Mark } from "../ui/mark.tsx";
import { Failed } from "../ui/states.tsx";
import { act, Toasts } from "../ui/toast.tsx";
import { useConnection } from "./connection.ts";
import { newJob, palette } from "./new-job-state.ts";
import { BottomBar, Sidebar } from "./sidebar.tsx";
import { ShortcutHelp } from "./shortcut-help.tsx";
import { Stopped } from "./stopped.tsx";
import { useGlobalShortcuts } from "./shortcuts.ts";

const SignIn = lazy(() => import("../auth/sign-in.tsx"));
const SecondFactorGate = lazy(() => import("../auth/second-factor.tsx"));
const LinkPage = lazy(() => import("../auth/links.tsx"));
// Not React's `lazy`: that holds back also what is loaded already, and with it the first letters.
const NewJob = lazy(() => import("../work/new-job.tsx"));
const Palette = lazy(() => import("./palette.tsx"));

/** The app for whoever is signed in, or the sign-in page at the same address. */
export function Root() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  // These links work for whoever holds them, signed in or not.
  const link = path === "/setup" || path === "/invite" || path === "/reset-password" ? path : null;
  const { data: me, error, refetch, isPending } = useQuery(meQuery);
  // Nothing else is on this page that could notice.
  const lost =
    me === undefined && error instanceof Failure && ["offline", "unavailable"].includes(error.kind);
  useEffect(
    () =>
      lost
        ? untilAnswered(
            () => read(api.me.$get()),
            () => void refetch(),
          )
        : undefined,
    [lost, refetch],
  );
  return (
    <>
      {link ? (
        <Suspense fallback={<Splash />}>
          <LinkPage path={link} />
        </Suspense>
      ) : isPending ? (
        <Splash />
      ) : error instanceof Failure && error.kind === "second_factor" ? (
        <Suspense fallback={<Splash />}>
          <SecondFactorGate />
        </Suspense>
      ) : me ? (
        <Shell key={me.person.id} />
      ) : me === null ? (
        <Suspense fallback={<Splash />}>
          <SignIn />
        </Suspense>
      ) : (
        <div className="dark grid h-full place-items-center text-foreground">
          <div>
            <Failed error={error} retry={refetch} />
            {error instanceof Failure && error.kind === "forbidden" && (
              <div className="text-center">
                <Button onClick={() => act(signOut)}>Sign out</Button>
              </div>
            )}
          </div>
        </div>
      )}
      <Toasts />
    </>
  );
}
const Splash = () => (
  <div role="status" aria-label="Loading" className="dark grid h-full place-items-center">
    <Mark className="size-8 animate-[breathe_1.6s_ease-in-out_infinite] text-muted-foreground" />
  </div>
);

function Shell() {
  useBadge();
  useConnection();
  useGlobalShortcuts();
  // Fetched before they are asked for: who types right after the shortcut loses no letter, and who
  // opens a job in a tunnel gets its page.
  const router = useRouter();
  useEffect(() => {
    const timer = setTimeout(() => {
      void NewJob.preload?.();
      void Palette.preload?.();
      void router.loadRouteChunk(router.routesByPath["/jobs/$jobId"]);
    }, 1500);
    return () => clearTimeout(timer);
  }, [router]);
  const composing = useStore(newJob);
  const searching = useStore(palette);
  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <a
        href="#main"
        className="fixed top-2 left-2 z-60 -translate-y-20 rounded-lg bg-ink px-4 py-2 text-ink-foreground focus:translate-y-0"
      >
        Skip to content
      </a>
      <Sidebar />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Stopped />
        <main
          id="main"
          tabIndex={-1}
          className="min-h-0 min-w-0 flex-1 overflow-hidden bg-background outline-none short:overflow-y-auto md:my-1.5 md:mr-1.5 md:rounded-xl"
        >
          <Outlet />
        </main>
      </div>
      <BottomBar />
      <RouteFocus />
      <ShortcutHelp />
      <Suspense>
        {composing && <NewJob />}
        {searching && <Palette />}
      </Suspense>
    </div>
  );
}

/** After a navigation, focus moves to the new page's heading and its name is announced. */
function RouteFocus() {
  const router = useRouter();
  const [name, setName] = useState("");
  useEffect(
    () =>
      router.subscribe("onRendered", ({ pathChanged, fromLocation }) => {
        if (!pathChanged || !fromLocation) return;
        let frames = 0;
        const arrive = () => {
          const main = document.getElementById("main");
          // A tab of the same page keeps focus where it was used.
          if (main?.contains(document.activeElement) && document.activeElement !== main) return;
          const heading = main?.querySelector<HTMLElement>("h1");
          (heading ?? main)?.focus({ preventScroll: true });
          // The page's own code may still be on its way.
          if (heading) setName(document.title.split(" · ")[0]!);
          else if (frames++ < 300) requestAnimationFrame(arrive);
        };
        requestAnimationFrame(arrive);
      }),
    [router],
  );
  return (
    <p role="status" className="sr-only">
      {name}
    </p>
  );
}
