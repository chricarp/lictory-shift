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
  sha,
  type Client,
} from "./http.ts";
import { combineChecks, comparison, type Host, type Proof } from "./port.ts";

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
      hook_attributes: { url: webhookUrl, active: true },
      redirect_url: hubUrl + "/api/v1/connections/github/callback",
      setup_url: hubUrl + "/api/v1/connections/github/installed",
      default_permissions: permissions,
      default_events: [
        "pull_request",
        "pull_request_review",
        "check_run",
        "status",
        "issues",
        "push",
      ],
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
      webhook_secret: z.string().min(16),
      slug: z.string().regex(/^[\w-]+$/),
    }),
    "POST",
  );
  return {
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
  statuses: "read",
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
    z.object({ full_name: z.string(), clone_url: link, default_branch: z.string() }),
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
  }));
}
const identity = z.object({
  number: z.int().positive(),
  state: z.enum(["open", "closed"]),
  head: z.object({ ref: z.string(), sha, repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string() }),
});
const user = z.object({ login: z.string().min(1), type: z.string() });
const checkName = z.string().min(1).max(500);
export function github({ api, pages }: Client, repo: string): Host {
  const path = "/repos/" + repo;
  const pulls = path + "/pulls";
  const same = (pr: z.infer<typeof identity>, branch: string, base: string) =>
    pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase() &&
    pr.head.ref === branch &&
    pr.base.ref === base;
  let changed: number | undefined;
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
  return {
    async findOrCreate(branch, base, title, body, head) {
      const params = new URLSearchParams({
        state: "all",
        head: repo.split("/")[0] + ":" + branch,
        base,
      });
      const find = async () =>
        (await pages(pulls + "?" + params, z.array(identity))).find(
          (p) => same(p, branch, base) && (p.state === "open" || p.head.sha === head),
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
        }),
      );
      if (!same(p, branch, base) || number !== p.number || (p.merged && !p.merge_commit_sha))
        throw invalidResponse();
      changed = p.changed_files;
      return {
        number,
        url: p.html_url,
        headSha: p.head.sha,
        state: p.merged ? "merged" : p.state,
        mergedSha: p.merged ? p.merge_commit_sha : null,
        draft: p.draft,
      };
    },
    async checks(head) {
      const url = path + "/commits/" + head;
      const runs = await pages(
        url + "/check-runs?filter=latest",
        z
          .object({
            check_runs: z.array(
              z.object({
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
      for (const r of runs) {
        if (r.head_sha !== head) throw invalidResponse();
        checks.push({
          kind: "check",
          name: r.name,
          conclusion:
            r.status !== "completed"
              ? "pending"
              : r.conclusion === "success"
                ? "success"
                : ["neutral", "skipped"].includes(r.conclusion ?? "")
                  ? "neutral"
                  : "failure",
          url: r.html_url ?? r.details_url ?? null,
          detail: excerpt(r.output?.summary || r.output?.text),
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
    async reviews(number, head) {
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
      const latest = new Map<string, (typeof reviews)[number]>();
      for (const r of reviews) {
        // A deleted account can no longer write here.
        if (!r.user || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
        // An approval is about one commit. An objection stands until its author takes it back.
        if (
          r.commit_id === head ||
          r.state === "CHANGES_REQUESTED" ||
          latest.get(r.user.login)?.commit_id !== head
        )
          latest.set(r.user.login, r);
      }
      const proof: Proof[] = [];
      for (const [name, r] of latest) {
        const current = r.commit_id === head;
        const objects = r.state === "CHANGES_REQUESTED";
        // Anyone may review a public repository. Bots review only where an administrator installed them.
        const counts =
          objects && r.user!.type === "Bot"
            ? true
            : (objects || (r.state === "APPROVED" && current && r.user!.type === "User")) &&
              (await this.canWrite(name));
        if (!counts && !current) continue;
        const conclusion = !counts
          ? "neutral"
          : !objects
            ? "success"
            : current
              ? "failure"
              : "pending";
        let detail = excerpt(r.body);
        if (conclusion === "failure" && !detail && r.id) {
          const comments = await pages(
            pulls + "/" + number + "/reviews/" + r.id + "/comments",
            z.array(z.object({ path: z.string(), body: z.string() })),
          );
          detail = excerpt(comments.map((c) => c.path + ": " + c.body).join("\n"));
        }
        proof.push({ kind: "review", name, conclusion, url: r.html_url ?? null, detail });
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
    async merge(number, head, method) {
      const result = await api(
        pulls + "/" + number + "/merge",
        z.object({ merged: z.boolean() }),
        "PUT",
        { sha: head, merge_method: method },
      );
      if (!result.merged) throw new HostError(405);
    },
    async issues() {
      const rows = await pages(
        path + "/issues?state=open",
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
      return rows
        .filter((r) => !r.pull_request)
        .map((r) => ({
          number: r.number,
          url: r.html_url,
          title: r.title,
          body: r.body ?? "",
          labels: r.labels.map((l) => l.name),
        }));
    },
    async labeler(n, label) {
      const last = (await events(n)).findLast(
        (r) => r.label?.name === label && ["labeled", "unlabeled"].includes(r.event),
      );
      return last?.event === "labeled" && last.actor?.type === "User"
        ? { user: last.actor.login, at: last.created_at }
        : null;
    },
    async editors(n, since) {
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
            "query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){lastEditedAt editor{login}}}}",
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
    async comment(n, body, marker) {
      const url = path + "/issues/" + n + "/comments";
      if (
        !(await pages(url, z.array(z.object({ body: z.string() })))).some((c) =>
          c.body.includes(marker),
        )
      )
        await api(url, z.unknown(), "POST", { body: body + "\n\n" + marker });
    },
  };
}
