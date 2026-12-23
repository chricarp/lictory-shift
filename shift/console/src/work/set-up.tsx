import { useQuery } from "@tanstack/react-query";
import { Suspense } from "react";
import { lazy } from "../lib/code.ts";
import { queries } from "../lib/queries.ts";
import type { Host } from "../settings/code-hosts.tsx";
import type { Connection } from "../settings/models.tsx";
import { newJob } from "../shell/new-job-state.ts";

// Most visits never need these.
const AddNode = lazy(() => import("../fleet/dialogs.tsx"), "AddNode");
const NewProject = lazy(() => import("../projects/projects.tsx"), "NewProject");
const EditHost = lazy(() => import("../settings/code-hosts.tsx"), "EditHost");
const EditConnection = lazy(() => import("../settings/models.tsx"), "EditConnection");

export type Missing =
  | { form: "model"; connection?: Connection }
  | { form: "host"; host?: Host }
  | { form: "project"; ready?: boolean }
  | { form: "machine" };

/** What a job needs before it can start, one dialog each. */
export function SetUp({ missing, onClose }: { missing: Missing | null; onClose: () => void }) {
  const { data: fleet } = useQuery({ ...queries.fleet(), enabled: missing?.form === "machine" });
  const pool = fleet?.pools.find((p) => p.isDefault);
  return (
    <Suspense>
      {missing?.form === "model" && (
        <EditConnection connection={missing.connection ?? null} onClose={onClose} />
      )}
      {missing?.form === "host" && <EditHost host={missing.host ?? null} onClose={onClose} />}
      {missing?.form === "project" && (
        <NewProject
          onClose={onClose}
          onMade={(projectId) => missing.ready !== false && newJob.set({ projectId })}
        />
      )}
      {missing?.form === "machine" && fleet && pool && (
        <AddNode
          poolId={pool.id}
          pools={fleet.pools}
          nodes={fleet.machines}
          release={fleet.release}
          onClose={onClose}
        />
      )}
    </Suspense>
  );
}
