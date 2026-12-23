import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Button } from "../ui/button.tsx";
import { More, Panel } from "../ui/form.tsx";
import { CopyText, Rows } from "../ui/rows.tsx";
import { clientConfig, mcpAddress } from "./mcp.ts";
import { SettingsActions } from "./settings.tsx";
import { NewToken, TokenRow } from "./token-parts.tsx";

const useTokens = (keep: (userId: string | null) => boolean) =>
  useQuery({
    ...queries.tokens(),
    select: ({ tokens }) => tokens.filter((t) => t.revokedAt === null && keep(t.userId)),
  });

/** A person's own, and how a client uses one. */
export default function Tokens() {
  const { me } = useMe();
  const [creating, setCreating] = useState(false);
  const mine = useTokens((id) => id === me?.person.id);
  return (
    <>
      <SettingsActions>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden />
          New token
        </Button>
      </SettingsActions>
      <Panel>
        <Rows query={mine} empty="No tokens. One signs in the CLI and MCP clients as you.">
          {(t) => <TokenRow key={t.id} token={t} />}
        </Rows>
      </Panel>
      <Panel>
        <div className="p-4">
          <More label="Connect an MCP client" said={mcpAddress()}>
            <div>
              <p className="mb-1.5 text-xs font-medium">Address</p>
              <CopyText text={mcpAddress()} label="Copy address" />
            </div>
            <div>
              <p className="mb-1.5 text-xs font-medium">Client configuration</p>
              <CopyText
                text={clientConfig(mcpAddress(), "YOUR_TOKEN")}
                label="Copy configuration"
              />
            </div>
          </More>
        </div>
      </Panel>
      {creating && <NewToken service={false} onClose={() => setCreating(false)} />}
    </>
  );
}

/** Tokens nobody signs in for, and what everyone else may do with theirs. */
export function ServiceAccounts() {
  const { me } = useMe();
  const [creating, setCreating] = useState(false);
  const services = useTokens((id) => id === null);
  const others = useTokens((id) => id !== null && id !== me?.person.id);
  return (
    <>
      <SettingsActions>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden />
          New service account
        </Button>
      </SettingsActions>
      <Panel>
        <Rows query={services} empty="None. They work for CI and other systems, without a person.">
          {(t) => <TokenRow key={t.id} token={t} />}
        </Rows>
      </Panel>
      {(others.data?.length ?? 0) > 0 && (
        <Panel title="Other people's tokens">
          <Rows query={others} empty="">
            {(t) => <TokenRow key={t.id} token={t} />}
          </Rows>
        </Panel>
      )}
      {creating && <NewToken service onClose={() => setCreating(false)} />}
    </>
  );
}
