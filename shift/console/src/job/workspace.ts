import type { JobView } from "@lictory/shift-contracts/api";
import { api, read } from "../lib/api.ts";
import { desktop, needsBrowser } from "../lib/desktop.ts";
import { act, toast } from "../ui/toast.tsx";

/** The agent stands still until a person says something. */
export const waitsForPerson = (job: JobView) => job.state === "waiting" || job.openRequests > 0;

/**
 * Opens the job's live workspace in a tab of its own. Browsers let a page open one only while they
 * handle the click, so the tab comes first and follows the address when the hub answers. The agent
 * controls what runs there: the tab must not reach back to the console.
 */
export async function openWorkspace(id: string): Promise<void> {
  if (desktop) return toast(needsBrowser, true);
  const tab = window.open("about:blank", "_blank");
  if (!tab)
    return toast("The browser blocked the new tab. Allow pop-ups for this site and retry.", true);
  tab.opener = null;
  const page = tab.document;
  page.title = "Opening workspace…";
  page.documentElement.style.colorScheme = document.documentElement.classList.contains("dark")
    ? "dark"
    : "light";
  page.body.style.font = "14px system-ui, sans-serif";
  page.body.textContent = "Opening workspace…";
  const worked = await act(async () => {
    const { url } = await read(api.jobs[":id"].workspace.$post({ param: { id } }));
    // Closed meanwhile: nobody wants it any more.
    if (!tab.closed) tab.location.replace(url);
  });
  if (!worked) tab.close();
}
