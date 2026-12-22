import type { OrganizationCapability } from "@lictory/shift-contracts";
import {
  Bell,
  Bot,
  ChartColumn,
  CircleUser,
  FolderGit2,
  Plug,
  Scale,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export type SettingsSection = {
  /** Its address: /settings/<id>. */
  id: string;
  title: string;
  /** Who sees it. Absent: everyone. The API decides again. */
  needs?: OrganizationCapability;
  /** For tables and charts. */
  wide?: boolean;
  /** Loaded when opened. Build it from `Panel`, `Rows`, `FormDialog` and `SettingsForm`. */
  page: LazyExoticComponent<ComponentType>;
};
export type SettingsPageEntry = {
  title: string;
  /** What a person finds there, for the list a phone opens. */
  about: string;
  icon: LucideIcon;
  /** Its tabs. One needs no tabs. */
  sections: readonly SettingsSection[];
};

/** Every settings page. A section added here has an address, a place in the menu and its own chunk. */
export const settingsPages: readonly SettingsPageEntry[] = [
  {
    title: "You",
    about: "Account, theme, keyboard",
    icon: CircleUser,
    sections: [
      { id: "account", title: "Account", page: lazy(() => import("./account.tsx")) },
      { id: "appearance", title: "Appearance", page: lazy(() => import("./appearance.tsx")) },
      { id: "about", title: "About", page: lazy(() => import("./about.tsx")) },
    ],
  },
  {
    title: "Notifications",
    about: "Email, push, chat, webhooks",
    icon: Bell,
    sections: [
      {
        id: "notifications",
        title: "Notifications",
        page: lazy(() => import("./notifications.tsx")),
      },
    ],
  },
  {
    // Everyone may add a connection of their own and sees what their work used.
    title: "Agents and models",
    about: "Who does the work, with which model",
    icon: Bot,
    sections: [
      { id: "agents", title: "Agents", page: lazy(() => import("./agents.tsx")) },
      { id: "models", title: "Models", page: lazy(() => import("./models.tsx")) },
    ],
  },
  {
    title: "Code",
    about: "GitHub, GitLab, failed deliveries",
    icon: FolderGit2,
    sections: [
      {
        id: "code-hosts",
        title: "Code hosts",
        needs: "manageConnections",
        page: lazy(() => import("./code-hosts.tsx")),
      },
      {
        id: "deliveries",
        title: "Failed deliveries",
        needs: "manageOrganization",
        page: lazy(() => import("./deliveries.tsx")),
      },
    ],
  },
  {
    title: "People and access",
    about: "Members, sign-in, access tokens",
    icon: Users,
    sections: [
      {
        id: "members",
        title: "Members",
        needs: "manageMembers",
        page: lazy(() => import("./members.tsx")),
      },
      {
        id: "security",
        title: "Sign-in",
        needs: "manageOrganization",
        page: lazy(() => import("./security.tsx")),
      },
      {
        id: "single-sign-on",
        title: "Single sign-on",
        needs: "manageSignIn",
        page: lazy(() => import("./single-sign-on.tsx")),
      },
      { id: "tokens", title: "Access tokens", page: lazy(() => import("./tokens.tsx")) },
    ],
  },
  {
    title: "Usage and budgets",
    about: "What was spent, and what came of it",
    icon: ChartColumn,
    sections: [
      { id: "usage", title: "Usage", wide: true, page: lazy(() => import("./usage.tsx")) },
      {
        id: "budgets",
        title: "Budgets",
        needs: "readUsage",
        page: lazy(() => import("./budgets.tsx")),
      },
    ],
  },
  {
    title: "Rules and audit",
    about: "What every project keeps to, and who did what",
    icon: Scale,
    sections: [
      {
        id: "rules",
        title: "Rules",
        needs: "manageOrganization",
        page: lazy(() => import("./rules.tsx")),
      },
      {
        id: "retention",
        title: "Retention",
        needs: "manageOrganization",
        page: lazy(() => import("./retention.tsx")),
      },
      {
        id: "audit",
        title: "Audit log",
        needs: "readAudit",
        wide: true,
        page: lazy(() => import("./audit.tsx")),
      },
    ],
  },
  {
    title: "Lictory",
    about: "Work from Lictory, results back",
    icon: Plug,
    sections: [
      {
        id: "lictory",
        title: "Lictory",
        needs: "manageConnections",
        page: lazy(() => import("./lictory.tsx")),
      },
    ],
  },
];

/** The pages this person may open, each with the tabs they may. */
export function useSettingsPages() {
  const { can } = useMe();
  const projects = useProjects();
  const starter =
    can("manageProfiles") ||
    can("createProject") ||
    projects.list.some((p) => p.capabilities.includes("startJob"));
  return settingsPages
    .map((page) => ({
      ...page,
      sections: page.sections.filter(
        (s) => (!s.needs || can(s.needs)) && (s.id !== "agents" || starter),
      ),
    }))
    .filter((page) => page.sections.length > 0);
}
