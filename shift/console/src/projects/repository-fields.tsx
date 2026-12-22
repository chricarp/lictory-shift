import type { ProjectInput } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { messageOf } from "../lib/api.ts";
import { queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Field, TextInput } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { fullNameFrom } from "./form.ts";

type Repository = ProjectInput["repository"];
/** Where the code is: chosen from a connected host, or by its address. */
export function RepositoryFields({
  value,
  onChange,
}: {
  value: Repository;
  onChange: (value: Repository) => void;
}) {
  const { can } = useMe();
  const { data: connections = [] } = useQuery({
    ...queries.connections(),
    enabled: can("manageConnections"),
  });
  const { data: repositories = [], error } = useQuery({
    ...queries.repositories(value.connectionId ?? ""),
    enabled: can("manageConnections") && value.connectionId !== null,
  });
  const list = useId();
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
                { value: "none", label: "None", note: "Public repository, no pull requests" },
              ]}
            />
          )}
        </Field>
      )}
      {value.connectionId && can("manageConnections") ? (
        <Field label="Repository" error={error ? messageOf(error) : null}>
          {(wiring) => (
            <>
              <TextInput
                wiring={wiring}
                list={list}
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
                    ...(known && { cloneUrl: known.cloneUrl, defaultBranch: known.defaultBranch }),
                  });
                }}
              />
              <datalist id={list}>
                {repositories.map((r) => (
                  <option key={r.fullName} value={r.fullName} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      ) : null}
      {(!value.connectionId || !repositories.some((r) => r.fullName === value.fullName)) && (
        <Field label="Repository address">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              spellCheck={false}
              autoCapitalize="off"
              inputMode="url"
              placeholder="https://github.com/acme/payments.git"
              value={value.cloneUrl}
              onChange={(e) =>
                onChange({
                  ...value,
                  cloneUrl: e.target.value.trim(),
                  fullName: fullNameFrom(e.target.value.trim()) || value.fullName,
                })
              }
            />
          )}
        </Field>
      )}
      <Field label="Default branch">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            spellCheck={false}
            autoCapitalize="off"
            value={value.defaultBranch}
            onChange={(e) => onChange({ ...value, defaultBranch: e.target.value.trim() })}
          />
        )}
      </Field>
    </>
  );
}
export function ProfileField({
  label,
  value,
  onChange,
  none,
  hint,
}: {
  label: string;
  value: string | null;
  onChange: (value: string | null) => void;
  none: string;
  hint?: string;
}) {
  const { data: profiles = [] } = useQuery(queries.profiles());
  return (
    <Field label={label} hint={hint}>
      {({ id, describedBy }) => (
        <Select
          id={id}
          {...(describedBy && { describedBy })}
          value={value ?? "none"}
          onChange={(next) => onChange(next === "none" ? null : next)}
          options={[
            { value: "none", label: none },
            ...profiles.map((p) => ({
              value: p.id,
              label: p.name,
              ...(p.problem && { note: p.problem }),
            })),
          ]}
        />
      )}
    </Field>
  );
}
