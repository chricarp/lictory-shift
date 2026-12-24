import { lazyRouteComponent } from "@tanstack/react-router";

// A page's code is fetched when it is first needed, or a little before. The hub can be away just
// then, and then the page waits for it: a reload would only bring the browser's own error page.

const answers = () =>
  fetch("/healthz", { cache: "no-store", signal: AbortSignal.timeout(10_000) }).then(
    (response) => response.ok,
    () => false,
  );
/** Resolves when the hub answers, to whether it had been away. */
async function hubIsBack(): Promise<boolean> {
  if (await answers()) return false;
  do await new Promise((resolve) => setTimeout(resolve, 3000));
  while (!(await answers()));
  return true;
}

/**
 * Loads code, however long the hub is away. Code that a hub that answers does not have is of an
 * older release: that rejects, and the router loads the page again once somebody wants to see it.
 */
export const patient =
  <T>(load: () => Promise<T>, back = hubIsBack) =>
  async (): Promise<T> => {
    for (let missing = 0; ;) {
      try {
        return await load();
      } catch (error) {
        if (await back()) missing = 0;
        else if (++missing > 1) throw error;
      }
    }
  };

/** The router retries when a release replaced the asset, including for panels inside a page. */
export function lazy<T extends Record<string, unknown>, K extends keyof T = "default">(
  load: () => Promise<T>,
  name?: K,
) {
  return lazyRouteComponent<T, K>(patient<T>(load), name);
}
