import { organizationRoleLabel } from "../lib/labels.ts";
import { signOut, useMe } from "../lib/session.ts";
import type { OrganizationRole } from "@lictory/shift-contracts";
import { Avatar } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { act } from "../ui/toast.tsx";

export default function Account() {
  const { me } = useMe();
  if (!me) return null;
  const { person, organization } = me;
  return (
    <Panel>
      <div className="flex items-center gap-3 p-4">
        <Avatar name={person.name} size="md" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{person.name}</p>
          <p className="truncate text-muted-foreground">{person.email}</p>
        </div>
        <Button onClick={() => act(signOut)}>Sign out</Button>
      </div>
      <dl className="border-t px-4 py-3">
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">{organization.name}</dt>
          <dd>
            {organizationRoleLabel[organization.role as OrganizationRole] ?? organization.role}
          </dd>
        </div>
      </dl>
    </Panel>
  );
}
