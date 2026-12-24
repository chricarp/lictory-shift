import { titleFor } from "./badge.ts";
import { Link, useRouter } from "@tanstack/react-router";
import { ChevronLeft, SearchX } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { buttonClass } from "../ui/button.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";

export function useTitle(title: string | undefined) {
  useEffect(() => {
    if (title) titleFor(title);
  }, [title]);
}

/** The bar at the top of every page, and what scrolls below it. */
export function Page({
  title,
  heading,
  back,
  actions,
  toolbar,
  children,
  scroll = true,
}: {
  title: string;
  /** Shown instead of the title, which stays the page's name. */
  heading?: ReactNode;
  back?: ReactNode;
  actions?: ReactNode;
  toolbar?: ReactNode;
  children: ReactNode;
  scroll?: boolean;
}) {
  useTitle(title);
  return (
    <div className="flex h-full min-h-0 flex-col short:h-auto short:min-h-full">
      <header className="shrink-0 border-b">
        <div className="flex min-h-12 items-center touch:min-h-14 gap-2 px-4 pt-[env(safe-area-inset-top)] md:px-5">
          {back}
          <h1 tabIndex={-1} className="min-w-0 flex-1 truncate text-sm font-semibold outline-none">
            {heading ?? title}
          </h1>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </div>
        {toolbar}
      </header>
      <div
        className={cn(
          "min-h-0 flex-1",
          scroll
            ? "overflow-y-auto overscroll-contain short:overflow-visible"
            : "short:h-96 short:flex-none",
        )}
      >
        {children}
      </div>
    </div>
  );
}
export const BackLink = ({
  to,
  label,
}: {
  to: "/" | "/projects" | "/machines" | "/settings";
  label: string;
}) => (
  <Link
    to={to}
    aria-label={label}
    title={label}
    className={buttonClass("ghost", "icon", "-ml-1.5")}
  >
    <ChevronLeft aria-hidden />
  </Link>
);
/** The column pages keep their content in. */
export const Column = ({
  children,
  wide = false,
}: {
  children: ReactNode;
  /** "all": for a picture that gets better with every pixel. */
  wide?: boolean | "all";
}) => (
  <div
    className={cn(
      "w-full space-y-6 px-4 py-5 md:px-5",
      !wide ? "max-w-3xl" : wide === "all" ? "max-w-[112rem]" : "max-w-6xl",
    )}
  >
    {children}
  </div>
);

export const PageLoading = () => (
  <div className="h-full">
    <div className="flex h-12 items-center border-b px-5">
      <span className="skeleton h-3.5 w-28" />
    </div>
    <RowsLoading rows={8} label="Loading page" />
  </div>
);
export function PageFailed({ error, retry }: { error: unknown; retry: () => void }) {
  const router = useRouter();
  return (
    <Failed
      error={error}
      retry={() => {
        retry();
        void router.invalidate();
      }}
    />
  );
}
export const NotFound = () => (
  <Page title="Not found">
    <Empty
      icon={<SearchX />}
      title="There is nothing at this address"
      action={
        <Link to="/" className={buttonClass()}>
          Go to work
        </Link>
      }
    />
  </Page>
);
