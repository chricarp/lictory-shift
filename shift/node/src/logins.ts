import { z } from "zod";
import { codingTools, type signInOpen } from "@lictory/shift-contracts";
import type { Sandbox } from "./sandbox/sandbox.ts";

// What each coding tool keeps of a sign-in to a plan, and how to ask it whether that still works. All
// of it runs the vendor's own program, unmodified, and none of it uses a model.

export type PlanTool = z.output<typeof signInOpen>["tool"];
type File = { path: string; text: string };
/** `login`: what to keep, which the program may have renewed. */
export type Seen =
  | { state: "signed_in"; login: string; id: string; account: string; until: string | null }
  | { state: "ended" }
  /** Nobody knows, for example because the vendor was not reached. */
  | { state: "unknown"; login: string };

type Login = {
  /** Below the home folder. The only file that is ever taken out of a sandbox. */
  file: string;
  signIn: string;
  /** Null: it has no command for it. */
  signOut: string | null;
  /** What the program needs beside it. */
  beside: File[];
  /** The program gets new tokens by itself, and the old ones stop working. */
  renews: boolean;
  /**
   * Ours, with the tokens a job's copy has in their place. Nothing else of that copy is looked at, so a
   * job can leave nothing but tokens. Null: it has no others, or is no login any more.
   */
  renewed(ours: string, theirs: string): string | null;
  /** What must not get into a log or a repository. */
  tokens(login: string): string[];
  /** Asks the program. `renew`: it gets new tokens first, and only the vendor can say whose they are. */
  look(sandbox: Sandbox, login: string, renew: boolean): Promise<Seen>;
};

const token = z
  .string()
  .min(8)
  .max(8192)
  .regex(/^[\x21-\x7e]+$/);
const words = z.string().min(1).max(200);
const date = z.number().min(0).max(8.64e15);
function parse<T extends z.ZodType>(shape: T, text: string | null): z.output<T> | null {
  try {
    return shape.safeParse(JSON.parse(text ?? "")).data ?? null;
  } catch {
    return null;
  }
}

/** The programs would replace themselves. */
export const quiet = { DISABLE_AUTOUPDATER: "1", COPILOT_AUTO_UPDATE: "false" };
const LOOK_MS = 60_000;

/** Puts a login where the program looks for it, whatever was there. Null: only what it needs beside one. */
export async function place(sandbox: Sandbox, tool: PlanTool, login: string | null): Promise<void> {
  const { file, beside } = logins[tool];
  for (const { path, text } of beside) await put(sandbox, path, text);
  if (login !== null) await put(sandbox, file, login);
}
async function put({ run, paths }: Sandbox, path: string, text: string) {
  const { code, stderr } = await run(
    [
      "sh",
      "-c",
      'umask 077; mkdir -p "${1%/*}" && rm -rf -- "$1" && cat > "$1"',
      "sh",
      `${paths.home}/${path}`,
    ],
    { cwd: paths.root, stdin: text, timeoutMs: LOOK_MS },
  );
  if (code !== 0) throw new Error(`Could not place the sign-in: ${stderr.trim().slice(-300)}`);
}
/** Null: there is none. */
export const taken = (sandbox: Sandbox, tool: PlanTool) => get(sandbox, logins[tool].file);
async function get({ run, paths }: Sandbox, path: string): Promise<string | null> {
  const { code, stdout } = await run(
    [
      "sh",
      "-c",
      '[ -f "$1" ] && [ ! -L "$1" ] && head -c 65536 -- "$1"',
      "sh",
      `${paths.home}/${path}`,
    ],
    { cwd: paths.root, timeoutMs: LOOK_MS },
  );
  return code === 0 && stdout ? stdout : null;
}

/** Talks to a program in lines of JSON: what follows its first answer, and then its second. */
const ask = `
const { spawn } = require("node:child_process");
const [argv, lines] = process.argv.slice(1).map((a) => JSON.parse(a));
const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
child.on("error", () => process.exit(2)).on("exit", () => process.exit(3));
child.stdin.on("error", () => {});
const say = (line) => child.stdin.write(JSON.stringify(line) + "\\n");
let text = "";
child.stdout.setEncoding("utf8").on("data", (more) => {
  const all = (text += more).split("\\n");
  text = all.pop();
  for (const line of all) {
    let said;
    try { said = JSON.parse(line); } catch { continue; }
    if (said.method) continue;
    if (said.id === 1) lines.slice(1).forEach(say);
    if (said.id === 2) process.stdout.write(line, () => { child.kill("SIGKILL"); process.exit(0); });
  }
});
say(lines[0]);
`;
const answer = z.looseObject({
  result: z.looseObject({ account: z.unknown().optional() }).optional(),
  error: z.looseObject({ code: z.number() }).optional(),
});
async function answered(sandbox: Sandbox, argv: string[], lines: object[]) {
  const { code, stdout } = await sandbox.run(
    [sandbox.engine[0]!, "-e", ask, JSON.stringify(argv), JSON.stringify(lines)],
    { cwd: sandbox.paths.root, timeoutMs: LOOK_MS, env: quiet },
  );
  return code === 0 ? parse(answer, stdout) : null;
}

