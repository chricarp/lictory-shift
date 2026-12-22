import { useMemo, useState } from "react";
import { renderSVG } from "uqr";
import { client } from "../lib/queries.ts";
import { meQuery, secondFactor, signOut } from "../lib/session.ts";
import { useTitle } from "../shell/page.tsx";
import { Button } from "../ui/button.tsx";
import { Field, TextInput } from "../ui/form.tsx";
import { useSubmit } from "../ui/form-dialog.tsx";
import { CopyText } from "../ui/rows.tsx";
import { Problem } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { AuthFrame, CodeInput } from "./sign-in.tsx";

type Made = { uri: string; backupCodes: string[] };

/** Password, then the code of an authenticator app, then the codes for a lost phone. */
export function SetUpSecondFactor({ onDone }: { onDone: () => unknown }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [made, setMade] = useState<Made | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const picture = useMemo(
    () => made && `data:image/svg+xml,${encodeURIComponent(renderSVG(made.uri, { border: 2 }))}`,
    [made],
  );
  const { submit, busy, problem } = useSubmit(async () => {
    if (!made) return setMade(await secondFactor<Made>("set-up", { password }));
    await secondFactor("confirm", { code: code.trim() });
    setConfirmed(true);
  });
  if (made && confirmed)
    return (
      <div className="space-y-4">
        <p className="leading-5">
          Keep these codes somewhere safe. Each signs you in once if you lose your phone.
        </p>
        <CopyText text={made.backupCodes.join("\n")} label="Copy codes" />
        <Button variant="primary" size="lg" className="w-full" onClick={onDone}>
          I have saved them
        </Button>
      </div>
    );
  return (
    <form onSubmit={submit} className="space-y-4">
      {!made ? (
        <Field label="Password">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="password"
              autoComplete="current-password"
              required
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
      ) : (
        <>
          <p className="leading-5">Scan this with an authenticator app.</p>
          <img src={picture!} alt="QR code" className="mx-auto size-48 rounded-lg bg-white" />
          <details>
            <summary className="text-xs text-muted-foreground">Enter it by hand</summary>
            <div className="mt-2">
              <CopyText
                text={new URL(made.uri).searchParams.get("secret")!}
                label="Copy setup key"
              />
            </div>
          </details>
          <CodeInput value={code} onChange={setCode} />
        </>
      )}
      {problem && <Problem>{problem}</Problem>}
      <Button type="submit" variant="primary" size="lg" busy={busy} className="w-full">
        {made ? "Confirm" : "Continue"}
      </Button>
    </form>
  );
}

/** What somebody sees whose organization asks for a second factor they do not have yet. */
export default function SecondFactorGate() {
  useTitle("Second factor");
  return (
    <AuthFrame title="Set up a second factor">
      <SetUpSecondFactor onDone={() => client.resetQueries({ queryKey: meQuery.queryKey })} />
      <Button variant="ghost" className="mt-3 w-full" onClick={() => act(signOut)}>
        Sign out
      </Button>
    </AuthFrame>
  );
}
