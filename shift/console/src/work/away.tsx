import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../lib/cn.ts";
import { cost, plural } from "../lib/format.ts";
import { causeLabel } from "../lib/labels.ts";
import { queries, type JobFilter } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { IconButton } from "../ui/button.tsx";

const AWAY = 4 * 3600_000;
type Seen = { at: number; since: number | null };

/** When this person was last here, if that was hours ago. It stays until they close it. */
export function useAway() {
  const { me } = useMe();
  const key = `seen.${me?.person.id}`;
  const [since, setSince] = useState(() => {
    const seen = storage.read<Seen | null>(key, null);
    if (!seen) return null;
    return Date.now() - seen.at > AWAY ? seen.at : seen.since;
  });
  useEffect(() => {
    const here = () => {
      if (!document.hidden) storage.write(key, { at: Date.now(), since } satisfies Seen);
    };
    here();
    const timer = setInterval(here, 60_000);
    return () => clearInterval(timer);
  }, [key, since]);
  return [since, () => setSince(null)] as const;
}

const day = (at: Date) => {
  const days = Math.round(
    (new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000,
  );
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (days === 0) return time;
  return days === 1
    ? `yesterday, ${time}`
    : `${at.toLocaleDateString(undefined, days < 7 ? { weekday: "long" } : { day: "numeric", month: "short" })}, ${time}`;
};

/** What the machines got done while the person was away. */
export function Away({
  since,
  close,
  projectId,
  mine,
}: JobFilter & { since: number; close: () => void }) {
  const { data } = useQuery(
    queries.summary({
      since: new Date(since).toISOString(),
      ...(projectId && { projectId }),
      ...(mine && { mine: "true" }),
    }),
  );
  const failed = Object.entries(data?.failed ?? {});
  const failures = failed.reduce((sum, [, n]) => sum + n, 0);
  const results = data
    ? [
        data.merged > 0 && ["text-merged", `${data.merged} merged`],
        data.finished > 0 && ["", `${data.finished} finished`],
        failures > 0 && [
          "text-destructive",
          `${failures} failed${failed.length === 1 ? ` (${causeLabel(failed[0]![0])})` : ""}`,
        ],
      ].filter((f): f is [string, string] => Boolean(f))
    : [];
  return (
    <div className="flex items-start gap-2 px-4 pt-3.5 md:px-5">
      {/* Its line is there before what it says. */}
      {data ? (
        <p className="min-w-0 flex-1 text-muted-foreground">
          <span className="mr-2.5 text-xl font-semibold text-foreground">
            {results.length
              ? results.map(([look, text], i) => (
                  <span key={text}>
                    {i > 0 && ", "}
                    <span className={cn("whitespace-nowrap", look)}>{text}</span>
                  </span>
                ))
              : "Nothing finished"}
          </span>
          since {day(new Date(since))}
          {(data.costMicroUsd ?? 0) > 0 && ` · ${cost(data.costMicroUsd)}`}
          {data.unpriced > 0 && ` · ${plural(data.unpriced, "call")} without a price`}
        </p>
      ) : (
        <span className="flex h-7 flex-1 items-center">
          <span className="skeleton h-4 w-72" />
        </span>
      )}
      <IconButton label="Close" className="-mr-1.5" onClick={close}>
        <X aria-hidden />
      </IconButton>
    </div>
  );
}
