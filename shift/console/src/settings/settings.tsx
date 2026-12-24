import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, Outlet, useParams } from "@tanstack/react-router";
import { createContext, Suspense, use, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn.ts";
import { usePhone } from "../lib/media.ts";
import { queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { BackLink, Column, NotFound, Page } from "../shell/page.tsx";
import { Empty, RowsLoading } from "../ui/states.tsx";
import { moved, settingsGroups, useSettingsGroups } from "./sections.ts";

const Slot = createContext<HTMLElement | null>(null);
/** What a section offers to do, next to its title. */
export function SettingsActions({ children }: { children: ReactNode }) {
  const slot = use(Slot);
  return slot && createPortal(children, slot);
}

/** The list of what can be set. On a phone it is a page of its own. */
function Sections({ current }: { current: string | undefined }) {
  const groups = useSettingsGroups();
  const { can } = useMe();
  const former = useQuery({ ...queries.formerMembers(), enabled: can("manageMembers") });
  /** People who left while secrets they made still work: somebody has to decide about those. */
  const undecided = former.data?.filter((m) => m.made.length).length ?? 0;
  return (
    <nav aria-label="Settings" className="px-3 pb-4">
      {groups.map(({ title, sections }) => (
        <div key={title}>
          <h2 className="px-2.5 pt-4 pb-1 text-xs font-semibold text-muted-foreground">{title}</h2>
          <ul className="space-y-0.5">
            {sections
              .filter((s) => !s.unlisted || s.id === current)
              .map(({ id, title, icon: Icon }) => (
                <li key={id}>
                  <Link
                    to="/settings/$section"
                    params={{ section: id }}
                    aria-current={id === current ? "page" : undefined}
                    className={cn(
                      "flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-muted-foreground transition-colors hover:text-foreground focus-inset touch:h-11 [&>svg]:size-4",
                      id === current && "bg-accent font-medium text-foreground!",
                    )}
                  >
                    <Icon aria-hidden />
                    <span className="flex-1">{title}</span>
                    {id === "members" && undecided > 0 && (
                      <span className="rounded-[4px] bg-brand px-1 text-[0.625rem] leading-4 font-bold text-brand-foreground">
                        {undecided}
                        <span className="sr-only"> need you</span>
                      </span>
                    )}
                  </Link>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export function SettingsPage() {
  const phone = usePhone();
  const { section } = useParams({ strict: false });
  if (phone && !section)
    return (
      <Page title="Settings">
        <Sections current={undefined} />
      </Page>
    );
  // The page keeps its place when a phone is turned: what is open in it stays open.
  return (
    <div className="flex h-full min-h-0 short:h-auto short:min-h-full">
      {!phone && (
        <div className="w-52 shrink-0 overflow-y-auto border-r short:overflow-visible">
          <Sections current={section ?? "account"} />
        </div>
      )}
      <div className="min-w-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}

export function SettingsSection() {
  const phone = usePhone();
  const groups = useSettingsGroups();
  const { section: id = "account" } = useParams({ strict: false });
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const section = groups.flatMap((g) => g.sections).find((s) => s.id === id);
  if (moved[id])
    return <Navigate to="/settings/$section" params={{ section: moved[id] }} replace />;
  const back = phone && <BackLink to="/settings" label="All settings" />;
  if (!section) {
    const known = settingsGroups.flatMap((g) => g.sections).find((s) => s.id === id);
    if (!known) return <NotFound />;
    return (
      <Page title={known.title} back={back}>
        <Empty title={`No access to ${known.title}`}>
          {id === "agents"
            ? "Ask a project maintainer for permission to start jobs."
            : "Ask an organization administrator for access."}
        </Empty>
      </Page>
    );
  }
  const Content = section.page;
  return (
    <Page
      title={section.title}
      back={back}
      actions={<div ref={setSlot} className="flex items-center gap-2" />}
    >
      <Column wide={section.wide ?? false}>
        <Slot value={slot}>
          <Suspense key={section.id} fallback={<RowsLoading rows={3} />}>
            <Content />
          </Suspense>
        </Slot>
      </Column>
    </Page>
  );
}
