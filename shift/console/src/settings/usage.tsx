import type { UsageGroup, UsageReport } from "@lictory/shift-contracts/usage";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { cost, count, plural } from "../lib/format.ts";
import { queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Segmented } from "../ui/bits.tsx";
import { Panel } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { Budgets } from "./budgets.tsx";
import { UsageChart } from "./usage-chart.tsx";
import { everyDay, lastDays, measured, type Measure } from "./usage-days.ts";

const ranges = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
] as const;
const groupings = [
  { value: "project", label: "Project" },
  { value: "profile", label: "Profile" },
  { value: "person", label: "Person" },
  { value: "model", label: "Model" },
  { value: "day", label: "Day" },
] as const;

export default function Usage() {
  const { can } = useMe();
  const everyone = can("readUsage");
  const projects = useProjects();
  const [days, setDays] = useState<(typeof ranges)[number]["value"]>("30");
  const [projectId, setProjectId] = useState("all");
  const [whose, setWhose] = useState<"all" | "mine">("all");
  const [measure, setMeasure] = useState<Measure>("cost");
  const [group, setGroup] = useState<UsageGroup>("project");
  const filter = {
    ...lastDays(Number(days)),
    ...(projectId !== "all" && { projectId }),
    ...(whose === "mine" && { mine: "true" as const }),
  };
  const daily = useQuery(queries.usage({ ...filter, group: "day" }));
  const grouped = useQuery(queries.usage({ ...filter, group }));
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented label="Range" value={days} onChange={setDays} options={ranges} />
        {everyone && (
          <Segmented
            label="Whose work"
            value={whose}
            onChange={setWhose}
            options={[
              { value: "all", label: "Everyone" },
              { value: "mine", label: "Mine" },
            ]}
          />
        )}
        {projects.list.length > 1 && (
          <Select
            look="pill"
            label="Project"
            value={projectId}
            onChange={setProjectId}
            options={[
              { value: "all", label: "All projects" },
              ...projects.list.map((p) => ({ value: p.id, label: p.name })),
            ]}
          />
        )}
        <div className="sm:ml-auto">
          <Segmented
            label="Measure"
            value={measure}
            onChange={setMeasure}
            options={[
              { value: "cost", label: "Cost" },
              { value: "tokens", label: "Tokens" },
            ]}
          />
        </div>
      </div>
      {!daily.data ? (
        daily.error ? (
          <Failed error={daily.error} retry={daily.refetch} />
        ) : (
          <RowsLoading rows={5} />
        )
      ) : (
        <Panel>
          <div className={cn("transition-opacity", daily.isPlaceholderData && "opacity-60")}>
            {daily.data.total.calls > 0 && <Totals {...daily.data} />}
            <div className="p-4 pt-5">
              {daily.data.total.calls ? (
                <UsageChart days={everyDay(daily.data)} measure={measure} />
              ) : (
                <p className="py-14 text-center text-muted-foreground">
                  No model was called in this time.
                </p>
              )}
            </div>
          </div>
        </Panel>
      )}
      {(everyone || can("manageBudgets")) && <Budgets />}
      <Panel className={daily.data?.total.calls === 0 ? "hidden" : ""}>
        <div className="flex min-h-11 flex-wrap items-center gap-2 border-b px-4 py-2">
          <h2 className="text-[13px] font-semibold max-sm:sr-only">By</h2>
          <Segmented label="By" value={group} onChange={setGroup} options={groupings} />
        </div>
        {!grouped.data ? (
          grouped.error ? (
            <Failed error={grouped.error} retry={grouped.refetch} />
          ) : (
            <RowsLoading rows={4} />
          )
        ) : (
          <div className={cn("transition-opacity", grouped.isPlaceholderData && "opacity-60")}>
            <Groups report={grouped.data} measure={measure} />
          </div>
        )}
      </Panel>
    </>
  );
}

