import { Link } from "@tanstack/react-router";
import {
  Boxes,
  ChevronsUpDown,
  LayoutList,
  LogOut,
  Monitor,
  Moon,
  PauseCircle,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
  WifiOff,
} from "lucide-react";
import dark from "../../../docs/brand/lictory-shift-dark.svg";
import light from "../../../docs/brand/lictory-shift-light.svg";
import { useProjects } from "../lib/queries.ts";
import { signOut, switchOrganization, useMe } from "../lib/session.ts";
import { useStore } from "../lib/store.ts";
import { theme } from "../lib/theme.ts";
import { Avatar, Kbd } from "../ui/bits.tsx";
import { IconButton } from "../ui/button.tsx";
import { Menu, MenuChoice, MenuItem, MenuLine } from "../ui/menu.tsx";
import { act } from "../ui/toast.tsx";
import { useNeedsYou } from "../work/needs.ts";
import { connection } from "./connection.ts";
import { newJob, palette } from "./new-job-state.ts";

export const Logo = ({ className }: { className?: string }) => (
  <>
    <img src={light} alt="Lictory Shift" className={`${className} dark:hidden`} />
    <img src={dark} alt="Lictory Shift" className={`${className} hidden dark:block`} />
  </>
);

const pages = [
  { to: "/", label: "Work", icon: LayoutList },
  { to: "/projects", label: "Projects", icon: Boxes },
  { to: "/fleet", label: "Fleet", icon: Server },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

const row =
  "flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-inset [&>svg]:size-4 [&>svg]:shrink-0";
const activeRow = {
  className: "bg-selected font-medium text-foreground! shadow-edge",
  "aria-current": "page",
} as const;

const usePages = () => {
  const { can } = useMe();
  return pages.filter((p) => p.to !== "/fleet" || can("readFleet"));
};

export function Sidebar() {
  const shown = usePages();
  const waiting = useNeedsYou().count;
  const projects = useProjects();
  return (
    <aside className="hidden w-58 shrink-0 flex-col md:flex">
      <div className="flex h-14 items-center px-4 pt-1">
        <Link to="/" aria-label="Lictory Shift, work" className="rounded-md">
          <Logo className="h-[18px] w-auto" />
        </Link>
      </div>
      <div className="flex gap-1.5 px-2 pb-3">
        <button
          type="button"
          onClick={() => palette.set(true)}
          aria-keyshortcuts="Control+K Meta+K"
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-full bg-card pr-2 pl-3 text-muted-foreground shadow-edge transition-shadow hover:shadow-edge-hover"
        >
          <Search className="size-3.5" aria-hidden />
          <span className="flex-1 text-left">Search</span>
          <Kbd keys="mod+K" />
        </button>
        {projects.startable.length > 0 && (
          <IconButton
            label="New job (N)"
            variant="secondary"
            className="size-8!"
            onClick={() => newJob.set({})}
          >
            <Plus aria-hidden />
          </IconButton>
        )}
      </div>
      <nav aria-label="Main" className="space-y-0.5 px-2">
        {shown.map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            className={row}
            activeProps={activeRow}
            activeOptions={{ exact: to === "/", includeSearch: false }}
          >
            <Icon aria-hidden />
            <span className="flex-1">{label}</span>
            {to === "/" && waiting > 0 && (
              <span className="rounded-full bg-ink px-1.5 text-[11px] leading-[18px] font-semibold text-ink-foreground tabular-nums">
                {waiting}
                <span className="sr-only"> need you</span>
              </span>
            )}
          </Link>
        ))}
      </nav>
      {projects.list.length > 0 && (
        <nav aria-label="Projects" className="mt-5 flex min-h-0 flex-1 flex-col">
          <h2 className="px-4.5 pb-1.5 text-xs font-semibold text-muted-foreground">Projects</h2>
          <div className="min-h-0 space-y-0.5 overflow-y-auto px-2 pb-2">
            {projects.list.map((p) => (
              <Link
                key={p.id}
                to="/projects/$projectId"
                params={{ projectId: p.id }}
                className={row}
                activeProps={activeRow}
              >
                <KeyTile name={p.key} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                {p.paused && <PauseCircle aria-label="Paused" className="text-warning" />}
              </Link>
            ))}
          </div>
        </nav>
      )}
      <div className="mt-auto space-y-1 border-t p-2">
        <Connection />
        <PersonMenu />
      </div>
    </aside>
  );
}
export const KeyTile = ({ name }: { name: string }) => (
  <span
    aria-hidden
    className="inline-grid h-[18px] min-w-9 shrink-0 place-items-center rounded-[5px] bg-card px-1 font-mono text-[10px] font-medium text-muted-foreground shadow-edge"
  >
    {name}
  </span>
);

