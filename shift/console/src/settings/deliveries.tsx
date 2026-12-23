import { useQuery } from "@tanstack/react-query";
import { api, read } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { Time } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { Rows, Row } from "../ui/rows.tsx";
import { act } from "../ui/toast.tsx";

/** The hub's own words for what it does outside, in a person's. */
const deeds: Record<string, string> = {
  "change.publish": "Open or update a pull request",
  "change.merge": "Merge a change",
  "change.refresh": "Read checks and reviews",
  "checkpoint.delete": "Delete a saved branch",
  "host.poll": "Look for news on the code host",
  "issue.comment": "Comment on an issue",
  "issue.poll": "Look for new issues",
  "job.finished": "Finish a job",
  notify: "Send a notification",
};

/** What the hub could not do outside after several tries. Mostly there is nothing to say. */
export default function Deliveries() {
  const query = useQuery({
    queryKey: ["deliveries"],
    queryFn: () => read(api.deliveries.$get()).then((r) => r.failed),
    refetchInterval: 15_000,
  });
  if (!query.data?.length) return null;
  return (
    <Panel title="Failed deliveries">
      <Rows query={query} empty="">
        {(row) => (
          <Row
            key={row.id}
            title={deeds[row.kind] ?? row.kind}
            meta={
              <>
                Gave up after {plural(row.attempts, "try", "tries")}, <Time at={row.failedAt} /> ago
              </>
            }
          >
            <Button
              size="sm"
              onClick={() =>
                act(async () => {
                  await read(api.deliveries[":id"].retry.$post({ param: { id: row.id } }));
                  await query.refetch();
                }, "Trying again")
              }
            >
              Try again
            </Button>
          </Row>
        )}
      </Rows>
    </Panel>
  );
}
