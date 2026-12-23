import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Boxes,
  ChevronsUpDown,
  CircleUser,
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
import logo from "../../../docs/brand/lictory-shift-dark.svg";
import { cn } from "../lib/cn.ts";
import { useProjects } from "../lib/queries.ts";
import { signOut, useMe } from "../lib/session.ts";
import { useStore } from "../lib/store.ts";
import { theme } from "../lib/theme.ts";
import { Avatar, Kbd } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Menu, MenuChoice, MenuItem, MenuLine } from "../ui/menu.tsx";
import { act } from "../ui/toast.tsx";
import { useNeedsYou } from "../work/needs.ts";
import { useSettingsGroups } from "../settings/sections.ts";
import type { WorkSearch } from "../router.tsx";
import { connection } from "./connection.ts";
import { composeJob, palette } from "./new-job-state.ts";

/** Stands on the frame, which is night in both themes. */
export const Logo = ({ className }: { className?: string }) => (
  <img
    src={logo}
    alt="Lictory Shift"
    // White letters. Forced colors may turn the frame white too.
    className={cn("forced-color-adjust-none forced-colors:bg-black", className)}
  />
);

const pages = [
  { to: "/", label: "Work", icon: LayoutList },
  // Beside the page they stand in a list of their own.
  { to: "/projects", label: "Projects", icon: Boxes, small: true },
  { to: "/machines", label: "Machines", icon: Server },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

const row =
  "flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[0.8125rem] text-muted-foreground transition-colors hover:text-foreground focus-inset [&>svg]:size-4 [&>svg]:shrink-0";
const activeRow = {
  className: "bg-selected font-medium text-foreground! shadow-edge",
  "aria-current": "page",
} as const;

/** A link that filters Work is where the filter says so. */
const place = (here: boolean) =>
  ({
    className: cn(row, here && activeRow.className),
    activeProps: {},
    "aria-current": here ? "page" : undefined,
  }) as const;

const usePages = () => {
  const { can } = useMe();
  return pages.filter((p) => p.to !== "/machines" || can("readFleet"));
};

export function Sidebar() {
  // Their own settings are behind their name. The menu lists what more there is to set.
  const more = useSettingsGroups().some((g) => g.title !== "You");
  const shown = usePages().filter((p) => p.to !== "/settings" || more);
  const waiting = useNeedsYou().count;
  const projects = useProjects();
  const here = useRouterState({
    select: ({ location }) =>
      location.pathname === "/" ? ((location.search as WorkSearch).project ?? "") : null,
  });
  return (
    <aside className="dark hidden text-foreground w-58 shrink-0 flex-col md:flex short:overflow-y-auto">
      <div className="flex h-14 items-center px-4 pt-1">
        <Link to="/" aria-label="Lictory Shift, work" className="rounded-md">
          <Logo className="h-[18px] w-auto" />
        </Link>
      </div>
      <div className="space-y-1.5 px-2 pb-3">
        <button
          type="button"
          onClick={() => palette.set(true)}
          aria-keyshortcuts="Control+K Meta+K"
          className="flex h-8 w-full items-center gap-2 rounded-lg bg-card pr-2 pl-3 text-muted-foreground shadow-edge transition-shadow hover:shadow-edge-hover"
        >
          <Search className="size-3.5" aria-hidden />
          <span className="flex-1 text-left">Search</span>
          <Kbd keys="mod+K" />
        </button>
        {projects.startable.length > 0 && (
          <Button variant="primary" className="w-full" aria-keyshortcuts="n" onClick={composeJob}>
            <Plus aria-hidden />
            New job
          </Button>
        )}
      </div>
      <nav aria-label="Main" className="space-y-0.5 px-2">
        {shown.map(({ to, label, icon: Icon, ...page }) =>
          "small" in page ? null : (
            <Link
              key={to}
              to={to}
              {...(to === "/" ? place(here === "") : { className: row, activeProps: activeRow })}
            >
              <Icon aria-hidden />
              <span className="flex-1">{label}</span>
              {to === "/" && waiting > 0 && (
                <span className="rounded-[5px] bg-brand px-1.5 text-[0.6875rem] leading-[18px] font-bold text-brand-foreground tabular-nums">
                  {waiting}
                  <span className="sr-only"> need you</span>
                </span>
              )}
            </Link>
          ),
        )}
      </nav>
      <nav aria-label="Projects" className="mt-5 flex min-h-0 flex-1 flex-col">
        <h2 className="px-2 pb-0.5">
          <Link
            to="/projects"
            className={cn(row, "text-xs font-semibold")}
            activeProps={activeRow}
            activeOptions={{ exact: true }}
          >
            Projects
          </Link>
        </h2>
        <div className="min-h-0 space-y-0.5 overflow-y-auto px-2 pb-2">
          {projects.list.map((p) => (
            <Link key={p.id} to="/" search={{ project: p.id }} {...place(here === p.id)}>
              <KeyTile name={p.key} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {p.paused && <PauseCircle aria-label="Paused" className="text-warning" />}
            </Link>
          ))}
        </div>
      </nav>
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
    className="inline-grid h-[18px] min-w-9 shrink-0 place-items-center rounded-[5px] bg-card px-1 font-mono text-[0.625rem] font-medium text-muted-foreground shadow-edge"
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
  const navigate = useNavigate();
  if (!me) return null;
  const { person, organization } = me;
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
      <MenuChoice label="Theme" value={chosen} onChange={theme.set} options={themes} />
      <MenuLine />
      <MenuItem
        icon={<CircleUser aria-hidden />}
        onSelect={() => void navigate({ to: "/settings/$section", params: { section: "account" } })}
      >
        Your settings
      </MenuItem>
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
    <div className="dark shrink-0 bg-shell text-foreground md:hidden">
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
            className="relative flex h-14 flex-col items-center justify-center gap-1 text-[0.6875rem] short:h-11 leading-4 font-medium text-muted-foreground focus-inset"
            activeProps={{ className: "text-foreground!", "aria-current": "page" }}
            activeOptions={{ exact: to === "/", includeSearch: false }}
          >
            <Icon className="size-5" aria-hidden />
            {label}
            {to === "/" && waiting > 0 && (
              <span className="absolute top-1.5 left-1/2 ml-1.5 rounded-[4px] bg-brand px-1 text-[0.625rem] leading-4 font-bold text-brand-foreground">
                {waiting}
                <span className="sr-only"> need you</span>
              </span>
            )}
          </Link>
        ))}
        <button
          type="button"
          onClick={() => palette.set(true)}
          className="flex h-14 flex-col items-center justify-center gap-1 text-[0.6875rem] short:h-11 leading-4 font-medium text-muted-foreground focus-inset"
        >
          <Search className="size-5" aria-hidden />
          Search
        </button>
      </nav>
    </div>
  );
}
