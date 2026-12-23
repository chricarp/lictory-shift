import { api, read } from "../lib/api.ts";
import { client } from "../lib/queries.ts";
import { act } from "../ui/toast.tsx";

/** Starts a repair of the newest failed run and shows its job. */
export const tryRepair = (id: string, show: (jobId: string) => unknown) =>
  act(async () => {
    const { job } = await read(api.projects[":id"].repair.$post({ param: { id } }));
    await client.invalidateQueries({ queryKey: ["project", id] });
    await show(job.id);
  });
