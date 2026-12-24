import { codingTool, type CodingTool } from "@lictory/shift-contracts/profiles";
import { Link } from "@tanstack/react-router";
import { Server } from "lucide-react";
import { usePhone } from "../lib/media.ts";
import { codingToolLabel } from "../lib/labels.ts";
import { Column, Page } from "../shell/page.tsx";
import { Panel } from "../ui/form.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { useFleet, type Node } from "./fleet.tsx";
import { Dot, FleetTabs } from "./parts.tsx";
import { SignIns } from "./sign-ins.tsx";

const tools = codingTool.options;

/** What every machine has of every coding agent: its version, and who is signed in. */
export function AgentsPage() {
  const { data, error, refetch } = useFleet();
  const wide = !usePhone();
  return (
    <Page title="Agents" toolbar={<FleetTabs />}>
      {!data ? (
        error ? (
          <Failed error={error} retry={refetch} />
        ) : (
          <RowsLoading label="Loading agents" />
        )
      ) : !data.machines.length ? (
        <Empty icon={<Server />} title="No machines yet">
          Agents are installed on machines.
        </Empty>
      ) : (
        <Column wide="all">
          {wide ? (
            <div className="overflow-x-auto rounded-xl border bg-card">
              <table className="w-full min-w-3xl text-left align-top">
                <thead>
                  <tr className="border-b">
                    <th scope="col" className="px-4 py-2.5 font-medium">
                      Machine
                    </th>
                    {tools.map((tool) => (
                      <th key={tool} scope="col" className="px-3 py-2.5 font-medium">
                        {codingToolLabel[tool]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.machines.map((n) => (
                    <tr key={n.id} className="border-b align-top last:border-b-0">
                      <th scope="row" className="px-4 py-2.5 font-medium">
                        <Name node={n} />
                      </th>
                      {tools.map((tool) => (
                        <td key={tool} className="px-3 py-2.5">
                          <Cell node={n} tool={tool} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            data.machines.map((n) => (
              <Panel key={n.id}>
                <h2 className="border-b px-4 py-2.5 font-medium">
                  <Name node={n} />
                </h2>
                <ul>
                  {tools.map((tool) => (
                    <li key={tool} className="border-b px-4 py-2.5 last:border-b-0">
                      <p className="font-medium">{codingToolLabel[tool]}</p>
                      <Cell node={n} tool={tool} />
                    </li>
                  ))}
                </ul>
              </Panel>
            ))
          )}
        </Column>
      )}
    </Page>
  );
}

const Name = ({ node }: { node: Node }) => (
  <span className="flex items-center gap-2">
    <Dot node={node} />
    <Link
      to="/machines/$nodeId"
      params={{ nodeId: node.id }}
      className="min-w-0 rounded-sm wrap-anywhere hover:underline"
    >
      {node.name}
    </Link>
  </span>
);

function Cell({ node, tool }: { node: Node; tool: CodingTool }) {
  const has = node.machine.codingTools.find((t) => t.id === tool);
  return (
    <>
      <p className="text-muted-foreground tabular-nums">{has ? (has.version ?? "Unknown") : "–"}</p>
      <SignIns node={node} tool={tool} />
    </>
  );
}
