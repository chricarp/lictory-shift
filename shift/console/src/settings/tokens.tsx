import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { CopyText, Rows } from "../ui/rows.tsx";
import { clientConfig, mcpAddress } from "./mcp.ts";
import { SettingsActions } from "./settings.tsx";
import { NewToken, TokenRow } from "./token-parts.tsx";

const useTokens = (keep: (userId: string | null) => boolean) =>
  useQuery({
    ...queries.tokens(),
    select: ({ tokens }) => tokens.filter((t) => t.revokedAt === null && keep(t.userId)),
  });

export default function Tokens() {
  const { me, can } = useMe();
  const [creating, setCreating] = useState<"mine" | "service" | null>(null);
  const { data } = useQuery(queries.tokens());
  const mine = useTokens((id) => id === me?.person.id);
  const services = useTokens((id) => id === null);
  const others = useTokens((id) => id !== null && id !== me?.person.id);
  return (
    <>
      <SettingsActions>
        <Button onClick={() => setCreating("mine")}>
          <Plus aria-hidden />
          New token
        </Button>
      </SettingsActions>
      <Panel title="Yours">
        <Rows query={mine} empty="No tokens. One signs in the CLI and MCP clients as you.">
          {(t) => <TokenRow key={t.id} token={t} />}
        </Rows>
      </Panel>
      {can("manageApiTokens") && (
        <Panel
          title="Service accounts"
          action={
            <Button size="sm" onClick={() => setCreating("service")}>
              <Plus aria-hidden />
              New
            </Button>
          }
        >
          <Rows
            query={services}
            empty="None. They work for CI and other systems, without a person."
          >
            {(t) => <TokenRow key={t.id} token={t} />}
          </Rows>
        </Panel>
      )}
      {(others.data?.length ?? 0) > 0 && (
        <Panel title="Everyone else's">
          <Rows query={others} empty="">
            {(t) => <TokenRow key={t.id} token={t} />}
          </Rows>
        </Panel>
      )}
      <Panel title="MCP">
        <div className="space-y-4 p-4">
          <div>
            <p className="mb-1.5 text-xs font-medium">Address</p>
            <CopyText text={mcpAddress()} label="Copy address" />
          </div>
          <div>
            <p className="mb-1.5 text-xs font-medium">Client configuration</p>
            <CopyText text={clientConfig(mcpAddress(), "YOUR_TOKEN")} label="Copy configuration" />
          </div>
        </div>
      </Panel>
      {creating && (
        <NewToken
          service={creating === "service"}
          maxDays={data?.maxDays ?? 365}
          onClose={() => setCreating(null)}
        />
      )}
    </>
  );
}
