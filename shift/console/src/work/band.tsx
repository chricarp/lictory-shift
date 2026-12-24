import type { Band as BandData, Bar } from "@lictory/shift-contracts/band";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { cn } from "../lib/cn.ts";
import { duration, plural, visibleText } from "../lib/format.ts";
import { useMe } from "../lib/session.ts";
import { useNow } from "../ui/bits.tsx";
import { lately, ticks } from "./axis.ts";

// The last hours of every machine: a lane for each, a bar for each run, hatched where it waited
// for a person. The sky behind is darker where it was night.

const HOUR = 3600_000;
/** On Work, where the decisions must stay in view. */
const MOST_LANES = 3;
const ms = (iso: string) => Date.parse(iso);
export const barWords: Record<Bar["outcome"], string> = {
  running: "Running",
  merged: "Merged",
  done: "Finished",
  failed: "Failed",
  lost: "Lost with the machine",
  stopped: "Stopped",
};
const paint: Record<Bar["outcome"], string> = {
  running: "bg-ring",
  merged: "bg-merged",
  done: "bg-bar-done",
  failed: "bg-destructive",
  lost: "bg-bar-done opacity-55 ring-1 ring-destructive ring-inset",
  stopped: "bg-bar-done opacity-55",
};

/** Night by the reader's own clock, with a dusk and a dawn. */
function sky(from: number, to: number): string {
  const at = new Date(from);
  at.setHours(0, 0, 0, 0);
  const stops: string[] = [];
  const stop = (time: number, night: boolean) => {
    const x = ((time - from) / (to - from)) * 100;
    stops.push(`var(${night ? "--sky-night" : "--sky"}) ${x.toFixed(2)}%`);
  };
  for (let day = at.getTime() - 24 * HOUR; day < to + 24 * HOUR; day += 24 * HOUR)
    for (const [hour, night] of [
      [5, true],
      [8, false],
      [18, false],
      [21, true],
    ] as const)
      stop(day + hour * HOUR, night);
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}
type Placed = { bar: Bar; track: number; from: number; to: number };
/** Runs at the same time stand below each other. */
function place(bars: readonly Bar[], from: number, now: number) {
  const free: number[] = [];
  const placed = bars
    .map((bar) => {
      const ends = [bar.to, ...bar.waits.map((w) => w.to)].map((t) => (t ? ms(t) : now));
      return { bar, from: Math.max(from, ms(bar.from)), to: Math.max(...ends) };
    })
    .toSorted((a, b) => a.from - b.from)
    .map((p): Placed => {
      let track = free.findIndex((until) => until <= p.from);
      if (track < 0) track = free.length;
      free[track] = p.to;
      return { ...p, track };
    });
  return { placed, tracks: Math.max(1, free.length) };
}
/** Busy machines get thinner bars, not a taller picture. */
const stepOf = (tracks: number) => (tracks > 3 ? 27 / tracks : 9);
const heightOf = (tracks: number) => Math.max(17, tracks * stepOf(tracks) + 8);
/** The bar at the top of the page and a tooltip fit above the lanes. It never covers a lane. */
const TIP_ROOM = 116;
/** What of a run was work and what was waiting. */
function pieces(p: Placed, now: number) {
  const end = p.bar.to ? ms(p.bar.to) : now;
  const waits = p.bar.waits
    .map((w) => [Math.max(p.from, ms(w.from)), w.to ? ms(w.to) : now] as const)
    .filter(([a, b]) => b > a)
    .toSorted((a, b) => a[0] - b[0]);
  const all: { from: number; to: number; wait: boolean }[] = [];
  let at = p.from;
  for (const [a, b] of waits) {
    if (a > at) all.push({ from: at, to: Math.min(a, end), wait: false });
    if (b > at) all.push({ from: Math.max(a, at), to: b, wait: true });
    at = Math.max(at, b);
  }
  if (end > at) all.push({ from: at, to: end, wait: false });
  return all;
}
export const waitsNow = ({ waits }: Bar) => waits.some((w) => !w.to);
const waited = ({ waits }: Bar, now: number) =>
  waits.reduce((sum, w) => sum + (w.to ? ms(w.to) : now) - ms(w.from), 0);
function says(bar: Bar, now: number): [string, string] {
  const open = waitsNow(bar);
  const wait = waited(bar, now);
  return [
    `${bar.name} ${visibleText(bar.title)}`,
    [
      open ? "Waits for you" : barWords[bar.outcome],
      duration((bar.to ? ms(bar.to) : now) - ms(bar.from)),
      wait > 60_000 && `${duration(wait)} waiting`,
    ]
      .filter(Boolean)
      .join(" · "),
  ];
}

