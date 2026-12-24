import { createDecipheriv, createECDH, createHmac, hkdfSync } from "node:crypto";
import { createServer } from "node:http";
import { createServer as smtpServer, type Server } from "node:net";
import { once } from "node:events";
import { afterAll, expect, test, vi } from "vitest";
import { type Preferences, type Receiver } from "@lictory/shift-contracts/notifications";
import { addMember, addOrganization, addNode, openWorld } from "../test/world.ts";
import { startJob } from "../domain/jobs.ts";
import { changeMember } from "../domain/organizations.ts";
import { scanNotifications, notify, localTime } from "../domain/notify.ts";
import { drainOutbox } from "../worker/outbox.ts";
import { addChannel, changeChannel, listChannels } from "./channels.ts";
import { vapid } from "./push.ts";
import { guardedFetch } from "../auth/network.ts";
import { jobRequest } from "../db/schema.ts";

vi.mock(import("../auth/network.ts"), async (original) => ({
  ...(await original()),
  guardedFetch: vi.fn(),
}));

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  afterAll(() => {
    server.close();
  });
  return "127.0.0.1:" + (server.address() as { port: number }).port;
}
const inbox: string[] = [];
const smtp = await listen(
  smtpServer((socket) => {
    socket.write("220 shift.test ESMTP\r\n");
    let buf = "",
      data = false;
    socket.on("data", (chunk) => {
      buf += chunk.toString();
      if (data && !buf.endsWith("\r\n.\r\n")) return;
      if (data) {
        inbox.push(buf);
        data = false;
        socket.write("250 OK\r\n");
      } else if (buf.startsWith("DATA")) {
        data = true;
        socket.write("354 Send it\r\n");
      } else if (buf.startsWith("QUIT")) socket.end("221 Bye\r\n");
      else socket.write("250 OK\r\n");
      buf = "";
    });
  }),
);
const received: { body: Buffer; signature?: string; authorization?: string }[] = [];
const server = await listen(
  createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    received.push({
      body: Buffer.concat(body),
      signature: req.headers["x-shift-signature"] as string,
      authorization: req.headers.authorization,
    });
    res.writeHead(201);
    res.end();
  }),
);
vi.mocked(guardedFetch).mockImplementation((_config, url, init) =>
  fetch("http://" + server + url.pathname, init),
);
const { hub, sql } = await openWorld({
  SHIFT_SMTP_URL: "smtp://" + smtp,
  SHIFT_SMTP_FROM: "shift@example.test",
});
const prefs: Preferences = {
  mine: true,
  kinds: ["question", "permission", "failed", "merged", "completed"],
  quiet: null,
  report: null,
  zone: "UTC",
};
const secret = "synthetic-notification-signing-key";
const webhook = {
  method: "webhook",
  url: "https://hook.test/private",
  secret,
  projectId: null,
} as const;
async function scan() {
  await sql`update notification set run_at=now()`;
  await Promise.all([scanNotifications(hub), scanNotifications(hub)]);
}
const drain = () => drainOutbox(hub, { notify }, 100);
test("answers and membership changes cancel queued notifications, secrets never become payloads", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const colleague = await addMember(hub, organizationId, "member");
  const other = await addOrganization(hub);
  const { id } = await addChannel(hub, owner, { ...webhook, projectId: project.id }, prefs);
  await expect(changeChannel(hub, other.owner, id, "test")).rejects.toMatchObject({
    kind: "not_found",
  });
  await expect(addChannel(hub, colleague, webhook, prefs)).rejects.toMatchObject({
    kind: "forbidden",
  });
  expect(JSON.stringify(await listChannels(hub, owner))).not.toContain("private");
  await addChannel(hub, colleague, { method: "email" }, { ...prefs, mine: false });
  const { job } = await startJob(hub, owner, {
    projectId: project.id,
    title: "private",
    task: "private",
  });
  const ask = async (id: string) =>
    hub.db.insert(jobRequest).values({
      id,
      organizationId,
      jobId: job.id,
      generation: 0,
      externalId: id,
      kind: "permission",
      title: "private command",
      options: [],
    });
  const before = received.length;
  await ask("first");
  await scan();
  await sql`update job_request set state='answered' where id='first'`;
  await drain();
  expect(received.length).toBe(before);
  await ask("second");
  await scan();
  await changeMember(hub, owner, colleague.userId, null);
  await drain();
  await scan();
  await drain();
  expect(inbox).toHaveLength(0);
  expect(received).toHaveLength(before + 1);
  const { body, signature } = received.at(-1)!;
  expect(signature).toBe("sha256=" + createHmac("sha256", secret).update(body).digest("hex"));
  expect(JSON.parse(body.toString())).toMatchObject({
    kind: "permission",
    items: [{ requestId: "second", jobId: job.id }],
  });
  expect(body.toString()).not.toContain("private");
  await changeChannel(hub, owner, id, "remove");
});
test("one email per failure cause, then one local morning report even with two workers", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const { id: empty } = await addChannel(
    hub,
    owner,
    { method: "email" },
    { ...prefs, report: "00:00" },
  );
  await sql`update notification set created_at=now()-interval '2 days' where id=${empty}`;
  await scan();
  await drain();
  expect(inbox).toHaveLength(0);
  await changeChannel(hub, owner, empty, "remove");
  const { id } = await addChannel(hub, owner, { method: "email" }, { ...prefs, report: "00:00" });
  for (let i = 0; i < 2; i++)
    await startJob(hub, owner, { projectId: project.id, title: "private", task: "private" });
  await sql`update job set state='failed',cause='setup',state_since=now() where organization_id=${organizationId}`;
  await sql`update notification set created_at=now()-interval '2 days' where id=${id}`;
  await scan();
  await drain();
  await scan();
  await drain();
  expect(inbox).toHaveLength(2);
  for (const mail of inbox) {
    expect(mail).not.toContain("private");
    expect(mail).toContain("PAY-1");
    expect(mail).toContain("PAY-2");
    expect(mail).toContain(owner.userId + "@example.test");
  }
  await changeChannel(hub, owner, id, "remove");
});
test("A Web Push endpoint can decrypt a test, and the hub reuses its signing key", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const browser = createECDH("prime256v1");
  const pub = browser.generateKeys(),
    auth = Buffer.alloc(16, 7);
  const to: Receiver = {
    method: "push",
    endpoint: "https://push.test/test",
    keys: { auth: auth.toString("base64url"), p256dh: pub.toString("base64url") },
  };
  const { id } = await addChannel(hub, owner, to, prefs);
  const key = await vapid(hub, organizationId);
  await changeChannel(hub, owner, id, "test");
  const { body, authorization } = received.at(-1)!;
  expect(authorization).toContain("k=" + key.getPublicKey().toString("base64url"));
  const remote = body.subarray(21, 86);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), pub, remote]);
  const ikm = hkdfSync("sha256", browser.computeSecret(remote), auth, info, 32);
  const derive = (s: string, n: number) =>
    Buffer.from(hkdfSync("sha256", ikm, body.subarray(0, 16), "Content-Encoding: " + s + "\0", n));
  const decipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  decipher.setAuthTag(body.subarray(-16));
  const payload = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
  expect(payload.at(-1)).toBe(2);
  expect(JSON.parse(payload.subarray(0, -1).toString()).link).toBe(
    "http://shift.test/settings/notifications",
  );
  await changeChannel(hub, owner, id, "remove");
});
test("a machine incident, both budget thresholds and a connection recovery each alert once", async () => {
  const { owner, organizationId, project, poolId } = await addOrganization(hub);
  const { node } = await addNode(hub, owner, poolId);
  const { id } = await addChannel(hub, owner, webhook, {
    ...prefs,
    kinds: ["machine", "budget", "connection"],
  });
  const start = received.length;
  await sql`update machine set refusing=true where id=${node.id}`;
  await sql`insert into budget(id,organization_id,project_id,period,limit_tokens) values('day',${organizationId},${project.id},'day',100)`;
  await sql`insert into usage_total(organization_id,project_id,day,agent_id,input_tokens,cached_input_tokens,cache_write_tokens,output_tokens,cost_micro_usd,calls,unpriced,estimated) values(${organizationId},${project.id},current_date,${project.defaultAgentId},80,0,0,0,0,1,0,0)`;
  await sql`insert into connection(id,organization_id,kind,name,config) values('host',${organizationId},'github','Code','{}')`;
  await sql`insert into breaker(organization_id,kind,key,cause,text,since,failures,until) values(${organizationId},'host','host','host','private',now(),1,now())`;
  await scan();
  await drain();
  await scan();
  await drain();
  await sql`delete from breaker where organization_id=${organizationId}`;
  await sql`update usage_total set input_tokens=100 where organization_id=${organizationId}`;
  await scan();
  await drain();
  await scan();
  await drain();
  expect(
    received
      .slice(start)
      .map((r) => JSON.parse(r.body.toString()).kind)
      .toSorted(),
  ).toEqual(["budget", "budget", "connection", "connection", "machine"]);
  await changeChannel(hub, owner, id, "remove");
});
test("quiet hours wrap midnight in the chosen zone", () => {
  const settings = {
    ...prefs,
    report: "08:00",
    zone: "America/New_York",
    quiet: { start: "22:00", end: "07:00" },
  };
  expect(localTime(new Date("2026-03-08T06:55:00Z"), settings).silent).toBe(true);
  expect(localTime(new Date("2026-03-08T12:00:00Z"), settings)).toMatchObject({
    silent: false,
    due: true,
    day: "2026-03-08",
  });
});
test("chat formats stay inert and a refused test leaves no credentials in the error", async () => {
  const { owner, project } = await addOrganization(hub);
  for (const method of ["slack", "teams"] as const) {
    const { id } = await addChannel(
      hub,
      owner,
      { method, url: webhook.url, projectId: project.id },
      prefs,
    );
    vi.mocked(guardedFetch).mockRejectedValueOnce(new Error(webhook.url));
    await expect(changeChannel(hub, owner, id, "test")).rejects.toMatchObject({
      kind: "unavailable",
    });
    expect(JSON.stringify(await listChannels(hub, owner))).not.toContain("private");
    await changeChannel(hub, owner, id, "test");
    expect((await listChannels(hub, owner)).channels[0]!.problem).toBeNull();
    const body = JSON.parse(received.at(-1)!.body.toString());
    if (method === "slack") expect(body.mrkdwn).toBe(false);
    else expect(body.attachments[0].content.actions[0].type).toBe("Action.OpenUrl");
    await changeChannel(hub, owner, id, "remove");
  }
});

