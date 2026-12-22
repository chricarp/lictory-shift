import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { queries } from "../lib/queries.ts";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { Rows } from "../ui/rows.tsx";
import { SettingsActions } from "./settings.tsx";
import { NewToken, TokenRow } from "./token-parts.tsx";

export default function ServiceAccounts() {
  const query = useQuery({
    ...queries.tokens(),
    select: (tokens) => tokens.filter((t) => t.userId === null && t.revokedAt === null),
  });
  const [creating, setCreating] = useState(false);
  return (
    <>
      <SettingsActions>
        <Button onClick={() => setCreating(true)}>
          <Plus aria-hidden />
          New
        </Button>
      </SettingsActions>
      <Panel>
        <Rows
          query={query}
          empty="No service accounts. They work for CI and other systems, without a person."
        >
          {(t) => <TokenRow key={t.id} token={t} />}
        </Rows>
      </Panel>
      {creating && <NewToken service onClose={() => setCreating(false)} />}
    </>
  );
}
