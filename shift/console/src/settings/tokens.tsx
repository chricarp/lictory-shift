import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { queries } from "../lib/queries.ts";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { CopyText, Rows } from "../ui/rows.tsx";
import { clientConfig, mcpAddress } from "./mcp.ts";
import { SettingsActions } from "./settings.tsx";
import { NewToken, TokenRow } from "./token-parts.tsx";

export default function Tokens() {
  const query = useQuery({
    ...queries.tokens(),
    select: (tokens) => tokens.filter((t) => t.userId !== null && t.revokedAt === null),
  });
  const [creating, setCreating] = useState(false);
  return (
    <>
      <SettingsActions>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden />
          New token
        </Button>
      </SettingsActions>
      <Panel>
        <Rows query={query} empty="No tokens. One signs in the CLI and MCP clients as you.">
          {(t) => <TokenRow key={t.id} token={t} />}
        </Rows>
      </Panel>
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
      {creating && <NewToken service={false} onClose={() => setCreating(false)} />}
    </>
  );
}