test("the project channel follows a change by head and drops an obsolete review", async () => {
  const { owner, project, organizationId } = await addOrganization(hub, {
    policy: { mergeBy: "shift" },
  });
  const { id } = await addChannel(
    hub,
    owner,
    { ...webhook, projectId: project.id },
    { ...prefs, kinds: ["change_ready", "change_blocked", "merged", "completed", "schedule"] },
  );
  const { job } = await startJob(hub, owner, {
    projectId: project.id,
    title: "private",
    task: "private",
  });
  const start = received.length;
  await sql`update job set state='completed',state_since=now() where id=${job.id}`;
  await sql`update change set state='open',head_sha=repeat('a',40),number=22,observed_at=now() where job_id=${job.id}`;
  await scan();
  await sql`update change set merge_issue='private conflict' where job_id=${job.id}`;
  await drain();
  await scan();
  await drain();
  await sql`update change set merge_issue=null,head_sha=repeat('b',40) where job_id=${job.id}`;
  await scan();
  await drain();
  await scan();
  await drain();
  await sql`update change set state='merged',merged_at=now() where job_id=${job.id}`;
  await sql`insert into schedule(id,organization_id,project_id,title,task,cron,time_zone,owner_user_id,problem)
 values('morning',${organizationId},${project.id},'private','private','0 8 * * *','UTC',${owner.userId},'private')`;
  await scan();
  await drain();
  await scan();
  await drain();
  const slice = received.slice(start);
  expect(slice.map((r) => JSON.parse(r.body.toString()).kind).toSorted()).toEqual([
    "change_blocked",
    "change_ready",
    "completed",
    "merged",
    "schedule",
  ]);
  for (const event of slice) expect(event.body.toString()).not.toContain("private");
  await changeChannel(hub, owner, id, "remove");
});

