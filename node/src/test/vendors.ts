import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished } from "vitest";

// Programs that sign in, renew and end as the real three do, with accounts that do not exist. What the
// vendors would know is in a file beside them.

type Vendor = {
  /** Whose a token that works is. */
  tokens: Record<string, string>;
  /** Nobody answers. */
  away: boolean;
  /** Who said yes in a browser. */
  approved: string | null;
};

const program = (tool: string, state: string) => `#!${process.execPath}
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
const args = process.argv.slice(2).join(" ");
const state = ${JSON.stringify(state)};
const vendor = () => JSON.parse(readFileSync(state, "utf8"));
const home = (path) => process.env.HOME + "/" + path;
const read = (path) => existsSync(home(path)) ? JSON.parse(readFileSync(home(path), "utf8").replace(/^\\/\\/.*$/gm, "")) : null;
const write = (path, value) => { mkdirSync(dirname(home(path)), { recursive: true }); writeFileSync(home(path), (path.endsWith("config.json") ? "// This file is managed automatically.\\n" : "") + JSON.stringify(value)); };
const issue = (who, kind) => { const v = vendor(); const token = kind + "-" + who + "-" + Math.random().toString(36).slice(2) + Date.now(); v.tokens[token] = who; writeFileSync(state, JSON.stringify(v)); return token; };
const revoke = (...tokens) => { const v = vendor(); for (const t of tokens) delete v.tokens[t]; writeFileSync(state, JSON.stringify(v)); };
const jwt = (who) => "e30." + Buffer.from(JSON.stringify({ email: who + "@example.test", n: Math.random(), "https://api.openai.com/auth": { chatgpt_account_id: "acc-" + who, chatgpt_user_id: "user-" + who } })).toString("base64url") + ".c2ln";
const lines = (each) => { let text = ""; process.stdin.setEncoding("utf8").on("data", (d) => { const all = (text += d).split(/[\\r\\n]/); text = all.pop(); all.filter(Boolean).forEach(each); }); };
const approval = (then) => setInterval(() => { const { approved } = vendor(); if (approved) { then(approved); process.exit(0); } }, 50);
const answer = (id, body) => process.stdout.write(JSON.stringify({ id, ...body }) + "\\n");
const CLAUDE = ".claude/.credentials.json", CODEX = ".codex/auth.json", COPILOT = ".copilot/config.json";
const renew = (who, old) => { revoke(old); return issue(who, "refresh"); };
const run = {
  "claude auth login"() {
    process.stdout.write("Opening browser to sign in\\r\\nIf it did not open, visit: https://claude.ai/oauth/authorize?code=true&state=made-up\\r\\nPaste code here if prompted > ");
    lines((code) => {
      const who = /^code-([a-z]+)$/.exec(code.trim())?.[1];
      if (!who) { console.log("Invalid code."); process.exit(1); }
      write(CLAUDE, { claudeAiOauth: { accessToken: issue(who, "access"), refreshToken: issue(who, "refresh"), expiresAt: Date.now() + 28800000, refreshTokenExpiresAt: Date.now() + 30 * 86400000, scopes: ["user:inference"], subscriptionType: "max", accountUuid: "acc-" + who, organizationUuid: "org-" + who } });
      console.log("Login successful."); process.exit(0);
    });
  },
  "claude auth status --json"() {
    const file = read(CLAUDE), login = file?.claudeAiOauth, v = vendor();
    if (!login?.accessToken) process.exit(1);
    if (login.expiresAt < Date.now() && !v.away) {
      const who = v.tokens[login.refreshToken];
      if (who) Object.assign(login, { accessToken: issue(who, "access"), refreshToken: renew(who, login.refreshToken), expiresAt: Date.now() + 28800000 });
      else Object.assign(login, { accessToken: "", refreshToken: "", expiresAt: 0 });
      write(CLAUDE, file);
    }
    const known = read(".claude.json") ?? {}, who = vendor().tokens[login.accessToken];
    if (!known.oauthAccount && !v.away && who) write(".claude.json", { ...known, oauthAccount: { accountUuid: login.accountUuid ?? "acc-" + who, organizationUuid: login.organizationUuid ?? "org-" + who, emailAddress: who + "@example.test" } });
    console.log(JSON.stringify({ loggedIn: true }));
  },
  "claude auth logout"() { const { accessToken, refreshToken } = read(CLAUDE).claudeAiOauth; revoke(accessToken, refreshToken); },
  "codex login --device-auth"() {
    console.log("Open https://auth.openai.com/codex/device and enter MADE-UPCODE");
    approval((who) => write(CODEX, { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: jwt(who), access_token: jwt(who), refresh_token: issue(who, "refresh"), account_id: "acc-" + who }, last_refresh: new Date().toISOString() }));
  },
  "codex app-server"() {
    lines((line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") { console.log('{"method":"configWarning","params":{}}'); answer(id, { result: {} }); }
      if (method !== "account/read" || vendor().away) return;
      const file = read(CODEX), who = vendor().tokens[file.tokens.refresh_token];
      if (!who) return answer(id, { result: { account: null } });
      Object.assign(file.tokens, { id_token: jwt(who), access_token: jwt(who), refresh_token: renew(who, file.tokens.refresh_token) });
      write(CODEX, file);
      answer(id, { result: { account: { type: "chatgpt" } } });
    });
  },
  "codex logout"() { revoke(read(CODEX).tokens.refresh_token); },
  "copilot login --device-code"() {
    console.log("To authenticate, visit https://github.com/login/device and enter code MADE-UP.");
    approval((who) => { if (read(".copilot/settings.json")?.storeTokenPlaintext) write(COPILOT, { authTokens: { ["https://github.com:" + who]: { token: issue(who, "gho") } }, loggedInUsers: [{ host: "https://github.com", login: who }], lastLoggedInUser: { host: "https://github.com", login: who } }); });
  },
  "copilot --acp --stdio"() {
    lines((line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") answer(id, { result: {} });
      if (method === "session/new") { const v = vendor(); answer(id, !v.away && Object.values(read(COPILOT)?.authTokens ?? {}).some((t) => v.tokens[t.token]) ? { result: { sessionId: "s" } } : { error: { code: -32000, message: "Authentication required" } }); }
    });
  },
}[${JSON.stringify(tool)} + " " + args];
if (!run) { console.error("Invalid command format."); process.exit(1); }
run();
`;

/** Puts them first on the path of this test's sandboxes. */
export function vendors(dir: string) {
  const state = join(dir, "vendor.json");
  const bin = join(dir, "vendors");
  mkdirSync(bin, { recursive: true });
  const read = () => JSON.parse(readFileSync(state, "utf8")) as Vendor;
  const set = (over: Partial<Vendor>) =>
    writeFileSync(state, JSON.stringify({ tokens: {}, away: false, approved: null, ...over }));
  set({});
  for (const tool of ["claude", "codex", "copilot"])
    writeFileSync(join(bin, tool), program(tool, state), { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  onTestFinished(() => void (process.env.PATH = before));
  return {
    bin,
    /** Tokens that work, by whose they are. */
    get tokens() {
      return read().tokens;
    },
    set: (over: Partial<Vendor>) => set({ ...read(), ...over }),
    /** Every login is refused from now on. */
    refuseAll: () => set({ ...read(), tokens: {} }),
    issue(who: string, kind = "refresh"): string {
      const token = `${kind}-${who}-${Math.random().toString(36).slice(2)}`;
      set({ ...read(), tokens: { ...read().tokens, [token]: who } });
      return token;
    },
  };
}