// ------------------------------------------------------------------ Claude

const claudeLogin = z.looseObject({
  claudeAiOauth: z.looseObject({
    accessToken: token,
    refreshToken: token,
    expiresAt: date,
    refreshTokenExpiresAt: date.nullish(),
  }),
});
const claudeState = z.looseObject({
  oauthAccount: z.looseObject({
    accountUuid: words,
    organizationUuid: words.nullish(),
    emailAddress: words,
  }),
});
const claude: Login = {
  file: ".claude/.credentials.json",
  signIn: "claude auth login",
  signOut: "claude auth logout",
  beside: [{ path: ".claude.json", text: '{"hasCompletedOnboarding":true}' }],
  renews: true,
  renewed(ours, theirs) {
    const before = parse(claudeLogin, ours);
    const after = parse(claudeLogin, theirs)?.claudeAiOauth;
    if (!before || !after) return null;
    const { accessToken, refreshToken, expiresAt, refreshTokenExpiresAt } = after;
    if (claude.tokens(ours).join() === [accessToken, refreshToken].join()) return null;
    return JSON.stringify({
      ...before,
      claudeAiOauth: {
        ...before.claudeAiOauth,
        accessToken,
        refreshToken,
        expiresAt,
        ...(refreshTokenExpiresAt && { refreshTokenExpiresAt }),
      },
    });
  },
  tokens(login) {
    const known = parse(claudeLogin, login)?.claudeAiOauth;
    return known ? [known.accessToken, known.refreshToken] : [];
  },
  async look(sandbox, login, renew) {
    const known = parse(claudeLogin, login);
    if (!known) return { state: "ended" };
    // It believes the account that stands here. Without one it asks whose the tokens are.
    const { accountUuid, organizationUuid, ...bare } = known.claudeAiOauth;
    const claudeAiOauth = { ...bare, ...(renew && { expiresAt: 1 }) };
    await place(sandbox, "claude", JSON.stringify({ ...known, claudeAiOauth }));
    const { code } = await sandbox.run(["claude", "auth", "status", "--json"], {
      cwd: sandbox.paths.root,
      timeoutMs: LOOK_MS,
      env: quiet,
    });
    const text = await get(sandbox, claude.file);
    const now = parse(claudeLogin, text)?.claudeAiOauth;
    // Refused, it empties the tokens.
    if (!now) return code === 0 || code === 1 ? { state: "ended" } : { state: "unknown", login };
    const kept = JSON.stringify({
      ...known,
      claudeAiOauth: {
        ...now,
        ...(now.expiresAt === 1 && { expiresAt: known.claudeAiOauth.expiresAt }),
        ...(accountUuid !== undefined && { accountUuid }),
        ...(organizationUuid !== undefined && { organizationUuid }),
      },
    });
    const who = parse(claudeState, await get(sandbox, ".claude.json"))?.oauthAccount;
    if (!who || (renew && now.expiresAt === 1)) return { state: "unknown", login: kept };
    return {
      state: "signed_in",
      login: kept,
      id: `${who.accountUuid}/${who.organizationUuid ?? ""}`,
      account: who.emailAddress,
      until: now.refreshTokenExpiresAt ? new Date(now.refreshTokenExpiresAt).toISOString() : null,
    };
  },
};

// ------------------------------------------------------------------- Codex