test("delivery failures go to another channel once and disappear on recovery", async () => {
  const { owner } = await addOrganization(hub);
  const observer = await addChannel(hub, owner, webhook, { ...prefs, kinds: ["delivery"] });
  const slack = await addChannel(
    hub,
    owner,
    { method: "slack", url: "https://hook.test/chat", projectId: null },
    { ...prefs, kinds: [] },
  );
  const before = received.length;
  const fail = async () => {
    vi.mocked(guardedFetch).mockRejectedValueOnce(new Error("private"));
    await expect(changeChannel(hub, owner, slack.id, "test")).rejects.toMatchObject({
      kind: "unavailable",
    });
    await scan();
  };
  await fail();
  await drain();
  await scan();
  await drain();
  expect(received).toHaveLength(before + 1);
  expect(JSON.parse(received.at(-1)!.body.toString())).toMatchObject({ kind: "delivery" });
  await changeChannel(hub, owner, slack.id, "test");
  await scan();
  await fail();
  await changeChannel(hub, owner, slack.id, "test");
  await drain();
  // Two tests, and the end of the first incident. The second was over before anybody heard of it.
  expect(received).toHaveLength(before + 4);
  expect(JSON.parse(received.at(-1)!.body.toString())).toMatchObject({
    incident: { key: "delivery:channel:" + slack.id, state: "resolved" },
  });
  for (const { id } of [observer, slack]) await changeChannel(hub, owner, id, "remove");
});

