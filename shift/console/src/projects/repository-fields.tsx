import type { ProjectInput } from "@lictory/shift-contracts";
import { sample } from "@lictory/shift-contracts/sample";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef } from "react";
import { messageOf } from "../lib/api.ts";
import { queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Field, TextInput } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { fullNameFrom, webAddress } from "./form.ts";

type Repository = ProjectInput["repository"];
const noPush = "Shift cannot push here. Each job ends with a patch to download.";
/** Where the code is: chosen from a connected host, or by its address. */
export function RepositoryFields({
  value,
  onChange,
  isNew = false,
}: {
  value: Repository;
  onChange: (value: Repository) => void;
  /** A new project starts with the first connected host, and takes the branch the repository names. */
  isNew?: boolean;
}) {
  const { can } = useMe();
  const { data: hosts = [] } = useQuery({
    ...queries.connections(),
    enabled: can("manageConnections"),
  });
  // The sample's host has nothing but the sample.
  const connections = hosts.filter(
    (h) => h.configured && (h.id === value.connectionId || h.config.baseUrl !== sample.origin),
  );
  const {
    data: repositories = [],
    error,
    isLoading,
  } = useQuery({
    ...queries.repositories(value.connectionId ?? ""),
    enabled: can("manageConnections") && value.connectionId !== null,
  });
  const first = isNew ? (connections.find((h) => !h.problem) ?? connections[0])?.id : undefined;
  const offered = useRef(false);
  useEffect(() => {
    if (!first || offered.current) return;
    offered.current = true;
    onChange({ ...value, connectionId: first });
  }, [first, onChange, value]);
  const list = useId();
  const chosen = repositories.find((r) => r.fullName === value.fullName);
  // The name may have been typed before the list was there.
  useEffect(() => {
    if (isNew && chosen && chosen.cloneUrl !== value.cloneUrl)
      onChange({ ...value, cloneUrl: chosen.cloneUrl, defaultBranch: chosen.defaultBranch });
  }, [isNew, chosen, onChange, value]);
  // A list can be cut short. What nothing in it resembles is asked for by its address.
  const unlisted =
    !isLoading &&
    !chosen &&
    value.fullName !== "" &&
    (value.cloneUrl !== "" || !repositories.some((r) => r.fullName.includes(value.fullName)));
  const readOnly = chosen ? !chosen.canPush : value.connectionId === null && value.cloneUrl !== "";
  return (
    <>
      {connections.length > 0 && (
        <Field label="Code host">
          {({ id, describedBy }) => (
            <Select
              id={id}
              {...(describedBy && { describedBy })}
              value={value.connectionId ?? "none"}
              onChange={(next) =>
                onChange({ ...value, connectionId: next === "none" ? null : next })
              }
              options={[
                ...connections.map((c) => ({ value: c.id, label: c.name })),
                { value: "none", label: "None", note: "Public repository, by its address" },
              ]}
            />
          )}
        </Field>
      )}
      {value.connectionId && can("manageConnections") ? (
        <Field
          label="Repository"
          error={error ? messageOf(error) : null}
          hint={readOnly ? noPush : isLoading ? "Asking for the repositories…" : undefined}
        >
          {(wiring) => (
            <>
              <TextInput
                wiring={wiring}
                list={list}
                ref={(input) =>
                  input?.setCustomValidity(
                    value.fullName === "" || value.cloneUrl !== "" || unlisted
                      ? ""
                      : isLoading
                        ? "The repositories are still being asked for."
                        : "Choose a repository from the list.",
                  )
                }
                required
                spellCheck={false}
                placeholder="acme/payments"
                value={value.fullName}
                onChange={(e) => {
                  const fullName = e.target.value;
                  const known = repositories.find((r) => r.fullName === fullName);
                  onChange({
                    ...value,
                    fullName,
                    ...(known
                      ? { cloneUrl: known.cloneUrl, defaultBranch: known.defaultBranch }
                      : isNew && { cloneUrl: "", defaultBranch: undefined }),
                  });
                }}
              />
              <datalist id={list}>
                {repositories.map((r) => (
                  <option key={r.fullName} value={r.fullName}>
                    {r.canPush ? "" : "Read only"}
                  </option>
                ))}
              </datalist>
            </>
          )}
        </Field>
      ) : null}
      {(!value.connectionId || (isNew ? unlisted : !isLoading && !chosen)) && (
        <Field
          label="Repository address"
          hint={!value.connectionId && readOnly ? noPush : undefined}
        >
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              spellCheck={false}
              autoCapitalize="off"
              inputMode="url"
              placeholder="https://github.com/acme/payments.git"
              value={value.cloneUrl}
              onChange={(e) => {
                const cloneUrl = webAddress(e.target.value);
                onChange({
                  ...value,
                  cloneUrl,
                  ...(isNew && { defaultBranch: undefined }),
                  fullName: fullNameFrom(cloneUrl) || value.fullName,
                });
              }}
            />
          )}
        </Field>
      )}
      {!isNew && (
        <Field label="Default branch">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              spellCheck={false}
              autoCapitalize="off"
              value={value.defaultBranch ?? ""}
              onChange={(e) => onChange({ ...value, defaultBranch: e.target.value.trim() })}
            />
          )}
        </Field>
      )}
    </>
  );
}
export function AgentField({
  projectId,
  scheduled = false,
  label,
  value,
  onChange,
  none,
  hint,
  bare = false,
}: {
  /** Its label is not shown: what stands beside it says it. */
  bare?: boolean;
  label: string;
  value: string | null;
  onChange: (value: string | null) => void;
  /** The words for choosing none, where that is possible. */
  none?: string;
  hint?: string;
  /** Says for each agent whether it can run in this project. */
  projectId?: string;
  scheduled?: boolean;
}) {
  const { data: agents = [] } = useQuery(queries.agents(false, projectId, scheduled));
  const select = (names: { id: string; describedBy?: string } | { label: string }) => (
    <Select
      {...names}
      value={value ?? (none ? "none" : null)}
      onChange={(next) => onChange(next === "none" ? null : next)}
      options={[
        ...(none ? [{ value: "none", label: none }] : []),
        ...agents.map((p) => ({
          value: p.id,
          label: p.name,
          disabled: !!projectId && !!p.problem,
          note: p.problem ?? p.wait?.text,
        })),
      ]}
    />
  );
  if (bare) return select({ label });
  return (
    <Field label={label} hint={hint}>
      {({ id, describedBy }) => select({ id, ...(describedBy && { describedBy }) })}
    </Field>
  );
}