const codexLogin = z.looseObject({
  tokens: z.looseObject({ id_token: token, access_token: token, refresh_token: token }),
  last_refresh: z.string().max(40).nullish(),
});
const codexClaims = z.looseObject({
  email: words.nullish(),
  "https://api.openai.com/profile": z.looseObject({ email: words }).nullish(),
  "https://api.openai.com/auth": z.looseObject({
    chatgpt_account_id: words,
    chatgpt_user_id: words.nullish(),
  }),
});
/** Whose a token is. Only worth something for one that came from the vendor just now. */
function claimed(jwt: string) {
  const claims = parse(
    codexClaims,
    Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"),
  );
  if (!claims) return null;
  const { chatgpt_account_id: account, chatgpt_user_id: user } =
    claims["https://api.openai.com/auth"];
  const email = claims.email ?? claims["https://api.openai.com/profile"]?.email;
  return { id: `${account}/${user ?? ""}`, account: email ?? account };
}
const codex: Login = {
  file: ".codex/auth.json",
  signIn: "codex login --device-auth",
  signOut: "codex logout",
  beside: [],
  renews: true,
  renewed(ours, theirs) {
    const before = parse(codexLogin, ours);
    const after = parse(codexLogin, theirs);
    if (!before || !after) return null;
    const { id_token, access_token, refresh_token } = after.tokens;
    if (codex.tokens(ours).join() === [id_token, access_token, refresh_token].join()) return null;
    return JSON.stringify({
      ...before,
      tokens: { ...before.tokens, id_token, access_token, refresh_token },
      last_refresh: new Date().toISOString(),
    });
  },
  tokens(login) {
    const known = parse(codexLogin, login)?.tokens;
    return known ? [known.id_token, known.access_token, known.refresh_token] : [];
  },
  async look(sandbox, login, renew) {
    const known = parse(codexLogin, login);
    if (!known) return { state: "ended" };
    let kept = login;
    let fresh = [known.tokens.id_token];
    if (renew) {
      await place(sandbox, "codex", login);
      const said = await answered(
        sandbox,
        ["codex", "app-server"],
        [
          {
            id: 1,
            method: "initialize",
            params: { clientInfo: { name: "lictory-shift", version: "1" } },
          },
          { method: "initialized" },
          { id: 2, method: "account/read", params: { refreshToken: true } },
        ],
      );
      if (said?.result && said.result.account === null) return { state: "ended" };
      kept = codex.renewed(login, (await get(sandbox, codex.file)) ?? "") ?? login;
      const { id_token, access_token } = parse(codexLogin, kept)!.tokens;
      fresh = [
        ...(id_token !== known.tokens.id_token ? [id_token] : []),
        ...(access_token !== known.tokens.access_token ? [access_token] : []),
      ];
    }
    const who = fresh.map(claimed).find((w) => w);
    return who
      ? { state: "signed_in", login: kept, ...who, until: null }
      : { state: "unknown", login: kept };
  },
};

// ----------------------------------------------------------------- Copilot

const copilotLogin = z.looseObject({
  authTokens: z.record(z.string(), z.looseObject({ token })),
  lastLoggedInUser: z.looseObject({ host: words, login: words }),
});
/** Two lines of comments come before the JSON. */
const uncommented = (text: string) => text.replace(/^\s*\/\/.*$/gm, "");
const copilot: Login = {
  file: ".copilot/config.json",
  signIn: "copilot login --device-code",
  signOut: null,
  // Without a keychain it would not keep the login at all.
  beside: [{ path: ".copilot/settings.json", text: '{"storeTokenPlaintext":true}' }],
  renews: false,
  renewed: () => null,
  tokens: (login) =>
    Object.values(parse(copilotLogin, uncommented(login))?.authTokens ?? {}).map((t) => t.token),
  async look(sandbox, login) {
    const known = parse(copilotLogin, uncommented(login));
    if (!known || !Object.keys(known.authTokens).length) return { state: "ended" };
    await place(sandbox, "copilot", login);
    const said = await answered(
      sandbox,
      ["copilot", "--acp", "--stdio"],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: { cwd: sandbox.paths.tmp, mcpServers: [] },
        },
      ],
    );
    const { host, login: name } = known.lastLoggedInUser;
    if (said?.result)
      return { state: "signed_in", login, id: `${host}/${name}`, account: name, until: null };
    // It says the same when it cannot reach GitHub.
    if (said?.error?.code !== -32000 || !(await reaches(sandbox, "https://api.github.com/")))
      return { state: "unknown", login };
    return { state: "ended" };
  },
};
const reaches = async (sandbox: Sandbox, url: string) =>
  (
    await sandbox.run(
      [
        sandbox.engine[0]!,
        "-e",
        "fetch(process.argv[1]).then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))",
        url,
      ],
      { cwd: sandbox.paths.root, timeoutMs: 30_000 },
    )
  ).code === 0;

export const logins: Record<PlanTool, Login> = { claude, codex, copilot };
export const planOf = (tool: PlanTool) => codingTools[tool].plan;
