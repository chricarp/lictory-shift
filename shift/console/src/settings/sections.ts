import { lazy } from "../lib/code.ts";
import type { OrganizationCapability } from "@lictory/shift-contracts";
import {
  Bell,
  Bot,
  ChartColumn,
  CircleUser,
  FileClock,
  FolderGit2,
  KeyRound,
  LogIn,
  MailX,
  MessagesSquare,
  Plug,
  Scale,
  ServerCog,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import type { ComponentType } from "react";

export type SettingsSection = {
  /** Its address: /settings/<id>. */
  id: string;
  title: string;
  icon: LucideIcon;
  /** Who sees it. Absent: everyone. The API decides again. */
  needs?: OrganizationCapability;
  /** Reached from what it is about, such as an outage on Work. */
  unlisted?: boolean;
  /** For tables and charts. */
  wide?: boolean;
  /** Loaded when opened. Build it from `Panel`, `Rows`, `FormDialog` and `SettingsForm`. */
  page: ComponentType;
};
export type SettingsGroup = { title: string; sections: readonly SettingsSection[] };

const usage = {
  id: "usage",
  icon: ChartColumn,
  wide: true,
  page: lazy(() => import("./usage.tsx")),
};
/** Every settings page. A section added here has an address, a place in the menu and its own chunk. */
export const settingsGroups: readonly SettingsGroup[] = [
  {
    title: "You",
    sections: [
      {
        id: "account",
        title: "Account",
        icon: CircleUser,
        page: lazy(() => import("./account.tsx")),
      },
      {
        id: "notifications",
        title: "Notifications",
        icon: Bell,
        page: lazy(() => import("./notifications.tsx")),
      },
      {
        id: "tokens",
        title: "Access tokens",
        icon: KeyRound,
        page: lazy(() => import("./tokens.tsx")),
      },
    ],
  },
  {
    title: "Connections",
    sections: [
      {
        // Everyone may add a connection of their own.
        id: "agents",
        title: "Agents and models",
        icon: Bot,
        page: lazy(() => import("./agents-and-models.tsx")),
      },
      {
        id: "code-hosts",
        title: "Code hosts",
        icon: FolderGit2,
        needs: "manageConnections",
        page: lazy(() => import("./code-hosts.tsx")),
      },
      {
        id: "channels",
        title: "Channels",
        icon: MessagesSquare,
        needs: "manageOrganization",
        page: lazy(() => import("./notifications.tsx"), "Channels"),
      },
      {
        id: "lictory",
        title: "Lictory",
        icon: Plug,
        needs: "manageConnections",
        page: lazy(() => import("./lictory.tsx")),
      },
    ],
  },
  {
    title: "Operations",
    sections: [
      { ...usage, title: "Spend", needs: "readUsage" },
      {
        id: "deliveries",
        title: "Failed deliveries",
        icon: MailX,
        needs: "manageOrganization",
        unlisted: true,
        page: lazy(() => import("./deliveries.tsx")),
      },
    ],
  },
  {
    title: "Access",
    sections: [
      {
        id: "members",
        title: "People",
        icon: Users,
        needs: "manageMembers",
        page: lazy(() => import("./members.tsx")),
      },
      {
        id: "security",
        title: "Sign-in",
        icon: LogIn,
        needs: "manageOrganization",
        page: lazy(() => import("./security.tsx")),
      },
      {
        id: "service-accounts",
        title: "Service accounts",
        icon: ServerCog,
        needs: "manageApiTokens",
        page: lazy(() => import("./tokens.tsx"), "ServiceAccounts"),
      },
    ],
  },
  {
    title: "Policy",
    sections: [
      {
        id: "rules",
        title: "Rules",
        icon: Scale,
        needs: "manageOrganization",
        page: lazy(() => import("./rules.tsx")),
      },
      {
        id: "audit",
        title: "Audit log",
        icon: FileClock,
        needs: "readAudit",
        wide: true,
        page: lazy(() => import("./audit.tsx")),
      },
    ],
  },
];
/** Where a page went that once had an address of its own. Messages and bookmarks still name it. */
export const moved: Partial<Record<string, string>> = {
  appearance: "account",
  about: "account",
  models: "agents",
  budgets: "usage",
  "single-sign-on": "security",
  retention: "rules",
};

/** The pages this person may open. */
export function useSettingsGroups(): readonly SettingsGroup[] {
  const { can } = useMe();
  const projects = useProjects();
  const starter =
    can("manageAgents") ||
    can("createProject") ||
    projects.list.some((p) => p.capabilities.includes("startJob"));
  return settingsGroups
    .map((group) => ({
      ...group,
      sections: [
        ...group.sections.filter(
          (s) => (!s.needs || can(s.needs)) && (s.id !== "agents" || starter),
        ),
        // Who does not see everybody's sees their own.
        ...(group.title === "You" && !can("readUsage") ? [{ ...usage, title: "Your usage" }] : []),
      ],
    }))
    .filter((group) => group.sections.length > 0);
}
