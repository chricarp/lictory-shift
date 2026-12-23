import type { UsageGroup, UsageReport } from "@lictory/shift-contracts/usage";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { csv, download } from "../lib/download.ts";
import { cost, count, plural } from "../lib/format.ts";
import { queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Segmented } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import Budgets from "./budgets.tsx";
import { UsageChart } from "./usage-chart.tsx";
import { everyDay, lastDays, measured, type Measure } from "./usage-days.ts";

const ranges = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
] as const;
const groupings = [
  { value: "project", label: "Project" },
  { value: "agent", label: "Agent" },
  { value: "person", label: "Person" },
  { value: "model", label: "Model" },
] as const;

export default function Usage() {
  const { can } = useMe();
  const everyone = can("readUsage");
  const projects = useProjects();
  const [days, setDays] = useState<(typeof ranges)[number]["value"]>("30");
  const [projectId, setProjectId] = useState("all");
  const [whose, setWhose] = useState<"all" | "mine">("all");
  const [measure, setMeasure] = useState<Measure>("cost");
  const [group, setGroup] = useState<By>("project");
  const filter = {
    ...lastDays(Number(days)),
    ...(projectId !== "all" && { projectId }),
    ...(whose === "mine" && { mine: "true" as const }),
  };
  const daily = useQuery(queries.usage({ ...filter, group: "day" }));
  const grouped = useQuery(queries.usage({ ...filter, group }));
  const got = useQuery(queries.outcomes(filter));
  const made = new Map<string | null, Made>(
    group === "project"
      ? got.data?.projects.map((r) => [r.projectId, r])
      : group === "person"
        ? got.data?.people.map((r) => [r.userId, r])
        : [],
  );
  const shown = grouped.data && {
    // Until the next grouping is here, the last one stays.
    by: grouped.data.group === "day" ? group : grouped.data.group,
    report: grouped.data,
    rows: grouped.data.groups,
    made: made.size && grouped.data.group === group ? made : null,
  };
  if (shown?.made) {
    // Work that called no model through Shift has no cost, and its results still count.
    const free = [...shown.made].filter(
      ([key, m]) => (m.jobs || m.merged) && !shown.rows.some((g) => g.key === key),
    );
    shown.rows = [
      ...shown.rows,
      ...free.map(([key]) => ({
        ...nothing,
        key,
        label: (key && projects.byId(key)?.name) || null,
      })),
    ];
  }
  const total = got.data?.projects.reduce(
    (sum, r) => ({ jobs: sum.jobs + r.jobs, merged: sum.merged + r.merged }),
    { jobs: 0, merged: 0 },
  );
  return (
    <>
      {everyone && <Budgets />}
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
      </div>
      {!daily.data || !total ? (
        daily.error || got.error ? (
          <Failed
            error={daily.error ?? got.error}
            retry={() => {
              void daily.refetch();
              void got.refetch();
            }}
          />
        ) : (
          <RowsLoading rows={5} />
        )
      ) : (
        <>
          <Totals
            {...daily.data}
            made={total}
            className={cn("transition-opacity", daily.isPlaceholderData && "opacity-60")}
          />
          {daily.data.total.calls > 0 && (
            <Panel
              title={measure === "cost" ? "Cost a day" : "Tokens a day"}
              action={
                <Segmented
                  label="Measure"
                  value={measure}
                  onChange={setMeasure}
                  options={[
                    { value: "cost", label: "Cost" },
                    { value: "tokens", label: "Tokens" },
                  ]}
                />
              }
            >
              <div
                className={cn(
                  "p-4 pt-5 transition-opacity",
                  daily.isPlaceholderData && "opacity-60",
                )}
              >
                <UsageChart days={everyDay(daily.data)} measure={measure} />
              </div>
            </Panel>
          )}
        </>
      )}
      <Panel className={daily.data?.total.calls === 0 && !total?.jobs ? "hidden" : ""}>
        <div className="flex min-h-11 flex-wrap items-center gap-2 border-b px-4 py-2">
          <h2 className="text-[0.8125rem] font-semibold max-sm:sr-only">By</h2>
          <Segmented label="By" value={group} onChange={setGroup} options={groupings} />
          {shown && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              onClick={() =>
                download(
                  `spend-by-${shown.by}-${shown.report.from}-to-${shown.report.to}.csv`,
                  new Blob([table(shown)], { type: "text/csv" }),
                )
              }
            >
              <Download aria-hidden />
              CSV
            </Button>
          )}
        </div>
        {!shown ? (
          grouped.error ? (
            <Failed error={grouped.error} retry={grouped.refetch} />
          ) : (
            <RowsLoading rows={4} />
          )
        ) : (
          <div className={cn("transition-opacity", grouped.isPlaceholderData && "opacity-60")}>
            <Groups {...shown} measure={measure} />
          </div>
        )}
      </Panel>
    </>
  );
}

type Made = { jobs: number; merged: number };
/** What one merged change came to. Null: nothing merged, or no price is known. */
const each = (micro: number | null, merged: number) =>
  micro === null || !merged ? null : micro / merged;
