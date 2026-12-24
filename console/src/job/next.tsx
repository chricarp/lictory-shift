import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { visibleText } from "../lib/format.ts";
import { useShortcuts } from "../lib/keys.ts";
import { on } from "../shell/shortcuts.ts";
import { useNeedsYou } from "../work/needs.ts";
import { nearest } from "../work/place.ts";

/** Once this job waits for nobody any more: the one that stood after it under Needs you. */
export function NextOne({ jobId }: { jobId: string }) {
  const items = useNeedsYou({}).items.filter((i) => i.kind !== "failed");
  const ids = items.map((i) => i.job.id);
  const now = ids.join(" ");
  const [before, setBefore] = useState("");
  if (ids.includes(jobId) && before !== now) setBefore(now);
  const queue = before.split(" ");
  const next =
    before && !ids.includes(jobId) ? items[nearest(queue, queue.indexOf(jobId), ids)] : undefined;
  const to = next && {
    to: "/jobs/$jobId" as const,
    params: { jobId: next.job.id },
    search: next.request || next.action === "message" ? {} : { view: "review" as const },
  };
  const navigate = useNavigate();
  useShortcuts({ g: on(() => to && void navigate(to)) });
  if (!to) return null;
  return (
    <Link
      {...to}
      title={`Next: ${visibleText(next.job.title)} (G)`}
      aria-label={`Next: ${next.job.name} ${visibleText(next.job.title)}`}
      className="flex items-center gap-1.5 rounded-sm font-mono text-xs hover:underline"
    >
      <span className="lamp" aria-hidden />
      {next.job.name}
      <ChevronRight className="size-3.5" aria-hidden />
    </Link>
  );
}
