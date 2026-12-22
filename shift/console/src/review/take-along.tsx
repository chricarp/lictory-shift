import type { JobDetail } from "@lictory/shift-contracts/api";
import { ChevronDown, Download, GitBranch, SquareArrowOutUpRight, Terminal } from "lucide-react";
import { API } from "@lictory/shift-contracts/api";
import { webLink } from "../lib/format.ts";
import { Button } from "../ui/button.tsx";
import { Menu, MenuItem, MenuLink } from "../ui/menu.tsx";
import { copy } from "../ui/toast.tsx";

/** A branch name goes into a shell. Git allows characters there that a shell would run. */
const quoted = (name: string) =>
  /^[\w./-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;

/** The change on the person's own machine, or on the code host. */
export function TakeAlong({
  job,
  files,
  main = false,
}: {
  job: JobDetail;
  files: boolean;
  main?: boolean;
}) {
  const { branch, publishedHeadSha, number, state } = job.change;
  const url = webLink(job.change.url);
  const pushed = branch && state !== "none" && state !== "merged" && publishedHeadSha !== null;
  if (!pushed && !files && !url) return null;
  return (
    <Menu
      trigger={
        <Button size={main ? "md" : "sm"} variant={main ? "primary" : "secondary"}>
          Take it with you
          <ChevronDown aria-hidden />
        </Button>
      }
    >
      {pushed && (
        <MenuItem
          icon={<Terminal aria-hidden />}
          onSelect={() =>
            copy(
              `git fetch origin ${quoted(branch)} && git switch ${quoted(branch)}`,
              "Command copied",
            )
          }
        >
          Copy git command
        </MenuItem>
      )}
      {pushed && (
        <MenuItem icon={<GitBranch aria-hidden />} onSelect={() => copy(branch, "Branch copied")}>
          Copy branch name
        </MenuItem>
      )}
      {files && (
        <MenuLink
          icon={<Download aria-hidden />}
          render={<a href={`${API}/jobs/${encodeURIComponent(job.id)}/patch`} download />}
        >
          Download patch
        </MenuLink>
      )}
      {url && (
        <MenuLink
          icon={<SquareArrowOutUpRight aria-hidden />}
          render={<a href={url} target="_blank" rel="noopener noreferrer" />}
        >
          Open pull request{number ? ` #${number}` : ""}
        </MenuLink>
      )}
    </Menu>
  );
}
