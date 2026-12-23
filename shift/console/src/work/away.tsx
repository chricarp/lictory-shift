import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { cost, plural } from "../lib/format.ts";
import { causeLabel } from "../lib/labels.ts";
import { queries, type JobFilter } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { IconButton } from "../ui/button.tsx";

const AWAY = 4 * 3600_000;
type Seen = { at: number; since: number | null };

/** When this person was last here, if that was hours ago. It stays until they close it. */
function useAway() {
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
export function Away({ projectId, mine }: JobFilter) {
  const [since, close] = useAway();
  const { data } = useQuery({
    ...queries.summary({
      since: new Date(since ?? 0).toISOString(),
      ...(projectId && { projectId }),
      ...(mine && { mine: "true" }),
    }),
    enabled: since !== null,
  });
  if (since === null) return null;
  // Its line is there before what it says.
  if (!data)
    return (
      <div className="flex h-8 items-center px-4 pt-3 md:px-5">
        <span className="skeleton h-3 w-64" />
      </div>
    );
  const failed = Object.entries(data.failed);
  const failures = failed.reduce((sum, [, n]) => sum + n, 0);
  const facts = [
    data.merged > 0 && ["font-semibold text-foreground", `${data.merged} merged`],
    data.finished > 0 && ["", `${data.finished} finished`],
    failures > 0 && [
      "text-destructive",
      `${failures} failed${failed.length === 1 ? ` (${causeLabel(failed[0]![0])})` : ""}`,
    ],
    (data.costMicroUsd ?? 0) > 0 && [
      "",
      cost(data.costMicroUsd) +
        (data.unpriced ? ` and ${plural(data.unpriced, "call")} without a price` : ""),
    ],
  ].filter((f): f is [string, string] => Boolean(f));
  return (
    <div className="flex min-h-8 items-center gap-2 px-4 pt-3 text-muted-foreground md:px-5">
      <p className="min-w-0 flex-1">
        Since {day(new Date(since))}:{" "}
        {facts.length
          ? facts.map(([look, text], i) => (
              <span key={text}>
                {i > 0 && ", "}
                <span className={look}>{text}</span>
              </span>
            ))
          : "nothing finished"}
      </p>
      <IconButton label="Close" className="-my-1 -mr-1.5" onClick={close}>
        <X aria-hidden />
      </IconButton>
    </div>
  );
}