function useWidth(box: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const measure = () => setWidth(box.current!.clientWidth);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, [box]);
  return width;
}

export function Axis({ from, to }: { from: number; to: number }) {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  return (
    <div
      ref={box}
      aria-hidden
      className="relative h-5 text-[0.6875rem] leading-5 whitespace-nowrap text-muted-foreground tabular-nums"
    >
      {ticks(from, to, width).map((t) => (
        <span key={t.x} className="absolute -translate-x-1/2" style={{ left: t.x }}>
          {t.label}
        </span>
      ))}
      <span className="absolute right-0">Now</span>
    </div>
  );
}

export function Lanes({
  data,
  lanes,
  axis = true,
  height,
  label,
}: {
  data: BandData;
  /** Which bars share a lane, in order. */
  lanes: readonly { id: string; name: string; bars: readonly Bar[] }[];
  axis?: boolean;
  /** Of all lanes together. Absent: as high as they need. */
  height?: number;
  label: string;
}) {
  const navigate = useNavigate();
  const now = Math.max(useNow(true, 30_000), ms(data.to));
  const from = now - (ms(data.to) - ms(data.from));
  const span = now - from;
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const [tip, setTip] = useState<{ bar: Bar; x: number; above: boolean } | null>(null);
  const [stop, setStop] = useState<string | null>(null);
  const placed = useMemo(
    () => lanes.map((lane) => ({ ...lane, ...place(lane.bars, from, now) })),
    [lanes, from, now],
  );
  const all = placed.flatMap((l) => l.placed.map((p) => p.bar));
  const byId = new Map(all.map((b) => [b.id, b]));
  const current = stop && byId.has(stop) ? stop : all.at(-1)?.id;
  const x = (time: number) => `${((time - from) / span) * 100}%`;

  const show = (target: EventTarget) => {
    const link = (target as HTMLElement).closest<HTMLElement>("[data-bar]");
    const bar = link && byId.get(link.dataset.bar!);
    if (!bar) return setTip(null);
    const outer = box.current!.getBoundingClientRect();
    const own = link.getBoundingClientRect();
    const middle = (Math.max(own.left, outer.left) + Math.min(own.right, outer.right)) / 2;
    setTip({
      bar,
      x: Math.min(Math.max(middle - outer.left, 110), Math.max(110, outer.width - 110)),
      above: outer.top > TIP_ROOM,
    });
  };
  const keys = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step || !current) return;
    event.preventDefault();
    event.stopPropagation();
    const next = all[all.findIndex((b) => b.id === current) + step];
    if (!next) return;
    setStop(next.id);
    box.current!.querySelector<HTMLElement>(`[data-bar="${next.id}"]`)?.focus();
  };
  const go = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest<HTMLElement>("[data-bar]");
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
    event.preventDefault();
    void navigate({ to: "/jobs/$jobId", params: { jobId: byId.get(link.dataset.bar!)!.jobId } });
  };
  return (
    <div
      ref={box}
      role="group"
      aria-label={label}
      className="relative"
      onPointerOver={(e) => e.pointerType === "mouse" && show(e.target)}
      onPointerLeave={() => setTip(null)}
      onFocus={(e) => show(e.target)}
      onBlur={() => setTip(null)}
      onKeyDown={keys}
      onClick={go}
    >
      <div className="relative overflow-hidden rounded-md" style={{ background: sky(from, now) }}>
        {ticks(from, now, width).map((t) => (
          <span
            key={t.x}
            aria-hidden
            className="absolute inset-y-0 w-px bg-foreground/8"
            style={{ left: t.x }}
          />
        ))}
        {placed.map((lane) => {
          const high = height ? height / placed.length : heightOf(lane.tracks);
          const step = height ? Math.min(11, (high - 7) / lane.tracks) : stepOf(lane.tracks);
          const top = (high - lane.tracks * step) / 2;
          return (
            <div
              key={lane.id}
              className="relative border-b border-background/60 last:border-0"
              style={{ height: high }}
            >
              {data.outages.map(
                (o) =>
                  o.machineId === lane.id && (
                    <span
                      key={o.from}
                      aria-hidden
                      className={cn("absolute inset-y-0 min-w-0.5", offline)}
                      style={{
                        left: x(Math.max(from, ms(o.from))),
                        right: `${(1 - ((o.to ? ms(o.to) : now) - from) / span) * 100}%`,
                      }}
                    />
                  ),
              )}
              {lane.placed.map((p) => (
                <a
                  key={p.bar.id}
                  data-bar={p.bar.id}
                  href={`/jobs/${p.bar.jobId}`}
                  tabIndex={p.bar.id === current ? 0 : -1}
                  aria-label={says(p.bar, now).join(", ")}
                  className="absolute block min-w-1 rounded-[2px] outline-offset-1 hover:brightness-110"
                  style={{
                    left: x(p.from),
                    width: `max(4px, calc(${((p.to - p.from) / span) * 100}% - 1px))`,
                    top: top + p.track * step,
                    height: Math.max(2, step - (step < 6 ? 1 : 2)),
                  }}
                >
                  {pieces(p, now).map((piece) => (
                    <span
                      key={piece.from}
                      className={cn(
                        "absolute inset-y-0 block min-w-1 rounded-[2px]",
                        piece.wait ? `z-1 min-w-2 ${waits}` : paint[p.bar.outcome],
                      )}
                      style={{
                        left: `${((piece.from - p.from) / Math.max(1, p.to - p.from)) * 100}%`,
                        width: `${((piece.to - piece.from) / Math.max(1, p.to - p.from)) * 100}%`,
                      }}
                    />
                  ))}
                </a>
              ))}
            </div>
          );
        })}
      </div>
      {axis && <Axis from={from} to={now} />}
      {tip && (
        <div
          aria-hidden
          className={cn(
            "popup pointer-events-none absolute z-20 w-max max-w-72 -translate-x-1/2 rounded-md px-2.5 py-1.5 text-xs",
            tip.above ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
          style={{ left: tip.x }}
        >
          <p className="line-clamp-2 font-medium">{says(tip.bar, now)[0]}</p>
          <p className="text-muted-foreground">{says(tip.bar, now)[1]}</p>
        </div>
      )}
    </div>
  );
}

export const summaryOf = ({ bars, machines }: BandData, hours = 24) =>
  `Last ${hours} hours: ${plural(bars.length, "run")} on ${plural(machines.length, "machine")}, ${bars.filter((b) => b.outcome === "failed").length} failed`;

const waits =
  "bg-[repeating-linear-gradient(135deg,var(--brand)_0_3px,color-mix(in_srgb,var(--brand)_30%,var(--sky))_3px_6px)]";
const offline = "bg-destructive/30";
/** `outages`: a machine was offline in this picture. */
export const BandKey = ({ outages = false }: { outages?: boolean | undefined }) => (
  <ul aria-label="Colors" className="flex flex-wrap gap-x-3.5 text-xs text-muted-foreground">
    {[
      ["bg-ring", "Running"],
      [waits, "Waits for a person"],
      ["bg-merged", "Merged"],
      ["bg-bar-done", "Finished"],
      ["bg-destructive", "Failed"],
      ...(outages ? [[offline, "Machine offline"]] : []),
    ].map(([look, name]) => (
      <li key={name} className="flex items-center gap-1.5">
        <span data-bar className={cn("h-2 w-3.5 rounded-[2px]", look)} aria-hidden />
        {name}
      </li>
    ))}
  </ul>
);

/** The height of a lane on Work. */
const LANE = 25;
/** The busiest machines of the last day, above the work. */
export function WorkBand({ data }: { data: BandData }) {
  const { can } = useMe();
  const shown = useMemo(() => lately(data), [data]);
  const lanes = useMemo(() => {
    const byMachine = Map.groupBy(data.bars, (b) => b.machineId);
    return data.machines
      .map(({ id, name }) => ({ id, name, bars: byMachine.get(id) ?? [] }))
      .toSorted((a, b) => b.bars.length - a.bars.length)
      .slice(0, MOST_LANES)
      .toSorted((a, b) => a.name.localeCompare(b.name));
  }, [data]);
  const others = data.machines.length - lanes.length;
  return (
    <div className="flex">
      <p className="sr-only">{summaryOf(data)}</p>
      <div className="w-24 shrink-0">
        {lanes.map((l) => (
          <p
            key={l.id}
            aria-hidden
            className="flex items-center pr-3 text-xs text-muted-foreground"
            style={{ height: LANE }}
          >
            <span className="truncate">{l.name}</span>
          </p>
        ))}
        {others > 0 && can("readFleet") && (
          <Link to="/machines" className="text-xs leading-5 text-muted-foreground underline">
            {others} more<span className="sr-only"> machines</span>
          </Link>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <Lanes
          data={shown}
          lanes={lanes}
          height={LANE * lanes.length}
          label="Runs of the last 24 hours"
        />
      </div>
    </div>
  );
}
