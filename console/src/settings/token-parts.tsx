import { TOKEN_DAYS, type TokenScope } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { since, fullTime, plural } from "../lib/format.ts";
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

type Token = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.tokens>["queryFn"]>>
>["tokens"][number];
const lifetimes = (max: number) => [
  ...[7, 30, 90].filter((days) => days < max).map((days) => ({ days, label: `${days} days` })),
  { days: max, label: max === 365 ? "1 year" : plural(max, "day") },
];

export function TokenRow({ token }: { token: Token }) {
  const projects = useProjects();
  const [revoking, setRevoking] = useState(false);
  const { me } = useMe();
  const expired = Date.parse(token.expiresAt) <= Date.now();
  const theirs = token.userId !== null && token.userId !== me?.person.id;
  const where = token.projectIds
    ? token.projectIds.map((id) => projects.byId(id)?.name ?? "a project you cannot see").join(", ")
    : "All projects";
  return (
    <Row
      title={token.name}
      faded={expired}
      meta={
        <>
          {theirs && `${token.owner ?? "Former member"} · `}
          {token.scopes.map((s) => tokenScopeLabel[s]).join(", ")}
          {token.scopes.some((s) => s.startsWith("jobs:")) && ` · ${where}`}
          <br />
          {token.lastUsedAt ? `Last used ${since(token.lastUsedAt)}` : "Never used"}
          {!expired && ` · expires ${fullTime(token.expiresAt)}`}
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
  const maxDays = useQuery(queries.tokens()).data?.maxDays ?? 365;
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<readonly TokenScope[]>(["jobs:read"]);
  // It starts small: reading, and one project. A service account always names its projects.
  const [projectIds, setProjectIds] = useState<readonly string[] | null>(() =>
    projects.list.slice(0, 1).map((p) => p.id),
  );
  const [wished, setLifetime] = useState(TOKEN_DAYS);
  const days = Math.min(wished, maxDays);
  const [made, setMade] = useState<string | null>(null);
  const offered = (Object.keys(tokenScopeLabel) as TokenScope[]).filter(
    (s) =>
      (s !== "audit:read" || can("readAudit")) &&
      (s !== "usage:read" || can("readUsage")) &&
      (s !== "machines:read" || can("readFleet")) &&
      (s !== "machines:write" || (service && can("manageFleet"))),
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
              expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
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
        {({ id }) => (
          <Select
            id={id}
            value={String(days)}
            onChange={(chosen) => setLifetime(Number(chosen))}
            options={lifetimes(maxDays).map(({ days, label }) => ({ value: String(days), label }))}
          />
        )}
      </Field>
      {scopes.length > 0 && projectIds?.length !== 0 && (
        <p className="text-xs leading-5 text-muted-foreground">
          {service ? "Whoever holds it" : "Whoever holds it acts as you and"} may{" "}
          {scopes.map((s) => tokenScopeLabel[s].toLowerCase()).join(", ")} for {plural(days, "day")}
          .
          {scopes.some((s) => s.startsWith("jobs:")) &&
            (projectIds
              ? ` Jobs in ${projectIds.map((id) => projects.byId(id)?.name).join(", ")} only.`
              : " Jobs in every project you can open, new ones too.")}
        </p>
      )}
    </FormDialog>
  );
}
