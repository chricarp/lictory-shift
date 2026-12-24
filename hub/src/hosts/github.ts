import { sign } from "node:crypto";
import { z } from "zod";
import { ShiftError } from "../domain/core.ts";
import {
  client,
  encode,
  excerpt,
  HostError,
  invalidResponse,
  link,
  optionalLink,
  optionalDetail,
  redact,
  sha,
  type Client,
} from "./http.ts";
import {
  actsOutside,
  combineChecks,
  latestChecks,
  comparison,
  isOurs,
  marker,
  mentions,
  oneComment,
  people,
  FAILURES,
  type Failed,
  type Glance,
  type Host,
  type Proof,
  type Run,
} from "./port.ts";

export const githubApi = (base: string) =>
  base === "https://github.com" ? "https://api.github.com" : base + "/api/v3";
export const githubClient = (base: string, bearer?: string) =>
  client(githubApi(base), {
    Accept: "application/vnd.github+json",
    ...(bearer && { Authorization: "Bearer " + bearer }),
  });
export function manifestForm(
  baseUrl: string,
  hubUrl: string,
  webhookUrl: string,
  input: { name: string; organization?: string },
  state: string,
) {
  const hub = new URL(hubUrl);
  const hooks =
    hub.protocol === "https:" &&
    hub.hostname.includes(".") &&
    !/(^127\.|^10\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^169\.254\.|\.(?:local|test|localhost|internal|invalid)$)/i.test(
      hub.hostname,
    );
  const action =
    baseUrl +
    (input.organization ? "/organizations/" + input.organization : "") +
    "/settings/apps/new?state=" +
    state;
  return {
    action,
    manifest: {
      name: input.name,
      url: hubUrl,
      public: false,
      ...(hooks && { hook_attributes: { url: webhookUrl, active: true } }),
      redirect_url: hubUrl + "/api/v1/connections/github/callback",
      setup_url: hubUrl + "/api/v1/connections/github/installed",
      default_permissions: permissions,
      default_events: hooks
        ? [
            "issue_comment",
            "pull_request_review_comment",
            "pull_request",
            "pull_request_review",
            "check_run",
            "workflow_run",
            "status",
            "issues",
            "push",
          ]
        : [],
    },
  };
}

export async function verifyInstallation(
  base: string,
  appId: string,
  key: string,
  installationId: string,
) {
  await appClient(base, appId, key).api(
    "/app/installations/" + installationId,
    z.object({ id: z.literal(Number(installationId)) }),
  );
}

export async function exchangeManifest(base: string, code: string) {
  const app = await githubClient(base).api(
    "/app-manifests/" + encode(code) + "/conversions",
    z.object({
      id: z.number().int(),
      pem: z.string().min(1),
      webhook_secret: z.string().min(16).nullish(),
      slug: z.string().regex(/^[\w-]+$/),
    }),
    "POST",
  );
  return {
    slug: app.slug,
    appId: String(app.id),
    privateKey: app.pem,
    webhookSecret: app.webhook_secret,
    installUrl: base + "/apps/" + app.slug + "/installations/new?state=",
  };
}
export function appClient(base: string, appId: string, key: string) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims =
    part({ alg: "RS256", typ: "JWT" }) + "." + part({ iat: now - 60, exp: now + 540, iss: appId });
  try {
    return githubClient(
      base,
      claims + "." + sign("RSA-SHA256", Buffer.from(claims), key).toString("base64url"),
    );
  } catch {
    throw new ShiftError("invalid", "Check the GitHub App private key. Use the complete PEM file.");
  }
}
export const permissions = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "read",
  statuses: "write",
  /** Write, to run a failed run again. */
  actions: "write",
};
export async function installationToken(
  app: Client,
  id: string,
  repository: string | null,
  permissions: Record<string, string>,
) {
  const path = "/app/installations/" + id;
  if (repository) {
    const { account } = await app.api(path, z.object({ account: z.object({ login: z.string() }) }));
    if (account.login.toLowerCase() !== repository.split("/")[0]!.toLowerCase())
      throw new ShiftError("invalid", "Select the installation that owns this repository.");
  }
  const token = await app.api(
    path + "/access_tokens",
    z.object({ token: z.string().min(1), expires_at: z.iso.datetime() }),
    "POST",
    {
      ...(repository && { repositories: [repository.split("/")[1]] }),
      permissions,
    },
  );
  if (Date.parse(token.expires_at) <= Date.now()) throw invalidResponse();
  return { username: "x-access-token", password: token.token, expiresAt: token.expires_at };
}
export async function githubRepositories({ pages }: Client, app: boolean) {
  const schema = z.array(
    z.object({
      full_name: z.string(),
      clone_url: link,
      default_branch: z.string(),
      permissions: z.object({ push: z.boolean() }).optional().catch(undefined),
    }),
  );
  const rows = app
    ? await pages(
        "/installation/repositories",
        z.object({ repositories: schema }).transform((x) => x.repositories),
      )
    : await pages("/user/repos", schema);
  return rows.map((r) => ({
    fullName: r.full_name,
    cloneUrl: r.clone_url,
    defaultBranch: r.default_branch,
    canPush: r.permissions?.push ?? true,
  }));
}
const identity = z.object({
  number: z.int().positive(),
  state: z.enum(["open", "closed"]),
  head: z.object({ ref: z.string(), sha, repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), sha: sha.optional() }),
});
const user = z.object({ id: z.int().optional(), login: z.string().min(1), type: z.string() });
const GLANCE =
  "{number state isDraft updatedAt headRefOid baseRefName baseRefOid mergeable mergeStateStatus reviewDecision commits(last:1){nodes{commit{statusCheckRollup{state contexts{checkRunCountsByState{state count}statusContextCountsByState{state count}}}}}}}";
