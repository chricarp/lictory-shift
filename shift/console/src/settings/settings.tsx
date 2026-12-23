import { useQuery } from "@tanstack/react-query";
import { Link, Outlet, useParams } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { createContext, Suspense, use, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn.ts";
import { queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { usePhone } from "../lib/media.ts";
import { BackLink, Column, NotFound, Page, useTitle } from "../shell/page.tsx";
import { Empty, RowsLoading } from "../ui/states.tsx";
import { tabClass } from "../ui/tabs.ts";
import { settingsPages, useSettingsPages } from "./sections.ts";

const Slot = createContext<HTMLElement | null>(null);
/** What a section offers to do, next to its title. */
export function SettingsActions({ children }: { children: ReactNode }) {
  const slot = use(Slot);
  return slot && createPortal(children, slot);
}

export function SettingsPage() {
  const pages = useSettingsPages();
  const phone = usePhone();
  const { section } = useParams({ strict: false });
  const { can } = useMe();
  const former = useQuery({ ...queries.formerMembers(), enabled: can("manageMembers") });
  /** People who left while secrets they made still work: somebody has to decide about those. */
  const undecided = former.data?.filter((m) => m.made.length).length ?? 0;
  const mark = (sections: readonly { id: string }[]) =>
    undecided > 0 &&
    sections.some((s) => s.id === "members") && (
      <span className="ml-auto rounded-[4px] bg-brand px-1 text-[0.625rem] leading-4 font-bold text-brand-foreground">
        {undecided}
        <span className="sr-only"> need you</span>
      </span>
    );
  const current = pages.find((p) =>
    section ? p.sections.some((s) => s.id === section) : p === pages[0],
  );
  // On a phone the list is a page of its own, and every section goes back to it.
  if (phone)
    return section ? (
      <Page
        title={current?.title ?? "Settings"}
        back={<BackLink to="/settings" label="All settings" />}
      >
        <Outlet />
      </Page>
    ) : (
      <Page title="Settings">
        <nav aria-label="Settings">
          <ul>
            {pages.map(({ title, about, icon: Icon, sections }) => (
              <li key={title} className="border-b">
                <Link
                  to="/settings/$section"
                  params={{ section: sections[0]!.id }}
                  className="focus-inset flex min-h-15 items-center gap-3.5 px-4 py-2"
                >
                  <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{title}</span>
                    <span className="block text-xs text-muted-foreground">{about}</span>
                  </span>
                  {mark(sections)}
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </Page>
    );
  return (
    <Page title="Settings" scroll={false}>
      <div className="flex h-full min-h-0">
        <nav
          aria-label="Settings"
          className="w-52 shrink-0 space-y-0.5 overflow-y-auto border-r p-3"
        >
          {pages.map((page) => {
            const { title, icon: Icon, sections } = page;
            const here = page === current;
            return (
              <Link
                key={title}
                to="/settings/$section"
                params={{ section: sections[0]!.id }}
                aria-current={here ? "page" : undefined}
                className={cn(
                  "flex h-8 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-muted-foreground transition-colors hover:text-foreground focus-inset touch:h-10 [&>svg]:size-4",
                  here && "bg-accent font-medium text-foreground!",
                )}
              >
                <Icon aria-hidden />
                {title}
                {mark(sections)}
              </Link>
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
  const pages = useSettingsPages();
  const { section: id } = useParams({ strict: false });
  const all = settingsPages.flatMap((p) => p.sections);
  const section = id ? all.find((s) => s.id === id) : pages[0]?.sections[0];
  const page = pages.find((p) => p.sections.some((s) => s.id === section?.id));
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useTitle(section && `${section.title} settings`);
  if (!section) return <NotFound />;
  if (!page)
    return (
      <Empty title={`No access to ${section.title}`}>
        {id === "agents"
          ? "Ask a project maintainer for permission to start jobs."
          : "Ask an organization administrator for access."}
      </Empty>
    );
  const Content = section.page;
  const tabs = page.sections.length > 1;
  return (
    <>
      <div className="border-b pt-5 max-md:pt-1">
        <div
          className={cn("mx-auto w-full px-4 md:px-6", section.wide ? "max-w-6xl" : "max-w-3xl")}
        >
          {/* On a phone the bar above says it already. */}
          <h2 className={cn("text-base font-semibold max-md:sr-only", !tabs && "pb-3.5")}>
            {page.title}
          </h2>
          {tabs && (
            <nav
              aria-label={page.title}
              className="-mx-2 mt-1.5 flex gap-1 overflow-x-auto max-md:mt-0"
            >
              {page.sections.map((s) => (
                <Link
                  key={s.id}
                  to="/settings/$section"
                  params={{ section: s.id }}
                  aria-current={s === section ? "page" : undefined}
                  className={tabClass(s === section)}
                >
                  {s.title}
                </Link>
              ))}
            </nav>
          )}
        </div>
      </div>
      <Column wide={section.wide ?? false}>
        <div
          ref={setSlot}
          data-actions
          className="flex flex-wrap items-center justify-end gap-2 empty:hidden [&:empty+*]:mt-0!"
        />
        <Slot value={slot}>
          <Suspense key={section.id} fallback={<RowsLoading rows={3} />}>
            <Content />
          </Suspense>
        </Slot>
      </Column>
    </>
  );
}