function Connection() {
  const state = useStore(connection);
  return (
    <div role="status">
      {state === "offline" && (
        <p className="appear flex h-8 items-center gap-2.5 px-2.5 text-warning">
          <WifiOff className="size-4" aria-hidden />
          Offline. Reconnecting…
        </p>
      )}
    </div>
  );
}

function PersonMenu() {
  const { me } = useMe();
  const chosen = useStore(theme);
  if (!me) return null;
  const { person, organization, memberships } = me;
  return (
    <Menu
      align="start"
      side="top"
      trigger={
        <button type="button" className={`${row} h-10 w-full text-foreground! hover:bg-selected`}>
          <Avatar name={person.name} size="md" />
          <span className="min-w-0 flex-1 text-left leading-4">
            <span className="block truncate font-medium">{person.name}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {organization.name}
            </span>
          </span>
          <ChevronsUpDown className="size-3.5! text-muted-foreground" aria-hidden />
        </button>
      }
    >
      <p className="max-w-64 truncate px-2 py-1.5 text-xs text-muted-foreground">{person.email}</p>
      <MenuLine />
      {memberships.length > 1 && (
        <>
          <MenuChoice
            label="Organization"
            value={organization.id}
            onChange={(id) => act(() => switchOrganization(id))}
            options={memberships.map((m) => ({ value: m.id, label: m.name }))}
          />
          <MenuLine />
        </>
      )}
      <MenuChoice label="Theme" value={chosen} onChange={theme.set} options={themes} />
      <MenuLine />
      <MenuItem icon={<LogOut aria-hidden />} onSelect={() => act(signOut)}>
        Sign out
      </MenuItem>
    </Menu>
  );
}
export const themes = [
  { value: "system", label: "System", icon: <Monitor aria-hidden /> },
  { value: "light", label: "Light", icon: <Sun aria-hidden /> },
  { value: "dark", label: "Dark", icon: <Moon aria-hidden /> },
] as const;

/** On a phone, navigation stays under the thumb. A job's page needs the room for its message box. */
export function BottomBar() {
  const shown = usePages();
  const waiting = useNeedsYou().count;
  const state = useStore(connection);
  return (
    <div className="shrink-0 bg-shell md:hidden">
      <div role="status">
        {state === "offline" && (
          <p className="appear flex items-center justify-center gap-2 border-t py-1.5 text-xs text-warning">
            <WifiOff className="size-3.5" aria-hidden />
            Offline. Reconnecting…
          </p>
        )}
      </div>
      <nav
        aria-label="Main"
        className="grid auto-cols-fr grid-flow-col border-t pb-[env(safe-area-inset-bottom)] [body:has([data-job-page])_&]:hidden"
      >
        {shown.map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            className="relative flex h-14 flex-col items-center justify-center gap-1 text-[11px] leading-4 font-medium text-muted-foreground focus-inset"
            activeProps={{ className: "text-foreground!", "aria-current": "page" }}
            activeOptions={{ exact: to === "/", includeSearch: false }}
          >
            <Icon className="size-5" aria-hidden />
            {label}
            {to === "/" && waiting > 0 && (
              <span className="absolute top-1.5 left-1/2 ml-1.5 rounded-full bg-ink px-1 text-[10px] leading-4 font-semibold text-ink-foreground">
                {waiting}
                <span className="sr-only"> need you</span>
              </span>
            )}
          </Link>
        ))}
        <button
          type="button"
          onClick={() => palette.set(true)}
          className="flex h-14 flex-col items-center justify-center gap-1 text-[11px] leading-4 font-medium text-muted-foreground focus-inset"
        >
          <Search className="size-5" aria-hidden />
          Search
        </button>
      </nav>
    </div>
  );
}