const counts = z.array(z.object({ state: z.string(), count: z.int() })).nullable();
const glanced = z.object({
  number: z.int().positive(),
  state: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  headRefOid: sha,
  baseRefName: z.string(),
  baseRefOid: sha,
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string().nullable(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          statusCheckRollup: z
            .object({
              state: z.string(),
              contexts: z.object({
                checkRunCountsByState: counts,
                statusContextCountsByState: counts,
              }),
            })
            .nullable(),
        }),
      }),
    ),
  }),
});
const RUNNING = ["EXPECTED", "IN_PROGRESS", "PENDING", "QUEUED", "REQUESTED", "WAITING"];
const RED = ["ACTION_REQUIRED", "ERROR", "FAILURE", "STARTUP_FAILURE", "TIMED_OUT"];
const glanceOf = (p: z.infer<typeof glanced>): Glance => {
  const { number, baseRefOid, mergeable, mergeStateStatus, commits, ...rest } = p;
  // Only a conflict matters to all. The rest of it changes with each push to the base branch.
  const conflict = mergeable === "CONFLICTING";
  const rollup = commits.nodes[0]?.commit.statusCheckRollup;
  const checks = rollup?.state ?? "";
  // Twenty checks end one after the other. Only a red one and the end are worth a close look.
  const { checkRunCountsByState: runs, statusContextCountsByState: statuses } =
    rollup?.contexts ?? {};
  const all = [...(runs ?? []), ...(statuses ?? [])].filter((c) => c.count);
  const running = all.some((c) => RUNNING.includes(c.state));
  const settled = running ? ["running", all.filter((c) => RED.includes(c.state))] : [checks, all];
  return {
    number,
    mark: JSON.stringify([rest, conflict, settled]),
    base: JSON.stringify([baseRefOid, mergeable, mergeStateStatus, all]),
    broken:
      conflict || ["FAILURE", "ERROR"].includes(checks) || p.reviewDecision === "CHANGES_REQUESTED",
  };
};
/** Conclusions that say the host, not a step, ended it. */
const OUTSIDE = ["startup_failure", "timed_out"];
const checkName = z.string().min(1).max(500);
export function github({ api, pages, log }: Client, repo: string, slug?: string): Host {
  const path = "/repos/" + repo;
  const pulls = path + "/pulls";
  const ours = (pr: z.infer<typeof identity>) =>
    pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase();
  const same = (pr: z.infer<typeof identity>, branch: string, base: string | null) =>
    ours(pr) && pr.head.ref === branch && (base === null || pr.base.ref === base);
  let changed: number | undefined;
  let nodeId: string | undefined, ownStatus: string | undefined;
  async function queue() {
    if (!nodeId) return null;
    const result = await api(
      "/../graphql",
      z.object({
        data: z.object({
          node: z.object({ isInMergeQueue: z.boolean(), isMergeQueueEnabled: z.boolean() }),
        }),
      }),
      "POST",
      {
        query:
          "query($id:ID!){node(id:$id){... on PullRequest{isInMergeQueue isMergeQueueEnabled}}}",
        variables: { id: nodeId },
      },
    );
    return result.data.node;
  }
  const events = (n: number) =>
    pages(
      path + "/issues/" + n + "/events",
      z.array(
        z.object({
          event: z.string(),
          actor: user.nullish(),
          label: z.object({ name: z.string() }).nullish(),
          created_at: z.iso.datetime(),
        }),
      ),
    );
  /** What a check says about its failure. One of Actions has the number of its job, and a log. */
  const jobOutput = async (id: number, job: number | string | null = id) => {
    const notes = await optionalDetail(() =>
      pages(
        path + "/check-runs/" + id + "/annotations",
        z.array(
          z.object({
            path: z.string(),
            start_line: z.int(),
            message: z.string(),
            title: z.string().nullish(),
            annotation_level: z.string().nullish(),
          }),
        ),
      ),
    );
    const trace = job
      ? await optionalDetail(() => log(path + "/actions/jobs/" + job + "/logs"))
      : null;
    const error = trace?.match(/(?:Process completed with exit code|##\[error\])[^\n]*/i);
    const end = error ? trace!.slice(0, error.index! + error[0].length) : trace;
    return {
      /** Test reporters put the name of the test here. */
      titles: [
        ...new Set(
          notes?.flatMap((a) =>
            a.title && a.annotation_level === "failure" ? [redact(a.title).slice(0, 200)] : [],
          ),
        ),
      ],
      text:
        [
          notes
            ?.map((a) => redact(a.path + ":" + a.start_line + " " + a.message))
            .join("\n")
            .slice(0, 3000),
          end?.slice(-5000),
        ]
          .filter(Boolean)
          .join("\n") || null,
    };
  };
  return {
    async findOrCreate(branch, base, title, body, head, replaceClosed = false) {
      const params = new URLSearchParams({
        state: "all",
        head: repo.split("/")[0] + ":" + branch,
        base,
      });
      const find = async () =>
        (await pages(pulls + "?" + params, z.array(identity))).find(
          (p) =>
            same(p, branch, base) &&
            (p.state === "open" || (!replaceClosed && p.head.sha === head)),
        );
      const existing = await find();
      if (existing) return existing.number;
      try {
        return (
          await api(pulls, z.object({ number: z.int().positive() }), "POST", {
            title,
            body,
            head: branch,
            base,
          })
        ).number;
      } catch (e) {
        if (e instanceof HostError && e.status === 422) {
          const prior = await find();
          if (prior) return prior.number;
        }
        throw e;
      }
    },
    async read(number, branch, base) {
      const p = await api(
        pulls + "/" + number,
        identity.extend({
          html_url: link,
          merged: z.boolean(),
          merge_commit_sha: sha.nullable(),
          draft: z.boolean(),
          changed_files: z.int().nonnegative(),
          node_id: z.string().optional(),
          mergeable: z.boolean().nullish(),
          mergeable_state: z.string().optional(),
        }),
      );
      if (!same(p, branch, base) || number !== p.number || (p.merged && !p.merge_commit_sha))
        throw invalidResponse();
      changed = p.changed_files;
      nodeId = p.node_id;
      return {
        number,
        url: p.html_url,
        headSha: p.head.sha,
        state: p.merged ? "merged" : p.state,
        mergedSha: p.merged ? p.merge_commit_sha : null,
        draft: p.draft,
        base: p.base.ref,
        ...(p.base.sha && { baseSha: p.base.sha }),
        ...(p.mergeable === false || p.mergeable_state === "dirty"
          ? { update: "conflict" as const }
          : p.mergeable_state === "behind"
            ? { update: "behind" as const }
            : p.mergeable === null
              ? { update: "checking" as const }
              : {}),
      };
    },
    async theirs(number) {
      const p = await api(
        pulls + "/" + number,
        identity.extend({ title: z.string(), body: z.string().nullable() }),
      );
      return {
        title: p.title,
        body: p.body ?? "",
        branch: p.head.ref,
        base: p.base.ref,
        open: p.state === "open",
        fork: !ours(p),
      };
    },
    async authors(number) {
      const pr = pulls + "/" + number;
      const { user: opened } = await api(pr, z.object({ user: user.nullable() }));
      const id = z.object({ id: z.int().optional() }).nullish();
      const email = z.object({ email: z.string().nullish() }).nullish();
      const commits = await pages(
        pr + "/commits",
        z.array(
          z.object({
            author: id,
            committer: id,
            commit: z.object({ author: email, committer: email }),
          }),
        ),
      );
      return people(
        [opened?.id ?? "unknown", ...commits.flatMap((c) => [c.author?.id, c.committer?.id])],
        commits.flatMap((c) => [
          c.author?.id ? null : c.commit.author?.email || "unknown",
          c.committer?.id ? null : c.commit.committer?.email || "unknown",
        ]),
      );
    },
    async head(branch) {
      const at = path + "/git/ref/heads/" + branch.split("/").map(encode).join("/");
      return (await api(at, z.object({ object: z.object({ sha }) }))).object.sha;
    },
    async runs(branch) {
      // Only trusted branch runs. A fork can give its pull request the same branch name.
      const { workflow_runs } = await api(
        path + "/actions/runs?branch=" + encode(branch) + "&per_page=100",
        z.object({
          workflow_runs: z.array(
            z.object({
              id: z.int().positive(),
              name: z.string().nullish(),
              workflow_id: z.int().positive(),
              run_attempt: z.int().positive(),
              head_branch: z.string().nullable(),
              head_sha: sha,
              html_url: link,
              event: z.string(),
              status: z.string(),
              conclusion: z.string().nullable(),
              created_at: z.iso.datetime(),
              head_repository: z.object({ full_name: z.string() }).nullable(),
            }),
          ),
        }),
      );
      return workflow_runs
        .toSorted((a, b) => b.id - a.id)
        .flatMap((r): Run[] => {
          const said = r.conclusion ?? "";
          const state =
            r.status !== "completed"
              ? "running"
              : said === "success"
                ? "passed"
                : said === "cancelled"
                  ? "canceled"
                  : said === "failure" || OUTSIDE.includes(said)
                    ? "failed"
                    : null;
          if (
            !state ||
            r.head_branch !== branch ||
            r.head_repository?.full_name.toLowerCase() !== repo.toLowerCase() ||
            !["push", "schedule", "workflow_dispatch"].includes(r.event)
          )
            return [];
          return [
            {
              workflow: String(r.workflow_id),
              name: r.name || "Workflow",
              id: r.id,
              revision: r.run_attempt,
              head: r.head_sha,
              url: r.html_url,
              at: r.created_at,
              state,
              reran: r.run_attempt > 1,
              ...(OUTSIDE.includes(said) && { outside: said }),
            },
          ];
        });
    },
    async failures(run) {
      const at = path + "/actions/runs/" + run.id;
      const attempt = async (n: number) =>
        (
          await pages(
            at + "/attempts/" + n + "/jobs",
            z
              .object({
                jobs: z.array(
                  z.object({
                    id: z.int().positive(),
                    name: checkName,
                    conclusion: z.string().nullable(),
                    html_url: optionalLink,
                  }),
                ),
              })
              .transform((x) => x.jobs),
          )
        ).filter((j) => j.conclusion === "failure" || OUTSIDE.includes(j.conclusion ?? ""));
      const outside = (j: { conclusion: string | null }) => j.conclusion !== "failure";
      const jobs = (await attempt(run.revision)).toSorted((a, b) => +outside(a) - +outside(b));
      const before =
        run.revision > 1 ? ((await optionalDetail(() => attempt(run.revision - 1))) ?? []) : [];
      const failed: Failed[] = [];
      for (const j of jobs.slice(0, FAILURES)) {
        const { text, titles } = await jobOutput(j.id);
        const prior = before.find((b) => b.name === j.name);
        failed.push({
          name: j.name,
          url: j.html_url ?? null,
          outside: outside(j) ? j.conclusion : null,
          tests: titles,
          detail: text,
          earlier: prior ? ((await jobOutput(prior.id)).text ?? "It failed.") : null,
        });
      }
      return failed.length || !run.outside
        ? failed
        : [
            {
              name: run.name,
              url: run.url,
              outside: run.outside,
              tests: [],
              detail: null,
              earlier: null,
            },
          ];
    },
    async repeatable(run) {
      const workflow = z.object({ path: z.string(), sha: sha.optional() });
      const r = await optionalDetail(() =>
        api(
          path + "/actions/runs/" + run.id,
          z.object({
            event: z.string(),
            path: z.string(),
            referenced_workflows: z.array(workflow).nullish(),
          }),
        ),
      );
      if (!r || !["push", "schedule"].includes(r.event)) return false;
      const used = [{ path: r.path, sha: run.head }, ...(r.referenced_workflows ?? [])];
      for (const w of used) {
        const [, of, file] = w.path.match(/^(?:([^/.][^/]*\/[^/]+)\/)?(\.github\/[^@]+)/) ?? [];
        const found =
          file &&
          (await optionalDetail(() =>
            api(
              `/repos/${of ?? repo}/contents/${file.split("/").map(encode).join("/")}` +
                (w.sha ? "?ref=" + w.sha : ""),
              z.object({ content: z.string() }),
            ),
          ));
        if (!found || actsOutside(Buffer.from(found.content, "base64").toString())) return false;
      }
      return true;
    },
    async rerun(run) {
      await api(path + "/actions/runs/" + run.id + "/rerun-failed-jobs", z.unknown(), "POST");
    },
    async checks(head) {
      const url = path + "/commits/" + head;
      const runs = await pages(
        url + "/check-runs?filter=latest",
        z
          .object({
            check_runs: z.array(
              z.object({
                id: z.int().positive().optional(),
                check_suite: z.object({ id: z.int().positive() }).nullish(),
                app: z.object({ slug: z.string().nullish() }).nullish(),
                name: checkName,
                head_sha: sha,
                status: z.string(),
                conclusion: z.string().nullable(),
                html_url: optionalLink,
                details_url: optionalLink,
                output: z
                  .object({ summary: z.string().nullish(), text: z.string().nullish() })
                  .nullish(),
              }),
            ),
          })
          .transform((x) => x.check_runs),
      );
      const checks: Proof[] = [];
      if (runs.some((r) => r.head_sha !== head)) throw invalidResponse();
      const latest = await latestChecks(
        runs,
        (r) => (r.status === "completed" ? (r.conclusion ?? "failure") : "pending"),
        async (jobs) => {
          const found = new Map<number, { workflow: string; run: number }>();
          if (!jobs.some((r) => r.check_suite)) return found;
          const workflows = await optionalDetail(() =>
            pages(
              path + "/actions/runs?head_sha=" + head,
              z
                .object({
                  workflow_runs: z.array(
                    z.object({
                      id: z.int(),
                      workflow_id: z.int(),
                      check_suite_id: z.int().nullish(),
                      head_sha: sha,
                    }),
                  ),
                })
                .transform((x) => x.workflow_runs),
            ),
          );
          const suites = new Map(
            workflows?.filter((w) => w.head_sha === head).map((w) => [w.check_suite_id, w]),
          );
          for (const job of jobs) {
            const w = job.check_suite && suites.get(job.check_suite.id);
            if (w) found.set(job.id!, { workflow: String(w.workflow_id), run: w.id });
          }
          return found;
        },
      );
      for (const r of latest) {
        let detail = excerpt(r.output?.summary || r.output?.text);
        if (
          r.id &&
          r.status === "completed" &&
          ["failure", "timed_out", "action_required"].includes(r.conclusion ?? "")
        ) {
          const jobId = r.details_url?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
          const { text } = await jobOutput(
            r.id,
            jobId || r.app?.slug === "github-actions" ? (jobId ?? r.id) : null,
          );
          detail = [detail, text].filter(Boolean).join("\n") || null;
        }
        checks.push({
          kind: "check",
          name: r.name,
          conclusion:
            r.status !== "completed"
              ? "pending"
              : r.conclusion === "success"
                ? "success"
                : ["neutral", "skipped", "cancelled", "canceled", "stale", "superseded"].includes(
                      r.conclusion ?? "",
                    )
                  ? "neutral"
                  : "failure",
          url: r.html_url ?? r.details_url ?? null,
          detail,
        });
      }
      const statuses = await pages(
        url + "/statuses",
        z.array(
          z.object({
            context: checkName,
            state: z.string(),
            target_url: optionalLink,
            description: z.string().nullish(),
            sha,
          }),
        ),
      );
      const seen = new Set<string>();
      for (const s of statuses) {
        if (s.sha !== head) throw invalidResponse();
        if (seen.has(s.context)) continue;
        seen.add(s.context);
        if (s.context === "Lictory Shift") {
          ownStatus = s.state;
          continue;
        }
        checks.push({
          kind: "check",
          name: s.context,
          conclusion:
            s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure",
          url: s.target_url ?? null,
          detail: excerpt(s.description),
        });
      }
      return combineChecks(checks);
    },
    async reviews(number, head, theirs = false) {
      const reviews = await pages(
        pulls + "/" + number + "/reviews",
        z.array(
          z.object({
            id: z.int().positive().optional(),
            user: user.nullable(),
            state: z.string(),
            commit_id: sha.nullable(),
            body: z.string().nullish(),
            html_url: optionalLink,
          }),
        ),
      );
      const pr = pulls + "/" + number;
      const inline = await pages(
        pr + "/comments",
        z.array(
          z.object({
            id: z.int(),
            in_reply_to_id: z.int().optional(),
            pull_request_review_id: z.int().nullish(),
            path: z.string(),
            line: z.int().nullish(),
            original_line: z.int().nullish(),
            diff_hunk: z.string(),
            body: z.string(),
            user: user.nullable(),
            html_url: optionalLink,
          }),
        ),
      );
      const unresolved = new Set<number>();
      if (inline.length) {
        // REST gives us all replies and the diff hunk, GraphQL the resolution of the thread.
        const [owner, name] = repo.split("/");
        let cursor: string | null = null;
        for (let page = 0; page < 100; page++) {
          const schema = z.object({
            data: z.object({
              repository: z.object({
                pullRequest: z.object({
                  reviewThreads: z.object({
                    nodes: z.array(
                      z.object({
                        isResolved: z.boolean(),
                        comments: z.object({ nodes: z.array(z.object({ databaseId: z.int() })) }),
                      }),
                    ),
                    pageInfo: z.object({
                      hasNextPage: z.boolean(),
                      endCursor: z.string().nullable(),
                    }),
                  }),
                }),
              }),
            }),
            errors: z.never().optional(),
          });
          const response: z.infer<typeof schema> = await api("/../graphql", schema, "POST", {
            query:
              "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){nodes{isResolved comments(first:1){nodes{databaseId}}} pageInfo{hasNextPage endCursor}}}}}",
            variables: { owner, name, number, cursor },
          });
          const threads = response.data.repository.pullRequest.reviewThreads;
          for (const row of threads.nodes)
            if (!row.isResolved && row.comments.nodes[0])
              unresolved.add(row.comments.nodes[0].databaseId);
          if (!threads.pageInfo.hasNextPage) break;
          cursor = threads.pageInfo.endCursor;
          if (!cursor || page === 99) throw invalidResponse();
        }
      }
      const comments = await pages(
        path + "/issues/" + number + "/comments",
        z.array(
          z.object({
            id: z.int(),
            user: user.nullable(),
            body: z.string(),
            html_url: optionalLink,
          }),
        ),
      );
      const writers = new Map<string, boolean>();
      const allowed = async (u: z.infer<typeof user> | null) => {
        if (u?.type !== "User") return false;
        if (!writers.has(u.login)) writers.set(u.login, await this.canWrite(u.login));
        return writers.get(u.login)!;
      };
      const proof: Proof[] = [];
      const latest = new Map<string, (typeof reviews)[number]>();
      for (const r of reviews) {
        if (!r.user || r.state === "PENDING") continue;
        if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state))
          latest.set(r.user.login, r);
        if (r.state === "COMMENTED" && r.body && (await allowed(r.user))) {
          const id = "review:" + r.id;
          proof.push({
            kind: "review",
            name: r.user.login + " · " + id,
            conclusion: "neutral",
            detail: excerpt(r.body),
            url: r.html_url ?? null,
            ...(r.id &&
              r.commit_id === head &&
              (!theirs || mentions(r.body, slug)) && { feedbackId: id }),
          });
        }
      }
      for (const [name, r] of latest) {
        const current = r.commit_id === head;
        const objects = r.state === "CHANGES_REQUESTED";
        const counts = await allowed(r.user);
        if (!counts || r.state === "DISMISSED" || (!objects && !current)) continue;
        proof.push({
          kind: "review",
          name,
          conclusion: objects ? (current ? "failure" : "pending") : "success",
          detail: excerpt(r.body),
          url: r.html_url ?? null,
          ...(r.user?.id && { accountId: String(r.user.id) }),
        });
      }
      const objections = new Set(
        reviews.flatMap((r) =>
          r.state === "CHANGES_REQUESTED" && r.user && latest.get(r.user.login)?.state === r.state
            ? r.id
            : [],
        ),
      );
      for (const c of inline) {
        if (!unresolved.has(c.in_reply_to_id ?? c.id) || !(await allowed(c.user))) continue;
        const id = "thread:" + c.id;
        proof.push({
          kind: "review",
          name: c.user!.login + " · " + id,
          conclusion: "neutral",
          url: c.html_url ?? null,
          ...((!theirs ||
            mentions(c.body, slug) ||
            objections.has(c.pull_request_review_id ?? 0)) && {
            feedbackId: id,
          }),
          detail: redact(
            c.path +
              ":" +
              (c.line ?? c.original_line ?? "?") +
              "\n" +
              c.diff_hunk.slice(-1000) +
              "\n" +
              c.body.slice(0, 2000),
          ),
        });
      }
      for (const c of comments)
        if (mentions(c.body, slug) && !isOurs(c.body) && (await allowed(c.user))) {
          const id = "comment:" + c.id;
          proof.push({
            kind: "review",
            name: c.user!.login + " · " + id,
            conclusion: "neutral",
            url: c.html_url ?? null,
            detail: excerpt(c.body),
            feedbackId: id,
          });
        }
      return proof;
    },
    async compare(number, _head, review) {
      const rows = await pages(
        pulls + "/" + number + "/files",
        z.array(
          z.object({
            filename: z.string(),
            previous_filename: z.string().optional(),
            patch: z.string().optional(),
          }),
        ),
      );
      if (rows.length !== changed) throw invalidResponse();
      return comparison(
        rows.flatMap((r) =>
          r.previous_filename ? [r.previous_filename, r.filename] : [r.filename],
        ),
        rows.map((r) => (r.patch ? JSON.stringify([r.filename, r.patch]) : null)),
        review,
      );
    },
    async status(head, passed, url) {
      const state = passed ? "success" : "failure";
      if (ownStatus !== state)
        await api(path + "/statuses/" + head, z.unknown(), "POST", {
          context: "Lictory Shift",
          state,
          target_url: url,
        });
    },
    async inQueue() {
      return (await queue())?.isInMergeQueue ?? false;
    },
    async merge(number, head, method) {
      // The base can have a queue through classic branch protection or a ruleset.
      const state = await optionalDetail(queue);
      if (state?.isInMergeQueue) return "queued";
      if (state?.isMergeQueueEnabled) {
        const result = await api(
          "/../graphql",
          z.object({
            data: z
              .object({
                enqueuePullRequest: z.object({ mergeQueueEntry: z.object({ id: z.string() }) }),
              })
              .nullish(),
          }),
          "POST",
          {
            query:
              "mutation($id:ID!,$sha:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$sha}){mergeQueueEntry{id}}}",
            variables: { id: nodeId, sha: head },
          },
        );
        if (!result.data?.enqueuePullRequest.mergeQueueEntry.id) throw new HostError(405);
        return "queued";
      }
      const result = await api(
        pulls + "/" + number + "/merge",
        z.object({ merged: z.boolean() }),
        "PUT",
        { sha: head, merge_method: method },
      );
      if (!result.merged) throw new HostError(405);
    },
    // Here every pull request is also an issue.
    async openLabels({ number }) {
      const row = await api(
        path + "/issues/" + number,
        z.object({
          state: z.enum(["open", "closed"]),
          labels: z.array(z.object({ name: z.string() })),
        }),
      );
      return row.state === "open" ? row.labels.map((l) => l.name) : [];
    },
    async glance(of) {
      const [owner, name] = repo.split("/");
      const ask = async <T>(
        signature: string,
        body: string,
        variables: object,
        shape: z.ZodType<T>,
      ) =>
        (
          await api(
            "/../graphql",
            z.object({
              data: z.object({ repository: shape }),
              errors: z.never().optional(),
            }),
            "POST",
            {
              query: `query($owner:String!,$name:String!${signature}){repository(owner:$owner,name:$name){${body}}}`,
              variables: { owner, name, ...variables },
            },
          )
        ).data.repository;
      const found: Glance[] = [];
      if ("numbers" in of) {
        for (let i = 0; i < of.numbers.length; i += 50) {
          const some = of.numbers.slice(i, i + 50);
          const rows = await ask(
            "",
            some.map((n) => `p${n}:pullRequest(number:${n})${GLANCE}`).join(" "),
            {},
            z.record(z.string(), glanced),
          );
          found.push(...Object.values(rows).map(glanceOf));
        }
        return found;
      }
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const shape = z.object({
          pullRequests: z.object({
            nodes: z.array(glanced),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          }),
        });
        const { pullRequests: list }: z.infer<typeof shape> = await ask(
          ",$label:String!,$cursor:String",
          `pullRequests(states:OPEN,labels:[$label],first:50,after:$cursor){nodes${GLANCE} pageInfo{hasNextPage endCursor}}`,
          { label: of.label, cursor },
          shape,
        );
        found.push(...list.nodes.map(glanceOf));
        if (!list.pageInfo.hasNextPage) return found;
        cursor = list.pageInfo.endCursor;
      }
      throw invalidResponse();
    },
    async issues(label) {
      const rows = await pages(
        path + "/issues?state=open&labels=" + encode(label),
        z.array(
          z.object({
            number: z.int().positive(),
            html_url: link,
            title: z.string(),
            body: z.string().nullable(),
            labels: z.array(z.object({ name: z.string() })),
            pull_request: z.unknown().optional(),
          }),
        ),
      );
      return rows.flatMap((r) =>
        r.pull_request
          ? []
          : [
              {
                number: r.number,
                pull: false,
                url: r.html_url,
                title: r.title,
                body: r.body ?? "",
                labels: r.labels.map((l) => l.name),
              },
            ],
      );
    },
    async labeler({ number }, label) {
      const last = (await events(number)).findLast(
        (r) => r.label?.name === label && ["labeled", "unlabeled"].includes(r.event),
      );
      return last?.event === "labeled" && last.actor?.type === "User"
        ? {
            user: last.actor.login,
            account: last.actor.id ? String(last.actor.id) : null,
            at: last.created_at,
          }
        : null;
    },
    async editors({ number: n, pull }, since) {
      const renamed = (await events(n)).filter(
        (r) => r.event === "renamed" && Date.parse(r.created_at) >= Date.parse(since),
      );
      const [owner, name] = repo.split("/");
      const who = z.object({ login: z.string() }).nullable();
      // Only GraphQL tells when the text was edited. It lives beside /api/v3, or at the root of api.github.com.
      const { data } = await api(
        "/../graphql",
        z.object({
          data: z.object({
            repository: z.object({
              issue: z.object({ lastEditedAt: z.string().nullable(), editor: who }),
            }),
          }),
        }),
        "POST",
        {
          query:
            "query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){" +
            (pull ? "issue:pullRequest" : "issue") +
            "(number:$n){lastEditedAt editor{login}}}}",
          variables: { owner, name, n },
        },
      );
      const { lastEditedAt, editor } = data.repository.issue;
      return [
        ...renamed.map((r) => r.actor?.login ?? ""),
        ...(lastEditedAt && Date.parse(lastEditedAt) >= Date.parse(since)
          ? [editor?.login ?? ""]
          : []),
      ];
    },
    async canWrite(login) {
      if (!login) return false;
      try {
        const r = await api(
          path + "/collaborators/" + encode(login) + "/permission",
          z.object({ permission: z.string() }),
        );
        return ["admin", "maintain", "write"].includes(r.permission);
      } catch (e) {
        if (e instanceof HostError && e.status === 404) return false;
        throw e;
      }
    },
    async comment({ number }, jobId, text, alert = false) {
      const url = path + "/issues/" + number + "/comments";
      const at = path + "/issues/comments/";
      const mark = marker(jobId);
      const body = text + "\n\n" + mark;
      const by = z.object({ id: z.int().optional() }).nullish();
      const rows = await pages(url, z.array(z.object({ id: z.int(), body: z.string(), user: by })));
      await oneComment(body, mark, alert, {
        all: rows.map((c) => ({ ...c, by: c.user?.id })),
        make: async () => (await api(url, z.object({ user: by }), "POST", { body })).user?.id,
        change: (id) => api(at + id, z.unknown(), "PATCH", { body }),
        remove: (id) => optionalDetail(() => api(at + id, z.unknown(), "DELETE")),
      });
    },
  };
}
