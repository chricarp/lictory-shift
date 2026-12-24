import { organizationRole } from "@lictory/shift-contracts";
import { and, asc, eq, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { member, user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { federatedIdentity, signInProvider } from "../db/schema.ts";
import {
  hash,
  logError,
  newId,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "../domain/core.ts";
import { lockOrganization, newUser, removeMember } from "../domain/organizations.ts";
import { statuses, type Env } from "../routes/kit.ts";
import { limited } from "./http.ts";

/**
 * SCIM 2.0 for people, so a directory can add, rename, and take away members by itself.
 * `userName` is the address somebody signs in with. Roles come with the sign-in, not from here.
 */
const directory: Actor = { kind: "system", id: "directory", name: "Directory" };
const schema = (name: string) => `urn:ietf:params:scim:${name}`;

class ScimError extends Error {
  status: ContentfulStatusCode;
  type: string | undefined;
  constructor(status: ContentfulStatusCode, message: string, type?: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

const known = or(isNotNull(member.id), isNotNull(federatedIdentity.userId));
/** Everybody who is or was a member. Who was removed is there, and not active. */
const people = (db: Executor, organizationId: string, where?: SQL) =>
  db
    .select({
      id: user.id,
      email: user.email,
      name: user.name,
      externalId: federatedIdentity.externalId,
      role: member.role,
      active: sql<boolean>`${member.id} is not null`,
      createdAt: user.createdAt,
    })
    .from(user)
    .leftJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, organizationId)))
    .leftJoin(
      federatedIdentity,
      and(
        eq(federatedIdentity.userId, user.id),
        eq(federatedIdentity.organizationId, organizationId),
      ),
    )
    .where(and(known, where))
    .orderBy(asc(user.createdAt), asc(user.id))
    .$dynamic();
type Row = Awaited<ReturnType<typeof people>>[number];

const resource = (row: Row, { config }: Hub) => ({
  schemas: [schema("schemas:core:2.0:User")],
  id: row.id,
  ...(row.externalId && { externalId: row.externalId }),
  userName: row.email,
  displayName: row.name,
  name: { formatted: row.name },
  emails: [{ value: row.email, type: "work", primary: true }],
  active: row.active,
  meta: {
    resourceType: "User",
    location: new URL(`/scim/v2/Users/${row.id}`, config.SHIFT_URL).href,
  },
});

type Attributes = {
  userName?: string;
  name?: string;
  externalId?: string;
  active?: boolean;
};
const text = z.string().trim().min(1).max(200).optional().catch(undefined);
/** Reads what directories send. Entra ID writes booleans as words, and names in pieces. */
function attributes(given: Record<string, unknown>): Attributes {
  const all = new Map(Object.entries(given).map(([key, value]) => [key.toLowerCase(), value]));
  const names = z.record(z.string(), z.unknown()).catch({}).parse(all.get("name"));
  const part = (key: string) => text.parse(all.get(`name.${key.toLowerCase()}`) ?? names[key]);
  const whole = [part("givenName"), part("familyName")].filter(Boolean).join(" ");
  const active = z.union([z.boolean(), z.stringbool()]).optional().safeParse(all.get("active"));
  if (!active.success) throw new ScimError(400, "active must be true or false.", "invalidValue");
  return {
    userName: text.parse(all.get("username")),
    name: text.parse(all.get("displayname")) ?? part("formatted") ?? (whole || undefined),
    externalId: text.parse(all.get("externalid")),
    active: active.data,
  };
}

const patch = z.object({
  Operations: z
    .array(
      z.object({
        op: z
          .string()
          .toLowerCase()
          .pipe(z.enum(["add", "replace", "remove"])),
        path: z.string().optional(),
        value: z.unknown(),
      }),
    )
    .min(1)
    .max(100),
});
function patched(body: unknown): Attributes {
  const parsed = patch.safeParse(body);
  if (!parsed.success)
    throw new ScimError(400, "Send Operations with op, path and value.", "invalidSyntax");
  const given: Record<string, unknown> = {};
  for (const { op, path, value } of parsed.data.Operations)
    if (op === "remove") continue;
    else if (path) given[path] = value;
    else if (value && typeof value === "object") Object.assign(given, value);
  return attributes(given);
}

async function find(db: Executor, organizationId: string, id: string): Promise<Row> {
  const [row] = await people(db, organizationId, eq(user.id, id));
  if (!row) throw new ScimError(404, "There is no such user.");
  return row;
}

async function provider(w: Write) {
  const [row] = await w.tx
    .select({ settings: signInProvider.settings })
    .from(signInProvider)
    .where(eq(signInProvider.organizationId, w.organizationId));
  return row!;
}
/** The address, if this company may speak for it and nobody else has it. */
async function address(w: Write, given: string | undefined, id?: string): Promise<string> {
  const email = z.email().max(254).toLowerCase().safeParse(given);
  if (!email.success)
    throw new ScimError(
      400,
      "userName must be the email address people sign in with.",
      "invalidValue",
    );
  const { settings } = await provider(w);
  if (!settings.domains.includes(email.data.split("@")[1]!))
    throw new ScimError(
      400,
      `${email.data} is not in one of the domains of the sign-on settings.`,
      "invalidValue",
    );
  const [taken] = await w.tx
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.email, email.data), id ? ne(user.id, id) : undefined));
  if (taken) throw new ScimError(409, `${email.data} has an account already.`, "uniqueness");
  return email.data;
}

