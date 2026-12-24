import type { Wait } from "@lictory/shift-contracts/causes";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { KeyRound } from "lucide-react";
import { queries } from "../lib/queries.ts";
import { buttonClass } from "../ui/button.tsx";

/** For work that waits for a sign-in, to whoever can end the wait. Anybody else sees nothing. */
export function SignInLink({
  wait,
  className,
}: {
  wait: Wait | null | undefined;
  className?: string;
}) {
  const planId = wait?.on === "sign_in" ? wait.connectionId : undefined;
  const { data: plans } = useQuery({ ...queries.plans(), enabled: Boolean(planId) });
  const plan = plans?.find((p) => p.id === planId && p.yours);
  if (!plan) return null;
  return (
    <Link
      to="/machines/agents"
      search={{ plan: plan.id }}
      aria-label={`Sign in to ${plan.name}`}
      className={buttonClass("secondary", "sm", className)}
    >
      <KeyRound aria-hidden />
      Sign in
    </Link>
  );
}