test("the company channel survives its creator, from scan through delivery and test", async () => {
  const { owner, organizationId, poolId } = await addOrganization(hub);
  const admin = await addMember(hub, organizationId, "admin");
  const { node } = await addNode(hub, owner, poolId);
  const { id } = await addChannel(hub, admin, webhook, { ...prefs, kinds: ["machine"] });
  await changeMember(hub, owner, admin.userId, "member");
  const start = received.length;
  await sql`update machine set refusing=true where id=${node.id}`;
  await scan();
  await changeMember(hub, owner, admin.userId, null);
  await drain();
  expect(received).toHaveLength(start + 1);
  await changeChannel(hub, owner, id, "test");
  expect(received).toHaveLength(start + 2);
  await changeChannel(hub, owner, id, "remove");
});

test("fleet alerts distinguish updates, forgotten drains, missing tools and unclaimed work", async () => {
  const { owner, poolId, project } = await addOrganization(hub);
  const { node } = await addNode(hub, owner, poolId);
  const { id } = await addChannel(hub, owner, webhook, { ...prefs, kinds: ["machine"] });
  const alerts = async () => {
    const start = received.length;
    await scan();
    await drain();
    return received.slice(start).flatMap((r) => {
      const { incident, items } = JSON.parse(r.body.toString());
      ended.push(...(incident.state === "resolved" ? [incident.key] : []));
      return incident.state === "open" ? [items[0]] : [];
    });
  };
  const ended: string[] = [];
  await sql`update machine set machine=machine || '{"updating":"2"}', refusing=true where id=${node.id}`;
  expect(await alerts()).toEqual([]);
  await sql`update machine set machine=machine-'updating', refusing=false,state='draining' where id=${node.id}`;
  expect(await alerts()).toHaveLength(1);
  await sql`update machine set state='active', machine=machine || '{"harnesses":[]}' where id=${node.id}`;
  const { job } = await startJob(hub, owner, { projectId: project.id, title: "One", task: "Run" });
  expect(await alerts()).toMatchObject([{ jobId: job.id }]);
  await sql`update machine set machine=${JSON.stringify(node.machine)}::jsonb where id=${node.id}`;
  expect(await alerts()).toEqual([]);
  for (let i = 0; i < 2; i++)
    await startJob(hub, owner, { projectId: project.id, title: "More", task: "Run" });
  await sql`update job set state_since=now()-interval '2 hours' where project_id=${project.id}`;
  // A machine is free now, whatever they waited for until now.
  expect(await alerts()).toEqual([]);
  await sql`update machine set last_seen_at=now()-interval '2 minutes' where id=${node.id}`;
  // No machine could reach the hub while it was away.
  await sql`insert into worker_pass(id,at) values('hub-back',now())`;
  expect(await alerts()).toEqual([]);
  await sql`delete from worker_pass where id='hub-back'`;
  // A job that was due just now has not waited for an hour.
  await sql`update job set not_before=now() where id<>${job.id} and project_id=${project.id}`;
  const [away, queue] = (await alerts()).toSorted((a) => (a.jobId ? 1 : -1));
  expect([away.jobId, queue.jobId]).toEqual([undefined, job.id]);
  await sql`update job set not_before=null where project_id=${project.id}`;
  await sql`insert into worker_pass(id,at) values('hub-back',now())`;
  expect(await alerts()).toEqual([]);
  await sql`delete from worker_pass where id='hub-back'`;
  expect(await alerts()).toEqual([]);
  // Once for each. A restart of the hub ended none of them.
  expect(ended).toEqual(["machine:draining", "machine:queue"]);
  await sql`update machine set last_seen_at=now() where id=${node.id}`;
  await alerts();
  expect(ended.slice(2).toSorted()).toEqual(["machine:" + node.id, "machine:queue"]);
  await changeChannel(hub, owner, id, "remove");
});

