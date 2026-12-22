import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { useMe } from "../lib/session.ts";
import { Panel } from "../ui/form.tsx";

const Out = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    className="flex min-h-11 items-center gap-2 border-t px-4 transition-colors hover:bg-muted/60 focus-inset"
  >
    <span className="flex-1">{children}</span>
    <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden />
  </a>
);

export default function About() {
  const { me } = useMe();
  return (
    <Panel>
      <div className="px-4 py-3">
        <p className="font-medium">Lictory Shift</p>
        <p className="font-mono text-xs text-muted-foreground">
          {me?.version ?? "Development version"}
        </p>
        <p className="mt-2 text-muted-foreground">
          Includes an unofficial fork of T3 Code, under the MIT license.
        </p>
      </div>
      <Out href="/notices.txt">Notices and licenses</Out>
      <Out href="https://github.com/pingdotgg/t3code">T3 Code source</Out>
    </Panel>
  );
}