async function join(w: Write, person: { id: string; name: string }) {
  const { settings } = await provider(w);
  const role = settings.defaultRole;
  await w.tx.insert(member).values({
    id: newId("mem"),
    userId: person.id,
    organizationId: w.organizationId,
    role,
    createdAt: new Date(),
  });
  const values = {
    organizationId: w.organizationId,
    userId: person.id,
    managedRole: true,
    blocked: false,
  };
  await w.tx
    .insert(federatedIdentity)
    .values(values)
    .onConflictDoUpdate({
      target: [federatedIdentity.organizationId, federatedIdentity.userId],
      set: values,
    });
  await w.audit(
    directory,
    "directory.join",
    { kind: "person", id: person.id, name: person.name },
    { role },
  );
}

async function create(w: Write, given: Attributes): Promise<string> {
  const email = await address(w, given.userName);
  const person = await newUser(w, email, given.name ?? email);
  await join(w, person);
  if (given.active === false) await update(w, person.id, given);
  return person.id;
}

async function update(w: Write, id: string, given: Attributes) {
  const row = await find(w.tx, w.organizationId, id);
  const email =
    given.userName && given.userName.toLowerCase() !== row.email
      ? await address(w, given.userName, id)
      : row.email;
  const name = given.name ?? row.name;
  if (email !== row.email || name !== row.name) {
    const [elsewhere] = await w.tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.userId, id), ne(member.organizationId, w.organizationId)));
    if (elsewhere) throw new ScimError(409, "This account belongs to another organization too.");
    await w.tx.update(user).set({ email, name, updatedAt: new Date() }).where(eq(user.id, id));
    await w.audit(
      directory,
      "directory.rename",
      { kind: "person", id, name },
      { changed: [email !== row.email && "address", name !== row.name && "name"].filter(Boolean) },
    );
  }
  if (given.active === false && row.role)
    await removeMember(
      w,
      { id, name, email, role: organizationRole.parse(row.role) },
      directory,
      "undecided",
    );
  if (given.active === true && !row.role) await join(w, { id, name });
  return id;
}

type ScimEnv = Env & { Variables: { organizationId: string } };
/** Runs one change and answers with the person as they are now. */
async function change(
  c: Context<ScimEnv>,
  run: (w: Write, given: Attributes) => Promise<string>,
  given: Attributes,
) {
  return write(c.var.hub, c.var.organizationId, async (w) => {
    await lockOrganization(w);
    const id = await run(w, given);
    if (given.externalId)
      await w.tx
        .insert(federatedIdentity)
        .values({ organizationId: w.organizationId, userId: id, externalId: given.externalId })
        .onConflictDoUpdate({
          target: [federatedIdentity.organizationId, federatedIdentity.userId],
          set: { externalId: given.externalId },
        });
    await w.notify("settings", id);
    return resource(await find(w.tx, w.organizationId, id), c.var.hub);
  });
}

