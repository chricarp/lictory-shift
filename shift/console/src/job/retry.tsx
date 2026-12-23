import type { JobDetail } from "@lictory/shift-contracts/api";
import { useState } from "react";
import { refreshJob } from "../lib/queries.ts";
import { AgentField } from "../projects/repository-fields.tsx";
import { Field, TextArea, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { toast } from "../ui/toast.tsx";
import { retry } from "./steps.ts";

/** The same job once more, with something changed. */
export function Retry({ job, onClose }: { job: JobDetail; onClose: () => void }) {
  const [message, setMessage] = useState("");
  const [agentId, setAgentId] = useState(job.agent?.id ?? null);
  const [branch, setBranch] = useState("");
  // Work already stands on its branch.
  const movable = job.attempts.every((a) => !a.headSha);
  return (
    <FormDialog
      title={`Try ${job.name} again`}
      action="Try again"
      onClose={onClose}
      run={async () => {
        await retry(job.id, {
          message: message.trim() || null,
          agentId: agentId === job.agent?.id ? null : agentId,
          baseBranch: branch.trim() || null,
        });
        await refreshJob(job.id);
        toast("Back in the queue");
        onClose();
      }}
    >
      <Field label="What should be different" optional>
        {(wiring) => (
          <TextArea
            wiring={wiring}
            autoFocus
            rows={3}
            maxLength={50_000}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        )}
      </Field>
      <AgentField projectId={job.projectId} label="Agent" value={agentId} onChange={setAgentId} />
      {movable && (
        <Field label="Base branch">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder={job.baseBranch}
              maxLength={250}
              spellCheck={false}
              autoCapitalize="off"
              className="font-mono"
            />
          )}
        </Field>
      )}
    </FormDialog>
  );
}
