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
  combineChecks,
  latestChecks,
  comparison,
  isOurs,
  marker,
  mentions,
  people,
  type Host,
  type Proof,
  type Ref,
} from "./port.ts";

export const gitlabClient = (base: string, token: string) =>
  client(base + "/api/v4", { "PRIVATE-TOKEN": token });
export async function gitlabRepositories({ pages }: Client) {
  const rows = await pages(
    "/projects?membership=true",
    z.array(
      z.object({
        path_with_namespace: z.string(),
        http_url_to_repo: link,
        default_branch: z.string().nullable(),
        permissions: z
          .object({
            project_access: z.object({ access_level: z.number() }).nullable(),
            group_access: z.object({ access_level: z.number() }).nullable(),
          })
          .optional()
          .catch(undefined),
      }),
    ),
  );
  return rows.map((r) => ({
    fullName: r.path_with_namespace,
    cloneUrl: r.http_url_to_repo,
    defaultBranch: r.default_branch ?? "main",
    // From Developer up. https://docs.gitlab.com/api/access_requests/#valid-access-levels
    canPush:
      !r.permissions ||
      Math.max(
        r.permissions.project_access?.access_level ?? 0,
        r.permissions.group_access?.access_level ?? 0,
      ) >= 30,
  }));
}
const identity = z.object({
  iid: z.int().positive(),
  source_project_id: z.int().nullable(),
  target_project_id: z.int(),
  source_branch: z.string(),
  target_branch: z.string(),
  state: z.enum(["opened", "merged", "closed", "locked"]),
  sha: sha.nullable(),
});
export function gitlab({ api, pages, log }: Client, repo: string): Host {
  const path = "/projects/" + encode(repo);
  const pulls = path + "/merge_requests";
  const ours = (pr: z.infer<typeof identity>) => pr.source_project_id === pr.target_project_id;
  const same = (pr: z.infer<typeof identity>, branch: string, base: string | null) =>
    ours(pr) && pr.source_branch === branch && (base === null || pr.target_branch === base);
  const at = ({ number, pull }: Ref) => (pull ? pulls : path + "/issues") + "/" + number;
  const head = async (branch: string) =>
    (
      await api(
        path + "/repository/branches/" + encode(branch),
        z.object({ commit: z.object({ id: sha }) }),
      )
    ).commit.id;
  let changed: string | null = null;
  let ownStatus: string | undefined;
  const person = z.object({
    id: z.int().positive(),
    username: z.string(),
    bot: z.boolean().optional(),
  });
  const patches = new Map<string, string>();
  const human = (u: z.infer<typeof person>) =>
    !u.bot && !/^(?:(?:project|group)_\d+_bot|service_account_)/.test(u.username);
  const quote = (file: string, line: number, old: boolean) => {
    let a = 0,
      b = 0;
    for (const text of patches.get(file)?.split("\n") ?? []) {
      const h = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
      if (h) {
        a = Number(h[1]);
        b = Number(h[2]);
        continue;
      }
      if (old ? text[0] !== "+" && a === line : text[0] !== "-" && b === line)
        return text.slice(0, 500);
      if (text[0] !== "+") a++;
      if (text[0] !== "-") b++;
    }
    return "";
  };
  return {
    async findOrCreate(branch, base, title, body, head, replaceClosed = false) {
      const params = { source_branch: branch, target_branch: base };
      const found = (
        await pages(
          pulls + "?" + new URLSearchParams({ ...params, scope: "all", state: "all" }),
          z.array(identity),
        )
      ).find(
        (row) =>
          same(row, branch, base) &&
          (row.state === "opened" ||
            ((!replaceClosed || row.state === "merged") && row.sha === head)),
      );
      return (
        found?.iid ??
        (
          await api(pulls, z.object({ iid: z.int().positive() }), "POST", {
            ...params,
            title,
            description: body,
          })
        ).iid
      );
    },
    async read(number, branch, base) {
      const p = await api(
        pulls + "/" + number,
        identity.extend({
          web_url: link,
          sha,
          draft: z.boolean(),
          merge_commit_sha: sha.nullable(),
          squash_commit_sha: sha.nullable(),
          has_conflicts: z.boolean().optional(),
          detailed_merge_status: z.string().optional(),
          diff_refs: z.object({ start_sha: sha }).nullish(),
          changes_count: z.string().nullish(),
        }),
      );
      if (!same(p, branch, base) || p.iid !== number || p.state === "locked")
        throw invalidResponse();
      changed = p.changes_count ?? null;
      const target = p.diff_refs && p.state === "opened" ? await head(p.target_branch) : null;
      return {
        number,
        url: p.web_url,
        headSha: p.sha,
        state: p.state === "opened" ? "open" : p.state,
        mergedSha:
          p.state === "merged" ? (p.merge_commit_sha ?? p.squash_commit_sha ?? p.sha) : null,
        draft: p.draft,
        base: p.target_branch,
        ...(p.diff_refs && { baseSha: target ?? p.diff_refs.start_sha }),
        ...(p.has_conflicts || p.detailed_merge_status === "conflict"
          ? { update: "conflict" as const }
          : p.detailed_merge_status === "need_rebase" ||
              !!(target && p.diff_refs?.start_sha !== target)
            ? { update: "behind" as const }
            : ["checking", "preparing", "unchecked"].includes(p.detailed_merge_status ?? "")
              ? { update: "checking" as const }
              : {}),
      };
    },
    async theirs(number) {
      const p = await api(
        pulls + "/" + number,
        identity.extend({ title: z.string(), description: z.string().nullable() }),
      );
      return {
        title: p.title,
        body: p.description ?? "",
        branch: p.source_branch,
        base: p.target_branch,
        open: p.state === "opened",
        fork: !ours(p),
      };
    },
    async authors(number) {
      const mr = pulls + "/" + number;
      const { author } = await api(mr, z.object({ author: z.object({ id: z.int() }).nullable() }));
      const email = z.string().nullish();
      const commits = await pages(
        mr + "/commits",
        z.array(z.object({ author_email: email, committer_email: email })),
      );
      return people(
        [author?.id ?? "unknown"],
        commits.flatMap((c) => [c.author_email || "unknown", c.committer_email || "unknown"]),
      );
    },
    head,
    async pipelines(branch) {
      const runs = await api(
        path + "/pipelines?ref=" + encode(branch) + "&order_by=id&sort=desc&per_page=100",
        z.array(
          z.object({
            id: z.int().positive(),
            ref: z.string(),
            sha,
            web_url: link,
            status: z.string(),
            updated_at: z.iso.datetime({ offset: true }),
          }),
        ),
      );
      return runs
        .filter((run) => run.ref === branch && ["success", "failed"].includes(run.status))
        .map((run) => ({
          workflow: "pipeline",
          id: run.id,
          revision: Date.parse(run.updated_at),
          head: run.sha,
          url: run.web_url,
          failed: run.status === "failed",
        }));
    },
    async checks(head) {
      const rows = await pages(
        path + "/repository/commits/" + head + "/statuses",
        z.array(
          z.object({
            id: z.int().positive().optional(),
            name: z.string(),
            sha,
            status: z.string(),
            target_url: optionalLink,
            allow_failure: z.boolean().nullish(),
            description: z.string().nullish(),
            failure_reason: z.string().nullish(),
          }),
        ),
      );
      const proof: Proof[] = [];
      if (rows.some((r) => r.sha !== head)) throw invalidResponse();
      const latest = await latestChecks(
        rows,
        (r) => r.status + ":" + !!r.allow_failure,
        async (jobs) => {
          const found = new Map<number, { workflow: string; run: number }>();
          if (!jobs.length) return found;
          const pipelines = await optionalDetail(() =>
            pages(
              path + "/pipelines?sha=" + head,
              z.array(z.object({ id: z.int(), sha, ref: z.string(), source: z.string() })),
            ),
          );
          // The commit status omits its pipeline. Keep branch and merge request pipelines separate.
          const missing = new Set(jobs.map((j) => j.id));
          for (const pipeline of pipelines?.slice(0, 20) ?? []) {
            if (pipeline.sha !== head) continue;
            const list = await optionalDetail(() =>
              pages(
                path + "/pipelines/" + pipeline.id + "/jobs?include_retried=true",
                z.array(z.object({ id: z.int() })),
              ),
            );
            for (const { id } of list ?? [])
              if (missing.delete(id))
                found.set(id, { workflow: pipeline.source + ":" + pipeline.ref, run: pipeline.id });
            if (!missing.size) break;
          }
          return found;
        },
      );
      for (const r of latest) {
        if (r.name === "Lictory Shift") {
          ownStatus = r.status;
          continue;
        }
        const conclusion =
          r.status === "success"
            ? "success"
            : ["skipped", "manual", "canceled", "cancelled", "superseded"].includes(r.status) ||
                r.allow_failure
              ? "neutral"
              : r.status === "failed"
                ? "failure"
                : "pending";
        const trace =
          r.id && r.status === "failed"
            ? await optionalDetail(() => log(path + "/jobs/" + r.id + "/trace"))
            : null;
        proof.push({
          kind: "check",
          name: r.name,
          tolerated: !!r.allow_failure || ["manual", "skipped"].includes(r.status),
          conclusion,
          url: r.target_url ?? null,
          detail:
            [excerpt(r.description || r.failure_reason), trace?.slice(-5000)]
              .filter(Boolean)
              .join("\n") || null,
        });
      }
      return combineChecks(proof);
    },
    async reviews(number, head, theirs = false) {
      const mr = pulls + "/" + number;
      const reviewers = await pages(
        mr + "/reviewers",
        z.array(z.object({ user: person, state: z.string() })),
      );
      const discussions = await pages(
        mr + "/discussions",
        z.array(
          z.object({
            notes: z.array(
              z.object({
                id: z.int(),
                author: person,
                body: z.string(),
                system: z.boolean(),
                resolvable: z.boolean().optional(),
                resolved: z.boolean().nullish(),
                position: z
                  .object({
                    new_path: z.string().nullish(),
                    old_path: z.string().nullish(),
                    new_line: z.int().nullish(),
                    old_line: z.int().nullish(),
                  })
                  .nullish(),
              }),
            ),
          }),
        ),
      );
      const proof: Proof[] = [];
      const writers = new Map<number, boolean>();
      const allowed = async (u: z.infer<typeof person>) => {
        if (!writers.has(u.id)) writers.set(u.id, human(u) && (await this.canWrite(String(u.id))));
        return writers.get(u.id)!;
      };
      const objections = reviewers.filter((r) =>
        ["requested_changes", "changes_requested"].includes(r.state),
      );
      for (const { user } of objections) {
        proof.push({
          kind: "review",
          name: user.username,
          conclusion: (await allowed(user)) ? "failure" : "pending",
          url: null,
          detail: null,
        });
      }
      // Approvals may survive a push. Count only those made after this exact diff version.
      const approvals = await optionalDetail(() =>
        api(
          mr + "/approvals",
          z.object({
            approved_by: z.array(
              z.object({ user: person, approved_at: z.iso.datetime({ offset: true }).nullish() }),
            ),
          }),
        ),
      );
      if (approvals?.approved_by.length) {
        const [latest] = await pages(
          mr + "/versions",
          z.array(z.object({ head_commit_sha: sha, created_at: z.iso.datetime({ offset: true }) })),
        );
        for (const { user, approved_at } of approvals.approved_by) {
          if (objections.some((r) => r.user.id === user.id) || !(await allowed(user))) continue;
          const current =
            latest?.head_commit_sha === head &&
            approved_at &&
            Date.parse(approved_at) >= Date.parse(latest.created_at);
          proof.push({
            kind: "review",
            name: user.username,
            accountId: String(user.id),
            conclusion: current ? "success" : "neutral",
            url: null,
            detail: current ? null : "Approval cannot be tied to this commit.",
          });
        }
      }
      for (const { notes } of discussions) {
        if (notes[0]?.resolved) continue;
        for (const n of notes) {
          if (n.system || n.resolved || isOurs(n.body) || !(await allowed(n.author))) continue;
          const pos = n.position;
          const file = pos?.new_line ? pos.new_path : pos?.old_path;
          const line = pos?.new_line ?? pos?.old_line;
          const prefix =
            file && line ? file + ":" + line + "\n" + quote(file, line, !pos?.new_line) + "\n" : "";
          const obj = proof.find((e) => e.name === n.author.username && e.conclusion === "failure");
          const detail = redact(prefix + n.body).slice(0, 3000);
          if (obj && !n.resolvable && !pos)
            obj.detail = [obj.detail, detail].filter(Boolean).join("\n").slice(0, 8000);
          else if (!theirs || n.resolvable || pos || mentions(n.body)) {
            const id = "note:" + n.id;
            proof.push({
              kind: "review",
              name: n.author.username + " · " + id,
              feedbackId: id,
              conclusion: "neutral",
              detail,
              url: null,
            });
          }
        }
      }
      return proof;
    },
    async compare(number, _head, review) {
      const rows = await pages(
        pulls + "/" + number + "/diffs",
        z.array(
          z.object({
            old_path: z.string(),
            new_path: z.string(),
            diff: z.string(),
            collapsed: z.boolean().optional(),
            too_large: z.boolean().optional(),
          }),
        ),
      );
      if (String(rows.length) !== changed) throw invalidResponse();
      for (const row of rows) {
        patches.set(row.old_path, row.diff);
        patches.set(row.new_path, row.diff);
      }
      return comparison(
        [...new Set(rows.flatMap((r) => [r.old_path, r.new_path]))],
        rows.map((r) =>
          !r.collapsed && !r.too_large && r.diff
            ? JSON.stringify([r.old_path, r.new_path, r.diff])
            : null,
        ),
        review,
      );
    },
    async status(head, passed, url) {
      const state = passed ? "success" : "failed";
      if (ownStatus !== state)
        await api(path + "/statuses/" + head, z.unknown(), "POST", {
          name: "Lictory Shift",
          state,
          target_url: url,
        });
    },
    async merge(number, head, method) {
      // GitLab selects the merge strategy on the project. Never silently create a merge commit.
      if (method === "rebase") {
        const settings = await api(path, z.object({ merge_method: z.string() }));
        if (!["ff", "rebase_merge"].includes(settings.merge_method))
          throw new ShiftError(
            "conflict",
            "Enable fast-forward or semi-linear merges on the GitLab project.",
          );
      }
      const r = await api(pulls + "/" + number + "/merge", z.object({ state: z.string() }), "PUT", {
        sha: head,
        squash: method === "squash",
      });
      if (r.state !== "merged") throw new HostError(405);
    },
    async openLabels(on) {
      const row = await api(at(on), z.object({ state: z.string(), labels: z.array(z.string()) }));
      return row.state === "opened" ? row.labels : [];
    },
    async issues(label) {
      const list = async (pull: boolean) =>
        (
          await pages(
            (pull ? pulls : path + "/issues") + "?state=opened&scope=all&labels=" + encode(label),
            z.array(
              z.object({
                iid: z.int().positive(),
                web_url: link,
                title: z.string(),
                description: z.string().nullable(),
                labels: z.array(z.string()),
              }),
            ),
          )
        ).map((r) => ({
          number: r.iid,
          pull,
          url: r.web_url,
          title: r.title,
          body: r.description ?? "",
          labels: r.labels,
        }));
      return [...(await list(false)), ...(await list(true))];
    },
    async labeler(on, label) {
      const rows = await pages(
        at(on) + "/resource_label_events",
        z.array(
          z.object({
            action: z.string(),
            label: z.object({ name: z.string() }).nullable(),
            user: z.object({ id: z.int().positive(), username: z.string() }).nullable(),
            created_at: z.iso.datetime({ offset: true }),
          }),
        ),
      );
      const last = rows.findLast((r) => r.label?.name === label);
      // Access tokens and service accounts are members with write access, but not people.
      return last?.action === "add" &&
        last.user &&
        !/^(?:(?:project|group)_\d+_bot|service_account_)/.test(last.user.username)
        ? { user: String(last.user.id), account: String(last.user.id), at: last.created_at }
        : null;
    },
    async editors(on, since) {
      const notes = await pages(
        at(on) + "/notes",
        z.array(
          z.object({
            author: z.object({ id: z.int().positive() }),
            body: z.string(),
            system: z.boolean(),
            created_at: z.iso.datetime({ offset: true }),
          }),
        ),
      );
      return notes
        .filter(
          (r) =>
            r.system &&
            /^changed (?:the description|title)/.test(r.body) &&
            Date.parse(r.created_at) >= Date.parse(since),
        )
        .map((r) => String(r.author.id));
    },
    async canWrite(id) {
      try {
        const r = await api(
          path + "/members/all/" + encode(id),
          z.object({ access_level: z.int(), state: z.string() }),
        );
        return r.state === "active" && r.access_level >= 30;
      } catch (e) {
        if (e instanceof HostError && e.status === 404) return false;
        throw e;
      }
    },
    async comment(on, jobId, text) {
      const url = at(on) + "/notes";
      const mark = marker(jobId);
      const body = text + "\n\n" + mark;
      const mine = (
        await pages(
          url + "?sort=asc&order_by=created_at",
          z.array(z.object({ id: z.int(), body: z.string() })),
        )
      ).find((c) => c.body.includes(mark));
      if (!mine) await api(url, z.unknown(), "POST", { body });
      else if (mine.body !== body) await api(url + "/" + mine.id, z.unknown(), "PUT", { body });
    },
  };
}
