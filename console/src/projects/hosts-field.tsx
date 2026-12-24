import { useState } from "react";
import { Field, TextArea } from "../ui/form.tsx";
import { hostProblem } from "./hosts.ts";

/** The hosts jobs may reach. */
export function Hosts({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  // A host that is still being typed is not a mistake yet.
  const [typing, setTyping] = useState(false);
  return (
    <Field
      label="Hosts"
      hint={
        <>
          One per line, such as <code className="font-mono">*.example.com</code>.{" "}
          <code className="font-mono">registries</code> stands for the common package registries.
          The hub is always reachable. Needs machines that run jobs in containers.
        </>
      }
      error={typing ? null : hostProblem(value)}
    >
      {(wiring) => (
        <TextArea
          wiring={wiring}
          rows={3}
          spellCheck={false}
          autoCapitalize="none"
          className="font-mono text-xs!"
          value={value}
          onChange={(e) => {
            setTyping(true);
            onChange(e.target.value);
          }}
          onBlur={() => setTyping(false)}
        />
      )}
    </Field>
  );
}
