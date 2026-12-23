import { deeds } from "@lictory/shift-contracts/notifications";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, read } from "../lib/api.ts";
import { plural, visibleText } from "../lib/format.ts";
import { client } from "../lib/queries.ts";
import { Time } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { Rows, Row } from "../ui/rows.tsx";
import { act } from "../ui/toast.tsx";
import { SettingsActions } from "./settings.tsx";

/** What the hub could not do outside after several tries, and why. */
export default function Deliveries() {
  const query = useQuery({
    queryKey: ["deliveries"],
    queryFn: () => read(api.deliveries.$get()).then((r) => r.failed),
    refetchInterval: 15_000,
  });
  const take = (step: "retry" | "dismiss", id?: string) =>
    act(
      async () => {
        await read(api.deliveries.steps.$post({ json: { step, ...(id && { id }) } }));
        await Promise.all([query.refetch(), client.invalidateQueries({ queryKey: ["attention"] })]);
      },
      step === "retry" ? "Trying again" : "Dismissed",
    );
  return (
    <>
      {(query.data?.length ?? 0) > 1 && (
        <SettingsActions>
          <Button variant="ghost" onClick={() => take("dismiss")}>
            Dismiss all
          </Button>
          <Button onClick={() => take("retry")}>Try all again</Button>
        </SettingsActions>
      )}
      <Panel>
        <Rows query={query} empty="Nothing failed.">
          {({ id, kind, attempts, failedAt, error, job, project }) => {
            const deed = deeds[kind] ?? kind;
            return (
              <Row
                key={id}
                title={
                  <>
                    {job ? (
                      <Link
                        to="/jobs/$jobId"
                        params={{ jobId: job.id }}
                        className="underline underline-offset-3"
                      >
                        {job.name}
                      </Link>
                    ) : (
                      project?.name
                    )}
                    {(job || project) && " · "}
                    {deed}
                  </>
                }
                meta={
                  <>
                    {error && (
                      <span className="block wrap-anywhere text-destructive">
                        {visibleText(error)}
                      </span>
                    )}
                    Gave up after {plural(attempts, "try", "tries")}, <Time at={failedAt} /> ago
                  </>
                }
              >
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Dismiss: ${deed} ${job?.name ?? ""}`}
                  onClick={() => take("dismiss", id)}
                >
                  Dismiss
                </Button>
                <Button
                  size="sm"
                  aria-label={`Try again: ${deed} ${job?.name ?? ""}`}
                  onClick={() => take("retry", id)}
                >
                  Try again
                </Button>
              </Row>
            );
          }}
        </Rows>
      </Panel>
    </>
  );
}
