import type { OrganizationCapability } from "@lictory/shift-contracts";
import {
  Bot,
  ChartColumn,
  CircleUser,
  Cpu,
  FolderGit2,
  Info,
  KeyRound,
  LogIn,
  Palette,
  Plug,
  Scale,
  ScrollText,
  ShieldCheck,
  Users,
  type LucideIcon,
} from "lucide-react";
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export type SettingsSection = {
  /** Its address: /settings/<id>. */
  id: string;
  title: string;
  icon: LucideIcon;
  group: "You" | "Organization";
  /** Who sees it. Absent: everyone. The API decides again. */
  needs?: OrganizationCapability;
  /** For tables and charts. */
  wide?: boolean;
  /** Loaded when opened. Build it from `Panel`, `Rows`, `FormDialog` and `SettingsForm`. */
  page: LazyExoticComponent<ComponentType>;
};

/** Every settings page. Adding one here gives it an address, a place in the menu and its own chunk. */
export const sections: readonly SettingsSection[] = [
  {
    id: "appearance",
    title: "Appearance",
    icon: Palette,
    group: "You",
    page: lazy(() => import("./appearance.tsx")),
  },
  {
    id: "account",
    title: "Account",
    icon: CircleUser,
    group: "You",
    page: lazy(() => import("./account.tsx")),
  },
  {
    id: "tokens",
    title: "API tokens",
    icon: KeyRound,
    group: "You",
    page: lazy(() => import("./tokens.tsx")),
  },
  {
    id: "about",
    title: "About",
    icon: Info,
    group: "You",
    page: lazy(() => import("./about.tsx")),
  },
  {
    // Everyone may add a connection of their own and sees what their work used.
    id: "models",
    title: "Models",
    icon: Cpu,
    group: "Organization",
    page: lazy(() => import("./models.tsx")),
  },
  {
    id: "profiles",
    title: "Agent profiles",
    icon: Bot,
    group: "Organization",
    page: lazy(() => import("./profiles.tsx")),
  },
  {
    id: "usage",
    title: "Usage",
    icon: ChartColumn,
    group: "Organization",
    wide: true,
    page: lazy(() => import("./usage.tsx")),
  },
  {
    id: "members",
    title: "Members",
    icon: Users,
    group: "Organization",
    needs: "manageMembers",
    page: lazy(() => import("./members.tsx")),
  },
  {
    id: "single-sign-on",
    title: "Single sign-on",
    icon: LogIn,
    group: "Organization",
    needs: "manageSignIn",
    page: lazy(() => import("./single-sign-on.tsx")),
  },
  {
    id: "security",
    title: "Security",
    icon: ShieldCheck,
    group: "Organization",
    needs: "manageOrganization",
    page: lazy(() => import("./security.tsx")),
  },
  {
    id: "rules",
    title: "Project rules",
    icon: Scale,
    group: "Organization",
    needs: "manageOrganization",
    page: lazy(() => import("./rules.tsx")),
  },
  {
    id: "code-hosts",
    title: "Code hosts",
    icon: FolderGit2,
    group: "Organization",
    needs: "manageConnections",
    page: lazy(() => import("./code-hosts.tsx")),
  },
  {
    id: "lictory",
    title: "Lictory",
    icon: Plug,
    group: "Organization",
    needs: "manageConnections",
    page: lazy(() => import("./lictory.tsx")),
  },
  {
    id: "audit",
    title: "Audit log",
    icon: ScrollText,
    group: "Organization",
    needs: "readAudit",
    page: lazy(() => import("./audit.tsx")),
  },
];