const Figure = ({ label, children }: { label: string; children: ReactNode }) => (
  <div>
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-lg leading-6 font-semibold tracking-tight">{children}</dd>
  </div>
);
const Totals = ({ total }: UsageReport) => (
  <div className="border-b px-4 py-3">
    <dl className="flex flex-wrap gap-x-9 gap-y-2">
      <Figure label="Cost">{cost(total.costMicroUsd)}</Figure>
      <Figure label="Input tokens">{count(total.inputTokens)}</Figure>
      <Figure label="From cache">
        {total.inputTokens
          ? `${Math.round((total.cachedInputTokens / total.inputTokens) * 100)}%`
          : "–"}
      </Figure>
      <Figure label="Output tokens">{count(total.outputTokens)}</Figure>
      <Figure label="Calls">{count(total.calls)}</Figure>
    </dl>
    {(total.unpriced > 0 || total.estimated > 0) && (
      <p className="mt-2 flex flex-wrap gap-x-4 text-xs text-muted-foreground">
        {total.unpriced > 0 && (
          <span className="flex items-center gap-1.5">
            <span className="size-1.5 rounded-full border border-warning" aria-hidden />
            {total.unpriced === total.calls
              ? "No call has"
              : `${plural(total.unpriced, "call")} ${total.unpriced === 1 ? "has" : "have"} no`}{" "}
            {total.unpriced === total.calls ? "a known price" : "known price, not in the cost"}
          </span>
        )}
        {total.estimated > 0 && <span>{plural(total.estimated, "call")} broke off, estimated</span>}
      </p>
    )}
  </div>
);

type Group = UsageReport["groups"][number];
const nameOf = (group: UsageGroup, { key, label }: Group): string => {
  if (label) return label;
  switch (group) {
    case "day":
      return key
        ? new Date(key).toLocaleDateString(undefined, { timeZone: "UTC", dateStyle: "medium" })
        : "";
    case "model":
      return key ?? "Unknown model";
    case "person":
      return key ? "Former member" : "No person";
    case "profile":
      return "Removed profile";
    case "project":
      return "A project you cannot see";
  }
};
const heading: Record<UsageGroup, string> = {
  day: "Day",
  project: "Project",
  profile: "Profile",
  person: "Person",
  model: "Model",
};
function Groups({ report, measure }: { report: UsageReport; measure: Measure }) {
  const value = (g: Group) => measured(g, measure) ?? -1;
  const rows = report.groups.toSorted((a, b) =>
    report.group === "day"
      ? String(b.key).localeCompare(String(a.key))
      : value(b) - value(a) || b.inputTokens - a.inputTokens,
  );
  const highest = Math.max(1, ...rows.map(value));
  if (!rows.length) return <p className="px-4 py-6 text-center text-muted-foreground">Nothing.</p>;
  const number = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
  return (
    <table className="w-full">
      <thead>
        <tr className="border-b text-xs text-muted-foreground">
          <th scope="col" className="px-4 py-2 text-left font-normal">
            {heading[report.group]}
          </th>
          <th className="w-1/4 max-sm:hidden" aria-hidden />
          <th scope="col" className={cn(number, "font-normal")}>
            Cost
          </th>
          <th scope="col" className={cn(number, "font-normal max-sm:pr-4")}>
            Tokens
          </th>
          <th scope="col" className={cn(number, "pr-4 font-normal max-sm:hidden")}>
            Calls
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((g) => (
          <tr key={g.key ?? "none"} className="border-b last:border-0">
            <th scope="row" className="max-w-0 px-4 py-2 text-left font-medium max-sm:w-1/2">
              <span className="block truncate" title={nameOf(report.group, g)}>
                {nameOf(report.group, g)}
              </span>
            </th>
            <td className="max-sm:hidden" aria-hidden>
              <span
                className="block h-1.5 rounded-r-full bg-ring"
                style={{ width: `${(Math.max(0, value(g)) / highest) * 100}%` }}
              />
            </td>
            <td className={cn(number, g.costMicroUsd === null && "text-muted-foreground")}>
              {cost(g.costMicroUsd)}
              {g.unpriced > 0 && g.costMicroUsd !== null && (
                <span className="text-muted-foreground" title={`${g.unpriced} without a price`}>
                  {" "}
                  +&nbsp;?
                </span>
              )}
            </td>
            <td className={cn(number, "max-sm:pr-4")}>{count(g.inputTokens + g.outputTokens)}</td>
            <td className={cn(number, "pr-4 max-sm:hidden")}>{count(g.calls)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
