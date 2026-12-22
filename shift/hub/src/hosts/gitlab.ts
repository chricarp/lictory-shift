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
      }),
    ),
  );
  return rows.map((r) => ({
    fullName: r.path_with_namespace,
    cloneUrl: r.http_url_to_repo,
    defaultBranch: r.default_branch ?? "main",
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
export function gitlab({ api, pages }: Client, repo: string): Host {
  const path = "/projects/" + encode(repo);
  const pulls = path + "/merge_requests";
  const same = (pr: z.infer<typeof identity>, branch: string, base: string) =>
    pr.source_project_id === pr.target_project_id &&
    pr.source_branch === branch &&
    pr.target_branch === base;
  let changed: string | null = null;
  return {
    async findOrCreate(branch, base, title, body, head) {
      const params = { source_branch: branch, target_branch: base };
      const found = (
        await pages(
          pulls + "?" + new URLSearchParams({ ...params, scope: "all", state: "all" }),
          z.array(identity),
        )
      ).find((row) => same(row, branch, base) && (row.state === "opened" || row.sha === head));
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
          changes_count: z.string().nullish(),
        }),
      );
      if (!same(p, branch, base) || p.iid !== number || p.state === "locked")
        throw invalidResponse();
      changed = p.changes_count ?? null;
      return {
        number,
        url: p.web_url,
        headSha: p.sha,
        state: p.state === "opened" ? "open" : p.state,
        mergedSha:
          p.state === "merged" ? (p.merge_commit_sha ?? p.squash_commit_sha ?? p.sha) : null,
        draft: p.draft,
      };
    },
    async checks(head) {
      const rows = await pages(
        path + "/repository/commits/" + head + "/statuses",
        z.array(
          z.object({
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
      return combineChecks(
        rows.map((r) => {
          if (r.sha !== head) throw invalidResponse();
          return {
            kind: "check",
            name: r.name,
            conclusion:
              r.status === "success"
                ? "success"
                : // Nobody has to run a manual job, and a job that may fail blocks nothing on the host either.
                  ["skipped", "manual"].includes(r.status) ||
                    (r.status === "failed" && r.allow_failure)
                  ? "neutral"
                  : ["failed", "canceled"].includes(r.status)
                    ? "failure"
                    : "pending",
            url: r.target_url ?? null,
            detail: excerpt(r.description || r.failure_reason),
          };
        }),
      );
    },
    async reviews(number) {
      // Reviewer state alone has no commit id. Carry objections conservatively, never infer an approval.
      const reviewers = await pages(
        pulls + "/" + number + "/reviewers",
        z.array(
          z.object({
            user: z.object({ id: z.int().positive(), username: z.string() }),
            state: z.string(),
          }),
        ),
      );
      const objections = reviewers.filter(
        (r) => r.state === "requested_changes" || r.state === "changes_requested",
      );
      if (!objections.length) return [];
      const notes = await pages(
        pulls + "/" + number + "/notes",
        z.array(
          z.object({
            author: z.object({ username: z.string() }),
            body: z.string(),
            system: z.boolean(),
          }),
        ),
      );
      // Whoever cannot write here can hold a merge back, but not send the agent to work.
      const writers = await Promise.all(objections.map((r) => this.canWrite(String(r.user.id))));
      return objections.map(({ user }, i): Proof => ({
        kind: "review",
        name: user.username,
        conclusion: writers[i] ? "failure" : "pending",
        url: null,
        detail: excerpt(notes.find((n) => !n.system && n.author.username === user.username)?.body),
      }));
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
    async merge(number, head, method) {
      if (method === "rebase")
        throw new ShiftError(
          "conflict",
          "GitLab sets rebase behavior on the project. Choose merge or squash.",
        );
      const r = await api(pulls + "/" + number + "/merge", z.object({ state: z.string() }), "PUT", {
        sha: head,
        squash: method === "squash",
      });
      if (r.state !== "merged") throw new HostError(405);
    },
    async issues() {
      const rows = await pages(
        path + "/issues?state=opened&scope=all",
        z.array(
          z.object({
            iid: z.int().positive(),
            web_url: link,
            title: z.string(),
            description: z.string().nullable(),
            labels: z.array(z.string()),
          }),
        ),
      );
      return rows.map((r) => ({
        number: r.iid,
        url: r.web_url,
        title: r.title,
        body: r.description ?? "",
        labels: r.labels,
      }));
    },
    async labeler(n, label) {
      const rows = await pages(
        path + "/issues/" + n + "/resource_label_events",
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
        ? { user: String(last.user.id), at: last.created_at }
        : null;
    },
    async editors(n, since) {
      const notes = await pages(
        path + "/issues/" + n + "/notes",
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
    async comment(n, body, marker) {
      const url = path + "/issues/" + n + "/notes";
      if (
        !(await pages(url, z.array(z.object({ body: z.string() })))).some((c) =>
          c.body.includes(marker),
        )
      )
        await api(url, z.unknown(), "POST", { body: body + "\n\n" + marker });
    },
  };
}
