import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// The runs of a default branch as GitHub Actions and GitLab CI answer about them:
// https://docs.github.com/en/rest/actions/workflow-runs and https://docs.gitlab.com/api/pipelines/.

export type CiJob = {
  name: string;
  result: "failed" | "passed";
  /** The host's own reason: a conclusion on GitHub, a failure_reason on GitLab. */
  reason?: string;
  test?: string;
};
export type CiRun = {
  id: number;
  head: string;
  /** Each time it ran. The last may still run. */
  tries: (CiJob[] | "running" | "canceled")[];
  workflow?: number;
  at?: string;
};

export async function openCi(kind: "github" | "gitlab") {
  const state = {
    runs: [] as CiRun[],
    /** Runs somebody had run again through the API. */
    reruns: [] as number[],
    /** The text of the workflow, null where it cannot be read, and what started its runs. */
    workflow: "jobs:\n  unit:\n    script: make test\n" as string | null,
    event: "push",
    /** What the host does with that call. `lost`: it obeys and the answer never arrives. */
    onRerun: "ok" as "ok" | "lost" | "down" | "forbidden" | "ignored",
  };
  /**
   * GitLab makes the new jobs at once and starts them a moment later. The pipeline stays as it was
   * until then: here until somebody read its jobs.
   */
  const late = new Map<number, unknown>();
  const jobId = (run: CiRun, n: number, i: number) => run.id * 100 + n * 10 + i;
  const last = (run: CiRun) => run.tries.at(-1)!;
  const red = (jobs: CiJob[]) => jobs.some((j) => j.result === "failed");
  const log = (id: number) => {
    const run = state.runs.find((r) => r.id === Math.floor(id / 100));
    const n = Math.floor((id % 100) / 10);
    return `run ${run?.id} try ${n + 1}: expected 42`;
  };
  function github(path: string): unknown {
    if (path === "/actions/runs")
      return {
        workflow_runs: state.runs.map((r) => {
          const now = last(r);
          return {
            id: r.id,
            name: "CI",
            workflow_id: r.workflow ?? 1,
            run_attempt: r.tries.length,
            head_branch: "main",
            head_sha: r.head,
            html_url: `${baseUrl}/runs/${r.id}`,
            event: state.event,
            created_at: r.at ?? "2026-01-02T00:00:00Z",
            status: now === "running" ? "in_progress" : "completed",
            conclusion:
              now === "running"
                ? null
                : now === "canceled"
                  ? "cancelled"
                  : red(now)
                    ? "failure"
                    : "success",
            head_repository: { full_name: "acme/demo" },
          };
        }),
      };
    if (path === "/contents/.github/workflows/ci.yml")
      return state.workflow && { content: Buffer.from(state.workflow).toString("base64") };
    if (/^\/actions\/runs\/\d+$/.test(path))
      return { event: state.event, path: ".github/workflows/ci.yml", referenced_workflows: [] };
    const [, id, n] = path.match(/^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/) ?? [];
    if (id) {
      const run = state.runs.find((r) => r.id === Number(id))!;
      const jobs = run.tries[Number(n) - 1]!;
      return {
        jobs: (Array.isArray(jobs) ? jobs : []).map((j, i) => ({
          id: jobId(run, Number(n) - 1, i),
          name: j.name,
          conclusion: j.result === "passed" ? "success" : (j.reason ?? "failure"),
          html_url: `${baseUrl}/jobs/${i}`,
        })),
      };
    }
    const check = path.match(/^\/check-runs\/(\d+)\/annotations$/)?.[1];
    if (check) {
      const run = state.runs.find((r) => r.id === Math.floor(Number(check) / 100))!;
      const jobs = run.tries[Math.floor((Number(check) % 100) / 10)] as CiJob[];
      const { test } = jobs[Number(check) % 10]!;
      return test
        ? [
            {
              path: "a.test.ts",
              start_line: 3,
              message: "expected 42",
              title: test,
              annotation_level: "failure",
            },
          ]
        : [];
    }
    return null;
  }
  function gitlab(path: string, query: URLSearchParams): unknown {
    if (path === "/pipelines") return state.runs.map((run) => late.get(run.id) ?? pipeline(run));
    if (path === "/ci/lint") return state.workflow && { merged_yaml: state.workflow };
    if (/^\/pipelines\/\d+$/.test(path)) return { source: state.event };
    const [, id, what] = path.match(/^\/pipelines\/(\d+)\/(jobs|bridges|test_report)$/) ?? [];
    const run = state.runs.find((r) => r.id === Number(id));
    if (!run) return path.endsWith("/statuses") ? [] : null;
    const tries = run.tries.map((jobs, n) =>
      (Array.isArray(jobs) ? jobs : []).map((j, i) => ({ ...j, id: jobId(run, n, i) })),
    );
    if (what === "jobs") {
      late.delete(run.id);
      return (
        query.has("include_retried")
          ? tries.flat()
          : last(run) === "running"
            ? [{ id: jobId(run, tries.length - 1, 0), name: "unit", result: "pending", reason: "" }]
            : tries.at(-1)!
      ).map((j) => ({
        id: j.id,
        name: j.name,
        status: j.result === "passed" ? "success" : j.result === "pending" ? "pending" : "failed",
        failure_reason: j.result === "failed" ? (j.reason ?? "script_failure") : null,
        web_url: `${baseUrl}/jobs/${j.id}`,
      }));
    }
    if (what === "test_report")
      return {
        test_suites: tries.at(-1)!.map((j) => ({
          name: j.name,
          test_cases: j.test ? [{ status: "failed", name: j.test, classname: null }] : [],
        })),
      };
    return [];
  }
  const pipeline = (r: CiRun) => {
    const now = last(r);
    return {
      id: r.id,
      ref: "main",
      sha: r.head,
      web_url: `${baseUrl}/runs/${r.id}`,
      status: typeof now === "string" ? now : red(now) ? "failed" : "success",
      created_at: r.at ?? "2026-01-02T00:00:00Z",
      updated_at: new Date(Date.UTC(2026, 0, 2) + r.tries.length * 1000).toISOString(),
    };
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url!, "http://host");
    if (url.pathname.endsWith("/info/refs")) {
      const sha = "a".repeat(40);
      res.setHeader("Content-Type", "application/x-git-upload-pack-advertisement");
      return res.end(
        `001e# service=git-upload-pack\n0000${sha} HEAD\0multi_ack symref=HEAD:refs/heads/main\n${sha} refs/heads/main\n0000`,
      );
    }
    const path = url.pathname.replace(
      /^\/api\/(?:v3\/repos\/acme\/demo|v4\/projects\/acme%2Fdemo|v3)/,
      "",
    );
    const reply = (data: unknown, status = data === null ? 404 : 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data ?? {}));
    };
    const text = path.match(/\/jobs\/(\d+)\/(?:logs|trace)$/)?.[1];
    if (text) return res.end(log(Number(text)));
    const again = path.match(/\/(\d+)\/(?:rerun-failed-jobs|retry)$/)?.[1];
    if (again) {
      const run = state.runs.find((r) => r.id === Number(again))!;
      if (state.onRerun === "down") return reply({}, 502);
      if (state.onRerun === "forbidden") return reply({}, 403);
      state.reruns.push(run.id);
      const before = pipeline(run);
      if (state.onRerun !== "ignored") run.tries.push("running");
      if (state.onRerun === "lost") return res.destroy();
      late.set(run.id, before);
      return reply(kind === "github" ? {} : before, 201);
    }
    return reply(kind === "github" ? github(path) : gitlab(path, url.searchParams));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    baseUrl,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
