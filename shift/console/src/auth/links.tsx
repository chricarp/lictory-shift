import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState, type FormEvent, type ReactNode } from "react";
import { api, read } from "../lib/api.ts";
import { instanceQuery, meQuery, signIn, signOut, switchOrganization } from "../lib/session.ts";
import { client } from "../lib/queries.ts";
import { useTitle } from "../shell/page.tsx";
import { Button } from "../ui/button.tsx";
import { Field, TextInput } from "../ui/form.tsx";
import { useSubmit } from "../ui/form-dialog.tsx";
import { Failed, Problem, RowsLoading } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import { organizationOf, takeToken } from "./link.ts";
import { AuthFrame } from "./sign-in.tsx";

// Kept outside the component: it is gone from the address after the first look, and React may look twice.
let held: string | null = null;
const useToken = () =>
  useState(
    () =>
      (held =
        takeToken(window.location, (url) =>
          window.history.replaceState(window.history.state, "", url),
        ) ?? held),
  )[0];

function Input({
  label,
  value,
  onChange,
  ...props
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
  autoFocus?: boolean;
  hint?: string;
  minLength?: number;
  maxLength?: number;
}) {
  const { hint, ...rest } = props;
  return (
    <Field label={label} hint={hint}>
      {(wiring) => (
        <TextInput
          {...rest}
          wiring={wiring}
          required
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
  );
}
const NewPassword = ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
  <Input
    label="Password"
    type="password"
    autoComplete="new-password"
    hint="12 characters or more"
    minLength={12}
    maxLength={128}
    value={value}
    onChange={onChange}
  />
);
const Form = ({
  submit,
  busy,
  problem,
  action,
  children,
}: {
  submit: (event: FormEvent) => unknown;
  busy: boolean;
  problem: string | null;
  action: string;
  children: ReactNode;
}) => (
  <form onSubmit={submit} className="space-y-4">
    {children}
    {problem && <Problem>{problem}</Problem>}
    <Button type="submit" variant="primary" size="lg" busy={busy} className="w-full">
      {action}
    </Button>
  </form>
);
function Unusable({ title, children }: { title: string; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <AuthFrame title={title}>
      <p className="mb-5 leading-5 text-muted-foreground">{children}</p>
      <Button size="lg" className="w-full" onClick={() => navigate({ to: "/" })}>
        Continue to sign in
      </Button>
    </AuthFrame>
  );
}

export function Setup() {
  const token = useToken();
  const navigate = useNavigate();
  const { data: instance } = useQuery(instanceQuery);
  const [organization, setOrganization] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  useTitle("Set up");
  const { submit, busy, problem } = useSubmit(async () => {
    const address = email.trim();
    await read(
      api.setup.$post({ json: { token: token!, organization, name, email: address, password } }),
    );
    await client.invalidateQueries({ queryKey: instanceQuery.queryKey });
    await signIn(address, password);
    await navigate({ to: "/", replace: true });
  });
  if (instance && !instance.needsSetup && !busy)
    return <Unusable title="Set up already">This instance has its first owner.</Unusable>;
  if (!token)
    return (
      <Unusable title="Open the whole link">
        The setup link in the hub’s log ends in a token. Open it again.
      </Unusable>
    );
  return (
    <AuthFrame title="Set up Lictory Shift">
      <Form submit={submit} busy={busy} problem={problem} action="Create organization">
        <Input
          label="Organization"
          autoFocus
          autoComplete="organization"
          maxLength={120}
          value={organization}
          onChange={setOrganization}
        />
        <Input
          label="Your name"
          autoComplete="name"
          maxLength={120}
          value={name}
          onChange={setName}
        />
        <Input
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={setEmail}
        />
        <NewPassword value={password} onChange={setPassword} />
      </Form>
    </AuthFrame>
  );
}

export function Invitation() {
  const token = useToken();
  const navigate = useNavigate();
  const { data: me } = useQuery(meQuery);
  const { data: instance } = useQuery(instanceQuery);
  const [known, setKnown] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  useTitle("Join");
  const check = useQuery({
    queryKey: ["invitation"],
    queryFn: () => read(api.invitations.check.$post({ json: { token: token! } })),
    enabled: !!token,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const { submit, busy, problem } = useSubmit(async () => {
    const address = me ? me.person.email : email.trim();
    const { organizationId } = await read(
      api.invitations.accept.$post({
        json: { token: token!, email: address, ...(!me && { password, ...(!known && { name }) }) },
      }),
    );
    if (!me) await signIn(address, password);
    await switchOrganization(organizationId);
    await navigate({ to: "/", replace: true });
  });
  if (!token)
    return (
      <Unusable title="Open the whole link">
        An invitation link ends in a token. Open it again from the message you got.
      </Unusable>
    );
  if (!check.data)
    return (
      <AuthFrame title="Checking invitation">
        {check.error ? (
          <Failed error={check.error} retry={check.refetch} />
        ) : (
          <RowsLoading rows={1} />
        )}
      </AuthFrame>
    );
  if (!check.data.available)
    return (
      <Unusable title="Invitation unavailable">
        This link was used, revoked or expired. Sign in or ask for a new invitation.
      </Unusable>
    );
  const provider = instance?.signIn.oidc.find((p) => p.id === organizationOf(token));
  return (
    <AuthFrame title={provider ? `Join ${provider.name}` : "Join your team"}>
      {provider && (
        <div className="mb-5 border-b pb-5">
          <Button
            size="lg"
            className="w-full"
            onClick={() =>
              act(async () => {
                const { url } = await read(
                  api.sso[":id"].start.$post({ param: { id: provider.id }, json: { token } }),
                );
                window.location.assign(url);
              })
            }
          >
            Continue with {provider.name}
          </Button>
        </div>
      )}
      <Form
        submit={submit}
        busy={busy}
        problem={problem}
        action={me ? `Join as ${me.person.name}` : "Join"}
      >
        {me ? (
          <p className="text-muted-foreground">Signed in as {me.person.email}</p>
        ) : (
          <>
            <Input
              label="Email"
              type="email"
              autoComplete="username"
              autoFocus
              value={email}
              onChange={setEmail}
            />
            {!known && (
              <Input
                label="Your name"
                autoComplete="name"
                maxLength={120}
                value={name}
                onChange={setName}
              />
            )}
            {known ? (
              <Input
                label="Password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={setPassword}
              />
            ) : (
              <NewPassword value={password} onChange={setPassword} />
            )}
          </>
        )}
      </Form>
      <Button
        variant="ghost"
        className="mt-3 w-full"
        onClick={() => (me ? act(signOut) : setKnown(!known))}
      >
        {me ? "Use another account" : known ? "I am new here" : "I have an account"}
      </Button>
    </AuthFrame>
  );
}

export function ResetPassword() {
  const token = useToken();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  useTitle("New password");
  const { submit, busy, problem } = useSubmit(async () => {
    await read(api["reset-password"].$post({ json: { token: token!, password } }));
    // Every session of this account ended with the old password.
    await client.invalidateQueries({ queryKey: meQuery.queryKey });
    toast("Password changed. Sign in with it.");
    await navigate({ to: "/", replace: true });
  });
  if (!token)
    return (
      <Unusable title="Open the whole link">
        A reset link ends in a token. Open it again, or ask for a new one.
      </Unusable>
    );
  return (
    <AuthFrame title="Choose a new password">
      <Form submit={submit} busy={busy} problem={problem} action="Change password">
        <NewPassword value={password} onChange={setPassword} />
      </Form>
    </AuthFrame>
  );
}

const pages = { "/setup": Setup, "/invite": Invitation, "/reset-password": ResetPassword } as const;
export default function LinkPage({ path }: { path: keyof typeof pages }) {
  const Content = pages[path];
  return <Content />;
}