const read = async (c: Context) => {
  const body = z.record(z.string(), z.unknown()).safeParse(await c.req.json().catch(() => null));
  if (!body.success) throw new ScimError(400, "Send a JSON object.", "invalidSyntax");
  return body.data;
};
const send = (c: Context, body: object, status: ContentfulStatusCode = 200) =>
  c.json(body, status, { "Content-Type": "application/scim+json" });
const filters = /^\s*(userName|externalId)\s+eq\s+"([^"]*)"\s*$/i;

export const scim = new Hono<ScimEnv>()
  .basePath("/scim/v2")
  .onError((error, c) => {
    const status =
      error instanceof ScimError
        ? error.status
        : error instanceof ShiftError
          ? statuses[error.kind]
          : 500;
    if (status === 500) logError(error, { method: c.req.method, path: c.req.path });
    const detail =
      status === 500 ? "Something went wrong on the server. Try again." : error.message;
    const scimType = error instanceof ScimError ? error.type : undefined;
    const schemas = [schema("api:messages:2.0:Error")];
    return send(c, { schemas, status: String(status), detail, scimType }, status);
  })
  .use(limited("token", 120))
  .use(async (c, next) => {
    const token = c.req.header("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
    const [row] = await c.var.hub.db
      .select({ id: signInProvider.organizationId })
      .from(signInProvider)
      .where(eq(signInProvider.scimTokenHash, hash(token)));
    if (!row) throw new ScimError(401, "This token is not valid. Make a new one in Shift.");
    c.set("organizationId", row.id);
    await next();
  })
  .get("/ServiceProviderConfig", (c) => {
    const [yes, no] = [{ supported: true }, { supported: false }];
    return send(c, {
      schemas: [schema("schemas:core:2.0:ServiceProviderConfig")],
      patch: yes,
      filter: { ...yes, maxResults: 200 },
      bulk: { ...no, maxOperations: 0, maxPayloadSize: 0 },
      changePassword: no,
      sort: no,
      etag: no,
      authenticationSchemes: [
        { type: "oauthbearertoken", name: "Token", description: "The token Shift made." },
      ],
    });
  })
  .get("/Users", async (c) => {
    const { hub, organizationId } = c.var;
    const asked = c.req.query("filter");
    const [, key, value] = asked?.match(filters) ?? [];
    if (asked && !key)
      throw new ScimError(400, 'Filter by userName eq "…" or externalId eq "…".', "invalidFilter");
    const where = key?.toLowerCase().startsWith("u")
      ? eq(user.email, value!.toLowerCase())
      : key && eq(federatedIdentity.externalId, value!);
    const number = z.coerce.number().int().min(0);
    const start = Math.max(1, number.catch(1).parse(c.req.query("startIndex")));
    const size = Math.min(200, number.catch(100).parse(c.req.query("count")));
    const found = () => people(hub.db, organizationId, where || undefined);
    const rows = await found()
      .limit(size)
      .offset(start - 1);
    return send(c, {
      schemas: [schema("api:messages:2.0:ListResponse")],
      totalResults: await hub.db.$count(found().as("found")),
      startIndex: start,
      itemsPerPage: rows.length,
      Resources: rows.map((row) => resource(row, hub)),
    });
  })
  .post("/Users", async (c) => send(c, await change(c, create, attributes(await read(c))), 201))
  .get("/Users/:id", async (c) =>
    send(c, resource(await find(c.var.hub.db, c.var.organizationId, c.req.param("id")), c.var.hub)),
  )
  .on(["PUT", "PATCH"], "/Users/:id", async (c) => {
    const given = await read(c);
    const wanted = c.req.method === "PATCH" ? patched(given) : attributes(given);
    return send(c, await change(c, (w, a) => update(w, c.req.param("id"), a), wanted));
  })
  .delete("/Users/:id", async (c) => {
    await change(c, (w, a) => update(w, c.req.param("id"), a), { active: false });
    return c.body(null, 204);
  });
