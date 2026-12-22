import type { TokenScope } from "@lictory/shift-contracts";
import { X } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { ago, fullTime, plural } from "../lib/format.ts";
import { tokenScopeLabel } from "../lib/labels.ts";
import { queries, refreshSettings, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { Checks, Field, flip, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { CopyText, Row } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { clientConfig, mcpAddress } from "./mcp.ts";

type Token = Awaited<ReturnType<NonNullable<ReturnType<typeof queries.tokens>["queryFn"]>>>[number];
const lifetimes = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
  { value: "never", label: "Never" },
] as const;

export function TokenRow({ token }: { token: Token }) {
  const projects = useProjects();
  const [revoking, setRevoking] = useState(false);
  const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now();
  const where = token.projectIds
    ? token.projectIds.map((id) => projects.byId(id)?.name ?? "a project you cannot see").join(", ")
    : "All projects";
  return (
    <Row
      title={token.name}
      faded={expired}
      meta={
        <>
          {token.scopes.map((s) => tokenScopeLabel[s]).join(", ")} · {where}
          <br />
          {token.lastUsedAt
            ? `Last used ${ago(token.lastUsedAt) === "now" ? "just now" : ago(token.lastUsedAt)}`
            : "Never used"}
          {token.expiresAt && !expired && ` · expires ${fullTime(token.expiresAt)}`}
        </>
      }
    >
      {expired && <Chip>Expired</Chip>}
      <IconButton label={`Revoke ${token.name}`} onClick={() => setRevoking(true)}>
        <X aria-hidden />
      </IconButton>
      <Confirm
        open={revoking}
        onClose={() => setRevoking(false)}
        title={`Revoke ${token.name}?`}
        action="Revoke"
        run={async () => {
          await read(api.tokens[":id"].$delete({ param: { id: token.id } }));
          await refreshSettings();
        }}
      >
        Whatever uses it is refused from now on.
      </Confirm>
    </Row>
  );
}

/** Makes a token and shows it the only time it can be shown. */
export function NewToken({ service, onClose }: { service: boolean; onClose: () => void }) {
  const { can } = useMe();
  const projects = useProjects();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<readonly TokenScope[]>(["jobs:read", "jobs:write"]);
  // A service account always names its projects: nobody's rights stand behind it.
  const [projectIds, setProjectIds] = useState<readonly string[] | null>(service ? [] : null);
  const [lifetime, setLifetime] = useState<(typeof lifetimes)[number]["value"]>("90");
  const [made, setMade] = useState<string | null>(null);
  const offered = (Object.keys(tokenScopeLabel) as TokenScope[]).filter(
    (s) => (s !== "audit:read" || can("readAudit")) && (s !== "fleet:read" || can("readFleet")),
  );
  if (made)
    return (
      <Dialog
        open
        guarded
        onClose={onClose}
        title={`${name} is ready`}
        width="max-w-xl"
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="space-y-4">
          <div>
            <p className="mb-1.5 text-xs font-medium">Token</p>
            <CopyText text={made} label="Copy token" />
            <p className="mt-1.5 text-xs text-muted-foreground">
              Copy it now. It is not shown again.
            </p>
          </div>
          {scopes.some((s) => s.startsWith("jobs:")) && (
            <div>
              <p className="mb-1.5 text-xs font-medium">MCP client configuration</p>
              <CopyText text={clientConfig(mcpAddress(), made)} label="Copy configuration" />
            </div>
          )}
        </div>
      </Dialog>
    );
  return (
    <FormDialog
      title={service ? "New service account" : "New API token"}
      action="Create"
      onClose={onClose}
      ready={scopes.length > 0 && projectIds?.length !== 0}
      run={async () => {
        const { token } = await read(
          api.tokens.$post({
            json: {
              name,
              service,
              scopes: [...scopes],
              projectIds: projectIds && [...projectIds],
              expiresAt:
                lifetime === "never"
                  ? null
                  : new Date(Date.now() + Number(lifetime) * 86_400_000).toISOString(),
            },
          }),
        );
        setMade(token);
        await refreshSettings();
      }}
    >
      <Field label="Name">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            autoFocus
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Checks
        legend="May"
        options={offered.map((s) => ({ id: s, label: tokenScopeLabel[s] }))}
        chosen={scopes}
        onChange={(id, on) => setScopes(flip(scopes, id, on))}
      />
      {!service && (
        <Toggle
          label="Only chosen projects"
          checked={projectIds !== null}
          onChange={(only) => setProjectIds(only ? [] : null)}
        />
      )}
      {projectIds && (
        <Checks
          legend={projectIds.length ? plural(projectIds.length, "project") : "Projects"}
          options={projects.list.map((p) => ({ id: p.id, label: p.name }))}
          chosen={projectIds}
          onChange={(id, on) => setProjectIds(flip(projectIds, id, on))}
        />
      )}
      <Field label="Expires">
        {({ id }) => <Select id={id} value={lifetime} onChange={setLifetime} options={lifetimes} />}
      </Field>
    </FormDialog>
  );
}
