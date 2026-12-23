import { createServer, type AddressInfo } from "node:net";
import { get } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { getRequestListener } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { openFactory, until } from "../../../e2e/world.ts";
import { createApp } from "../app.ts";
import { createAuth } from "../auth/auth.ts";
import { member } from "../db/auth-schema.ts";
import { newSecret } from "../domain/core.ts";
import { invite, acceptInvitation } from "../domain/organizations.ts";
import { workspaceServer } from "./server.ts";

// Optional: needs upstream Playwright, Chromium and the branded engine build.
const output = process.env.SHIFT_WORKSPACE_SCREENS;
const factory = output ? await openFactory(45) : null;
test.skipIf(!output)("real engine, chat, shell, reconnect and loss of access", async () => {
  const { hub, org } = factory!;
  const engine = resolve(import.meta.dirname, "../../../deploy/engine/brand/dist/bin.mjs");
  const { chromium } = createRequire(
    resolve(import.meta.dirname, "../../../../apps/web/package.json"),
  )("playwright");
  const browser = await chromium.launch();
  mkdirSync(output!, { recursive: true });
  const clients = new Set<import("node:net").Socket>();

  const port = await new Promise<number>((done) => {
    const socket = createServer().listen(0, "127.0.0.1", () => {
      const port = (socket.address() as AddressInfo).port;
      socket.close(() => done(port));
    });
  });
  const url = "http://127.0.0.1:" + port;
  const config = {
    ...hub.config,
    SHIFT_URL: url,
    SHIFT_WORKSPACE_DOMAIN: "localhost",
  };
  const api = { ...hub, config };
  const auth = createAuth(config, hub.db);
  const server = workspaceServer(api, auth, getRequestListener(createApp(api, auth).fetch));
  server.on("connection", (s) => {
    clients.add(s);
    s.on("close", () => clients.delete(s));
  });
  server.listen(port, "127.0.0.1");
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  async function login(p: typeof page, name: string) {
    const email = name.toLowerCase() + "@example.test",
      password = newSecret("sample");
    const { link } = await invite(hub, org.owner, { email, role: "member" });
    await acceptInvitation(hub, {
      email,
      name,
      password,
      token: new URLSearchParams(new URL(link).hash.slice(1)).get("token")!,
    });
    const signed = await p.request.post(url + "/api/auth/sign-in/email", {
      headers: { origin: url },
      data: { email, password },
    });
    expect(signed.status()).toBe(200);
    return (await signed.json()).user.id;
  }
  const screenshot = (name: string) => page.screenshot({ path: output + "/" + name + ".png" });
  try {
    const user = await login(page, "Alice");
    const stranger = await browser.newPage();
    await login(stranger, "Bob");
    await factory!.node("workspaces", { SHIFT_ENGINE: engine, SHIFT_TUNNEL_HUBS: url });
    const { id } = await factory!.start([{ say: "The ledger is ready for review." }], {
      interactive: true,
    });
    await until("interactive engine", async () => (await factory!.job(id)).state === "waiting");
    const response = await page.request.post(url + "/api/v1/jobs/" + id + "/workspace", {
      headers: { origin: url },
    });
    expect(response.status()).toBe(200);
    const link = (await response.json()).url;
    const host = new URL(link).origin;
    async function refused(target: string) {
      const denial = stranger.waitForResponse((r: { status(): number }) => r.status() === 403, {
        timeout: 5000,
      });
      await stranger.goto(target, { waitUntil: "commit" });
      await denial;
    }
    await refused(link);
    let connected = 0,
      closed = 0;
    const latencies: number[] = [];
    let sent = 0;
    page.on(
      "websocket",
      (ws: { on(name: string, listener: (frame: { payload: string | Buffer }) => void): void }) => {
        connected++;
        ws.on("close", () => closed++);
        ws.on("framesent", ({ payload }) => {
          if (String(payload).includes("terminal.write") && String(payload).includes('"z"'))
            sent = performance.now();
        });
        ws.on("framereceived", ({ payload }) => {
          if (sent && String(payload).includes('"z"')) {
            latencies.push(performance.now() - sent);
            sent = 0;
          }
        });
      },
    );
    page.on("response", (r: { status(): number; url(): string }) => {
      if (r.status() >= 400) console.log(r.status(), new URL(r.url()).pathname);
    });
    page.on("pageerror", (e: Error) => console.log(e.message.slice(0, 120)));
    await page.goto(link, { waitUntil: "commit" });
    const transcript = page.getByText("The ledger is ready for review.", { exact: false }).first();
    await transcript.waitFor({ timeout: 30000 });
    await screenshot("chat");
    expect(await page.title()).toContain("Lictory Shift");
    const shown = await page.locator("body").innerText();
    expect(shown).toMatch(/Unofficial fork of T3\sCode/);
    expect(shown.replace(/Unofficial fork of T3\sCode/, "")).not.toMatch(/\bT3\b/);
    expect((await page.request.get(host + "/notices.txt")).status()).toBe(200);
    // What an agent's page could try: send the work elsewhere, or call Shift as the viewer.
    const blocked = await page.evaluate(
      async (targets: string[]) => {
        const seen: string[] = [];
        document.addEventListener("securitypolicyviolation", (e) => seen.push(e.blockedURI));
        for (const target of targets)
          await fetch(target, { credentials: "include", mode: "no-cors" }).catch(() => {});
        await new Promise((done) => setTimeout(done, 100));
        return seen.map((uri) => new URL(uri).origin);
      },
      [url + "/api/v1/jobs", "https://collect.example.org/"],
    );
    expect(blocked).toEqual([url, "https://collect.example.org"]);
    await refused(link);
    const compose = page.locator('[data-testid="composer-editor"]').last();
    await compose.click();
    await page.keyboard.type("Check the rounding");
    await page.keyboard.press("Enter");
    await page
      .getByText(/Heard:.*rounding/)
      .first()
      .waitFor({ timeout: 15000 });
    await screenshot("reply");
    await page.getByLabel("Toggle terminal drawer", { exact: true }).first().click();
    await page.waitForTimeout(1400);

    await page.keyboard.type("echo ");
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("z");
      await page.waitForTimeout(100);
    }
    await page.keyboard.press("Enter");
    await page.waitForTimeout(600);
    await screenshot("terminal");
    writeFileSync(output + "/latency.json", JSON.stringify({ echoMs: latencies }));
    expect(latencies.length).toBeGreaterThan(4);
    expect((await factory!.events(id)).filter((e) => e.type === "person_message")).toHaveLength(1);
    const before = connected;
    for (const socket of clients) socket.destroy();
    await until("reconnect", () => connected > before && connected > closed, 20000);
    await page.reload();
    await transcript.waitFor();
    await screenshot("reconnected");
    const other = await factory!.start([{ say: "Another workspace" }], { interactive: true });
    const cookie = (await page.context().cookies(host))[0];
    expect(cookie.httpOnly).toBe(true);
    const wrong = await new Promise((done) =>
      get(
        url + "/",
        {
          headers: {
            host: new URL(host.replace(id, other.id)).host,
            cookie: cookie.name + "=" + cookie.value,
          },
        },
        (r) => {
          r.resume();
          done(r.statusCode);
        },
      ),
    );
    expect(wrong).toBe(403);
    const wasClosed = closed;
    const revokedAt = performance.now();
    await hub.db.update(member).set({ role: "viewer" }).where(eq(member.userId, user));
    await until("revoked", () => closed > wasClosed, 6500);
    writeFileSync(
      output + "/latency.json",
      JSON.stringify({ echoMs: latencies, revocationMs: performance.now() - revokedAt }),
    );
    expect((await page.goto(host)).status()).toBe(403);
    await screenshot("revoked");
  } catch (error) {
    await screenshot("failure").catch(() => {});
    console.log(
      "page",
      await page
        .locator("body")
        .innerText({ timeout: 1000 })
        .then(
          (s: string) => s.slice(0, 620),
          () => "unavailable",
        ),
    );
    throw error;
  } finally {
    await browser.close();
    server.close();
    for (const socket of clients) socket.destroy();
  }
});