test("each new failed delivery is told, with one end for all of them", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const { id } = await addChannel(hub, owner, webhook, { ...prefs, kinds: ["delivery"] });
  const told = async () => {
    const start = received.length;
    await scan();
    await drain();
    return received.slice(start).map((r) => JSON.parse(r.body.toString()));
  };
  const fail = (id: string, kind: string) =>
    sql`insert into outbox(id,organization_id,kind,key,payload,state,attempts,error)
      values(${id},${organizationId},${kind},${id},'{}','failed',12,'private')`;
  await fail("refresh", "change.refresh");
  const [first] = await told();
  await fail("merge", "change.merge");
  const [second, ...rest] = await told();
  expect(rest).toEqual([]);
  expect(second.incident).toEqual({ key: "delivery:effects", state: "open" });
  expect(first.incident).toEqual(second.incident);
  expect(second.items[0].name).toContain("Merge a change");
  // The newest is settled. The older one is no news.
  await sql`update outbox set state='dismissed' where id='merge'`;
  expect(await told()).toEqual([]);
  await sql`update outbox set state='dismissed' where id='refresh'`;
  expect(await told()).toMatchObject([
    { incident: { key: "delivery:effects", state: "resolved" } },
  ]);
  expect(await told()).toEqual([]);
  // Whoever no longer asks for these alerts is not told that anything ended.
  await fail("again", "change.merge");
  await told();
  await changeChannel(hub, owner, id, { ...prefs, kinds: ["machine"] });
  expect(await told()).toEqual([]);
  await changeChannel(hub, owner, id, "remove");
});

test("many machines are one message to people and one incident each to a webhook", async () => {
  const { owner, poolId, organizationId } = await addOrganization(hub);
  for (const name of ["a", "b", "c"]) await addNode(hub, owner, poolId, {}, name);
  const kinds: Preferences = { ...prefs, kinds: ["machine"] };
  const channels = [
    await addChannel(hub, owner, webhook, kinds),
    await addChannel(hub, owner, { method: "slack", url: webhook.url, projectId: null }, kinds),
  ];
  const told = async (set: boolean) => {
    const start = received.length;
    await sql`update machine set refusing=${set} where organization_id=${organizationId}`;
    await scan();
    await drain();
    const sent = received.slice(start).map((r) => JSON.parse(r.body.toString()));
    const [chat, hook] = [sent.filter((s) => s.text), sent.filter((s) => s.incident)];
    expect(sent).toHaveLength(chat.length + hook.length);
    expect(new Set(hook.map((h) => h.incident.key)).size).toBe(3);
    expect(chat).toHaveLength(1);
    for (const name of ["a", "b", "c"]) expect(chat[0].text).toContain(name + " · Refusing work");
  };
  await told(true);
  await told(false);
  for (const { id } of channels) await changeChannel(hub, owner, id, "remove");
});

