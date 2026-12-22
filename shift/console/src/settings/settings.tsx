import { Link, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { createContext, Suspense, use, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn.ts";
import { useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Column, NotFound, Page, useTitle } from "../shell/page.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, RowsLoading } from "../ui/states.tsx";
import { sections } from "./sections.ts";

const Slot = createContext<HTMLElement | null>(null);
/** What a section offers to do, next to its title. */
export function SettingsActions({ children }: { children: ReactNode }) {
  const slot = use(Slot);
  return slot && createPortal(children, slot);
}

function useSections() {
  const { can } = useMe();
  const projects = useProjects();
  const starter =
    can("manageProfiles") ||
    can("createProject") ||
    projects.list.some((p) => p.capabilities.includes("startJob"));
  return sections.filter((s) => (!s.needs || can(s.needs)) && (s.id !== "profiles" || starter));
}

export function SettingsPage() {
  const navigate = useNavigate();
  const visible = useSections();
  const { section } = useParams({ strict: false });
  const current = section ?? visible[0]?.id;
  return (
    <Page title="Settings" scroll={false}>
      <div className="flex h-full min-h-0 max-md:flex-col">
        <nav
          aria-label="Settings"
          className="shrink-0 max-md:border-b max-md:px-4 max-md:py-2 md:w-52 md:space-y-0.5 md:overflow-y-auto md:border-r md:p-3"
        >
          <div className="md:hidden">
            <Select
              label="Section"
              placeholder="Choose a section"
              value={visible.some((s) => s.id === current) ? (current ?? null) : null}
              onChange={(id) =>
                void navigate({ to: "/settings/$section", params: { section: id } })
              }
              options={visible.map(({ id, title, icon: Icon }) => ({
                value: id,
                label: title,
                icon: <Icon className="size-4 text-muted-foreground" aria-hidden />,
              }))}
            />
          </div>
          {(["You", "Organization"] as const).map((group) => {
            const of = visible.filter((s) => s.group === group);
            return (
              of.length > 0 && (
                <div key={group} className="space-y-0.5 max-md:hidden">
                  <p className="px-2.5 pt-2 pb-1 text-xs font-semibold text-muted-foreground">
                    {group}
                  </p>
                  {of.map(({ id, title, icon: Icon }) => (
                    <Link
                      key={id}
                      to="/settings/$section"
                      params={{ section: id }}
                      aria-current={current === id ? "page" : undefined}
                      className={cn(
                        "flex h-8 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-muted-foreground transition-colors hover:text-foreground focus-inset touch:h-10 [&>svg]:size-4",
                        current === id && "bg-accent font-medium text-foreground!",
                      )}
                    >
                      <Icon aria-hidden />
                      {title}
                    </Link>
                  ))}
                </div>
              )
            );
          })}
        </nav>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <Outlet />
        </div>
      </div>
    </Page>
  );
}

export function SettingsSection() {
  const visible = useSections();
  const { section: id } = useParams({ strict: false });
  const section = id ? sections.find((s) => s.id === id) : sections[0];
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useTitle(section && `${section.title} settings`);
  if (!section) return <NotFound />;
  if (!visible.includes(section))
    return (
      <Empty title={`No access to ${section.title}`}>
        {id === "profiles"
          ? "Ask a project maintainer for permission to start jobs."
          : "Ask an organization administrator for access."}
      </Empty>
    );
  const Content = section.page;
  return (
    <Column wide={section.wide ?? false}>
      <div className="flex items-center justify-between gap-3 md:min-h-8 max-md:has-[[data-actions]:empty]:-mb-6">
        {/* On a phone the choice above says it already. */}
        <h2 className="text-base font-semibold max-md:sr-only">{section.title}</h2>
        <div ref={setSlot} data-actions className="ml-auto flex items-center gap-2" />
      </div>
      <Slot value={slot}>
        <Suspense key={section.id} fallback={<RowsLoading rows={3} />}>
          <Content />
        </Suspense>
      </Slot>
    </Column>
  );
}
