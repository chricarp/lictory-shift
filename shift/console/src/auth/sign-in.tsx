import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent, type ReactNode } from "react";
import { messageOf } from "../lib/api.ts";
import { instanceQuery, sendCode, signIn } from "../lib/session.ts";
import { Logo } from "../shell/sidebar.tsx";
import { useTitle } from "../shell/page.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { elsewhere, heldToken } from "./link.ts";
import { Field, TextInput } from "../ui/form.tsx";
import { Problem } from "../ui/states.tsx";

/** What everyone without a session sees: the product's name and one thing to do. */
export function AuthFrame({ title, children }: { title: string; children: ReactNode }) {
  const { data: instance } = useQuery(instanceQuery);
  // Said before somebody fills in a form that the hub would refuse here.
  const away = instance && elsewhere(instance.origin, window.location, heldToken());
  return (
    <main className="grid h-full place-items-center overflow-y-auto px-4 py-10">
      <div className="w-full max-w-sm">
        <Logo className="mx-auto mb-8 h-7 w-auto" />
        <div className="rounded-xl bg-background p-6 shadow-panel">
          <h1 className="mb-5 text-base font-semibold">{away ? "Another address" : title}</h1>
          {away ? (
            <a href={away} className={buttonClass("primary", "lg", "w-full whitespace-normal")}>
              Open Shift at {instance.origin}
            </a>
          ) : (
            children
          )}
        </div>
      </div>
    </main>
  );
}

export const CodeInput = ({
  value,
  onChange,
  hint,
}: {
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) => (
  <Field label="Code" hint={hint}>
    {(wiring) => (
      <TextInput
        wiring={wiring}
        required
        autoFocus
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        className="font-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    )}
  </Field>
);

export default function SignIn() {
  useTitle("Sign in");
  const { data: instance } = useQuery(instanceQuery);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  /** Null until the password was right and a second factor is asked for. */
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      if (code !== null) await sendCode(code.trim());
      else if ((await signIn(email.trim(), password)) === "code") {
        setCode("");
        setBusy(false);
      }
    } catch (error) {
      setProblem(messageOf(error));
      setBusy(false);
    }
  };
  if (instance?.needsSetup)
    return (
      <AuthFrame title="Set up Lictory Shift">
        <p className="leading-5 text-muted-foreground">
          Open the setup link the hub printed in its log. It creates the first owner.
        </p>
      </AuthFrame>
    );
  if (code !== null)
    return (
      <AuthFrame title="Second factor">
        <form onSubmit={submit} className="space-y-4">
          <CodeInput
            value={code}
            onChange={setCode}
            hint="From your authenticator app, or one of your backup codes."
          />
          {problem && <Problem>{problem}</Problem>}
          <Button type="submit" variant="primary" size="lg" busy={busy} className="w-full">
            Sign in
          </Button>
        </form>
        <Button
          variant="ghost"
          className="mt-3 w-full"
          onClick={() => {
            setCode(null);
            setProblem(null);
          }}
        >
          Back
        </Button>
      </AuthFrame>
    );
  const providers = instance?.signIn.oidc ?? [];
  return (
    <AuthFrame title="Sign in">
      {providers.length > 0 && (
        <div className="mb-5 space-y-2 border-b pb-5">
          {providers.map((p) => (
            <a
              key={p.id}
              href={`/api/v1/sso/${p.id}/start`}
              className={buttonClass("secondary", "lg", "w-full")}
            >
              Continue with {p.name}
            </a>
          ))}
        </div>
      )}
      <form onSubmit={submit} className="space-y-4">
        <Field label="Email">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="email"
              autoComplete="username"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
        <Field label="Password">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        {problem && <Problem>{problem}</Problem>}
        <Button type="submit" variant="primary" size="lg" busy={busy} className="w-full">
          Sign in
        </Button>
      </form>
    </AuthFrame>
  );
}