test("deliveries of one kind that fail all through an outage are told of once an hour", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const { id } = await addChannel(hub, owner, webhook, { ...prefs, kinds: ["delivery"] });
  const start = received.length;
  for (let i = 0; i < 3; i++) {
    await sql`insert into outbox(id,organization_id,kind,key,payload,state,run_at)
      values(${"storm" + i},${organizationId},'change.refresh',${"storm" + i},'{}','failed',${`2026-01-01T10:0${i}:00Z`})`;
    await scan();
    await drain();
  }
  expect(received).toHaveLength(start + 1);
  await sql`update outbox set run_at='2026-01-01T11:00:00Z' where id='storm2'`;
  await scan();
  await drain();
  expect(received).toHaveLength(start + 2);
  await changeChannel(hub, owner, id, "remove");
});

test("what a channel lost and still stands is told once it works again", async () => {
  const { owner, poolId } = await addOrganization(hub);
  const { node } = await addNode(hub, owner, poolId);
  const { id } = await addChannel(hub, owner, webhook, { ...prefs, kinds: ["machine"] });
  await sql`update machine set refusing=true where id=${node.id}`;
  await scan();
  vi.mocked(guardedFetch).mockRejectedValueOnce(new Error("private"));
  await sql`update outbox set attempts=11 where payload->>'id'=${id}`;
  await drain();
  const start = received.length;
  await scan();
  await drain();
  expect(received).toHaveLength(start);
  await changeChannel(hub, owner, id, "test");
  await scan();
  await drain();
  expect(received).toHaveLength(start + 2);
  expect(JSON.parse(received.at(-1)!.body.toString())).toMatchObject({
    incident: { key: "machine:" + node.id, state: "open" },
  });
  await changeChannel(hub, owner, id, "remove");
});

test("alerts a channel lost no longer count once it works again", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const { id } = await addChannel(hub, owner, webhook, prefs);
  await sql`insert into outbox(id,organization_id,kind,key,payload,state)
    values('lost',${organizationId},'notify','lost',${JSON.stringify({ id })}::jsonb,'failed')`;
  vi.mocked(guardedFetch).mockRejectedValueOnce(new Error("private"));
  await expect(changeChannel(hub, owner, id, "test")).rejects.toMatchObject({
    kind: "unavailable",
  });
  expect(await sql`select id from outbox where id='lost'`).toHaveLength(1);
  await changeChannel(hub, owner, id, "test");
  expect(await sql`select id from outbox where id='lost'`).toHaveLength(0);
  await changeChannel(hub, owner, id, "remove");
});

test("the first-run hint counts other people's alerts without exposing their destinations", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const other = await addMember(hub, organizationId, "member");
  expect((await listChannels(hub, owner)).noAlerts).toBe(true);
  const { id } = await addChannel(hub, other, { method: "email" }, { ...prefs, kinds: [] });
  expect((await listChannels(hub, owner)).noAlerts).toBe(true);
  await changeChannel(hub, other, id, prefs);
  expect(await listChannels(hub, owner)).toMatchObject({ channels: [], noAlerts: false });
  expect((await listChannels(hub, other)).noAlerts).toBeUndefined();
  expect((await listChannels(hub, (await addOrganization(hub)).owner)).noAlerts).toBe(true);
});

test("a repository alert goes to its project and never includes git output", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const { id } = await addChannel(hub, owner, webhook, { ...prefs, kinds: ["connection"] });
  await sql`insert into breaker(organization_id,kind,key,cause,text,since,failures,until) values(${organizationId},'host',${project.id},'host','fatal: private',now(),1,now()+interval '3 minutes')`;
  const start = received.length;
  await scan();
  await drain();
  expect(received).toHaveLength(start + 1);
  expect(JSON.parse(received[start]!.body.toString()).items[0].link).toBe(
    "http://shift.test/projects/" + project.id,
  );
  expect(received[start]!.body.toString()).not.toContain("fatal:");
  await changeChannel(hub, owner, id, "remove");
});
