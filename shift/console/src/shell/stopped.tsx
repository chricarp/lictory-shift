import { useQuery } from "@tanstack/react-query";
import { OctagonX, Play } from "lucide-react";
import { api, read } from "../lib/api.ts";
import { clock, plural } from "../lib/format.ts";
import { client, queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { createStore, useStore } from "../lib/store.ts";
import { Button } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { act, toast } from "../ui/toast.tsx";

/** Whether someone is asked if everything should stop. */
export const stopping = createStore(false);
export const resumeEverything = async () => {
  const worked = await act(async () => {
    await read(api.stop.$delete());
    await client.invalidateQueries();
  }, "Everything goes on");
  // The button is gone with the notice.
  if (worked) document.querySelector<HTMLElement>("#main h1")?.focus();
};

/** On every page while the organization is stopped: what waits, and the one way back. */
export function Stopped() {
  const { can } = useMe();
  const { data } = useQuery(queries.stop());
  const asking = useStore(stopping);
  return (
    <>
      <div role="status" className="shrink-0">
        {data && (
          <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 bg-destructive px-4 py-1.5 text-destructive-foreground md:mt-1.5 md:mr-1.5 md:rounded-xl forced-colors:border">
            <OctagonX className="size-4 shrink-0" aria-hidden />
            <p className="min-w-0 flex-1">
              <strong className="font-semibold">Everything is stopped</strong>
              <span>
                {data.since && ` since ${clock(data.since)}`}. {plural(data.projects, "project")}{" "}
                paused, {plural(data.jobs, "job")} on hold.
              </span>
            </p>
            {can("manageOrganization") && (
              <Button variant="primary" size="sm" onClick={resumeEverything}>
                <Play aria-hidden />
                Resume everything
              </Button>
            )}
          </div>
        )}
      </div>
      <Confirm
        open={asking}
        onClose={() => stopping.set(false)}
        title="Stop everything?"
        action="Stop everything"
        typed="stop"
        run={async () => {
          const { projects, jobs } = await read(api.stop.$post());
          await client.invalidateQueries();
          toast(`Stopped ${plural(jobs, "job")} and paused ${plural(projects, "project")}`);
        }}
      >
        Every running job stops and keeps its work. Nothing new starts until you resume everything.
      </Confirm>
    </>
  );
}