const Figure = ({ label, children }: { label: string; children: ReactNode }) => (
  <div>
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-xl leading-7 font-semibold tracking-tight tabular-nums">{children}</dd>
  </div>
);
/** What came of it first, then what it took. */
const Totals = ({ total, made, className }: UsageReport & { made: Made; className: string }) => (
  <Panel className={className}>
    <div className="px-4 py-3.5">
      <dl className="flex flex-wrap gap-x-10 gap-y-3">
        <Figure label="Changes merged">{count(made.merged)}</Figure>
        <Figure label="Jobs">{count(made.jobs)}</Figure>
        <Figure label={total.unpriced ? "Known spend" : "Spend"}>
          {total.calls ? cost(total.costMicroUsd) : "$0.00"}
        </Figure>
        {!total.unpriced && each(total.costMicroUsd, made.merged) !== null && (
          <Figure label="Per merged change">{cost(each(total.costMicroUsd, made.merged))}</Figure>
        )}
        <Figure label="Tokens">{count(total.inputTokens + total.outputTokens)}</Figure>
      </dl>
      {(total.unpriced > 0 || total.estimated > 0) && (
        <p className="mt-2.5 text-xs text-muted-foreground">
          {total.unpriced > 0 && `${plural(total.unpriced, "call")} without a known price. `}
          {total.estimated > 0 &&
            `${plural(total.estimated, "call")} broke off and ${total.estimated === 1 ? "is" : "are"} estimated.`}
        </p>
      )}
    </div>
  </Panel>
);

type Group = UsageReport["groups"][number];
type By = Exclude<UsageGroup, "day">;
const nameOf = (group: By, { key, label }: Group): string => {
  if (label) return label;
  switch (group) {
    case "model":
      return key ?? "Unknown model";
    case "person":
      return key ? "Former member" : "Schedules and systems";
    case "agent":
      return "Removed agent";
    case "project":
      return "A project you cannot see";
  }
};
const heading: Record<By, string> = {
  project: "Project",
  agent: "Agent",
  person: "Person",
  model: "Model",
};
const nothing: Omit<Group, "key" | "label"> = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  costMicroUsd: 0,
  calls: 0,
  unpriced: 0,
  estimated: 0,
};
type Shown = {
  by: By;
  rows: readonly Group[];
  /** What came of it, where it can be told apart. */
  made: ReadonlyMap<string | null, Made> | null;
};
/** The table with whole numbers, and what it leaves out for space. */
const table = ({ by, rows, made }: Shown) =>
  csv([
    [
      heading[by],
      "ID",
      "Cost in USD",
      "Input tokens",
      "Output tokens",
      "Calls",
      "Calls without a price",
      ...(made ? ["Jobs", "Merged"] : []),
    ],
    ...rows.map((g) => [
      nameOf(by, g),
      g.key,
      g.costMicroUsd === null ? null : g.costMicroUsd / 1e6,
      g.inputTokens,
      g.outputTokens,
      g.calls,
      g.unpriced,
      ...(made ? [made.get(g.key)?.jobs ?? 0, made.get(g.key)?.merged ?? 0] : []),
    ]),
  ]);
function Groups({ by, rows: given, measure, made }: Shown & { measure: Measure }) {
  const value = (g: Group) => measured(g, measure) ?? -1;
  const rows = given.toSorted((a, b) => value(b) - value(a) || b.inputTokens - a.inputTokens);
  const highest = Math.max(1, ...rows.map(value));
  if (!rows.length) return <p className="px-4 py-6 text-center text-muted-foreground">Nothing.</p>;
  const number = "px-3 py-2 text-right tabular-nums whitespace-nowrap last:pr-4";
  const head = (label: string, wide = false) => (
    <th scope="col" className={cn(number, "font-normal", wide && "max-sm:hidden")}>
      {label}
    </th>
  );
  return (
    <table className="w-full">
      <thead>
        <tr className="border-b text-xs text-muted-foreground">
          <th scope="col" className="px-4 py-2 text-left font-normal">
            {heading[by]}
          </th>
          <th className="w-1/5 max-md:hidden" aria-hidden />
          {made && head("Jobs", true)}
          {made && head("Merged")}
          {head("Cost")}
          {made ? head("Per change") : head("Tokens")}
          {!made && head("Calls", true)}
        </tr>
      </thead>
      <tbody>
        {rows.map((g) => {
          const m = made?.get(g.key) ?? { jobs: 0, merged: 0 };
          // A part of the cost would make a change look cheap.
          const one = g.unpriced ? null : each(g.costMicroUsd, m.merged);
          return (
            <tr key={g.key ?? "none"} className="border-b last:border-0">
              <th scope="row" className="max-w-0 px-4 py-2 text-left font-medium max-sm:w-2/5">
                <span className="block truncate" title={nameOf(by, g)}>
                  {nameOf(by, g)}
                </span>
              </th>
              <td className="max-md:hidden" aria-hidden>
                <span
                  className="block h-1.5 rounded-r-[2px] bg-ring"
                  style={{ width: `${(Math.max(0, value(g)) / highest) * 100}%` }}
                />
              </td>
              {made && <td className={cn(number, "max-sm:hidden")}>{count(m.jobs)}</td>}
              {made && <td className={number}>{count(m.merged)}</td>}
              <td className={cn(number, g.costMicroUsd === null && "text-muted-foreground")}>
                {cost(g.costMicroUsd)}
              </td>
              {made ? (
                <td className={cn(number, one === null && "text-muted-foreground")}>
                  {one === null ? "–" : cost(one)}
                </td>
              ) : (
                <td className={number}>{count(g.inputTokens + g.outputTokens)}</td>
              )}
              {!made && <td className={cn(number, "max-sm:hidden")}>{count(g.calls)}</td>}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
