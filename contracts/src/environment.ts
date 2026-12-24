import { z } from "zod";

// What a project's jobs find around their repository: an image, services, secrets, tools.

const variable = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]{0,79}$/, "Use capitals, digits and underscores, such as NPM_TOKEN.")
  .refine(
    (name) =>
      !/^(PATH|HOME|TMPDIR|SHELL|USER|IFS|ENV|BASH_ENV|NODE_OPTIONS|T3.*|SHIFT_.*|LD_.*|DOCKER_.*|CONTAINER_.*|XDG_.*|GIT_.*|(HTTP|HTTPS|ALL|NO)_PROXY)$/.test(
        name,
      ),
    "Shift or the system uses this name. Choose another.",
  );
/** `registry.example.com:5000/team/image:tag`, or with a digest. Never an option of the container runtime. */
const image = z
  .string()
  .trim()
  .max(400)
  .regex(
    /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::\d{1,5})?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*(?::[\w][\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/,
    "Use an image name such as registry.example.com/team/image:tag.",
  );

const address = (kind: string, user: string, password: string, port: number, name: string) =>
  `${kind}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${encodeURIComponent(name)}`;

/** Services a job reaches on localhost. `gives` is what the setup command and the agent find in their environment. */
export const serviceKinds = {
  postgres: {
    label: "PostgreSQL",
    image: "postgres:17-alpine",
    port: 5432,
    environment: { POSTGRES_PASSWORD: "postgres" },
    gives: (port, e) => {
      const { POSTGRES_USER: user = "postgres", POSTGRES_PASSWORD: password = "" } = e;
      const name = e.POSTGRES_DB ?? user;
      return {
        DATABASE_URL: address("postgres", user, password, port, name),
        PGHOST: "127.0.0.1",
        PGPORT: String(port),
        PGUSER: user,
        PGPASSWORD: password,
        PGDATABASE: name,
      };
    },
  },
  mysql: {
    label: "MySQL",
    image: "mysql:8.4",
    port: 3306,
    environment: { MYSQL_ROOT_PASSWORD: "mysql", MYSQL_DATABASE: "app" },
    gives: (port, { MYSQL_ROOT_PASSWORD: password = "", MYSQL_DATABASE: name = "" }) => ({
      MYSQL_URL: address("mysql", "root", password, port, name),
      MYSQL_HOST: "127.0.0.1",
      MYSQL_PWD: password,
    }),
  },
  redis: {
    label: "Redis",
    image: "redis:8-alpine",
    port: 6379,
    environment: {},
    gives: (port) => ({ REDIS_URL: `redis://127.0.0.1:${port}` }),
  },
} as const satisfies Record<
  string,
  {
    label: string;
    image: string;
    port: number;
    environment: Record<string, string>;
    gives: (port: number, environment: Record<string, string>) => Record<string, string>;
  }
>;
export type ServiceKind = keyof typeof serviceKinds;

export const projectService = z
  .object({
    kind: z.enum([...(Object.keys(serviceKinds) as [ServiceKind, ...ServiceKind[]]), "image"]),
    /** Null: the usual one of its kind. */
    image: image.nullable().default(null),
    /** Where it answers when it is ready. Null: the usual one of its kind. */
    port: z.number().int().min(1).max(65_535).nullable().default(null),
    /** Not for secrets: these are shown in the project's settings. */
    environment: z
      .record(z.string().regex(/^[A-Za-z_]\w{0,79}$/), z.string().max(2000))
      .default({}),
  })
  .refine((s) => s.kind !== "image" || (s.image && s.port), "Name the service's image and port.");
export type ProjectService = z.infer<typeof projectService>;

/** `${NAME}` in a value stands for the project secret of that name. */
const referring = z.string().max(4000);
export const mcpServer = z.union([
  z.object({
    command: z.array(z.string().min(1).max(1000)).min(1).max(40),
    environment: z.record(z.string().max(80), referring).default({}),
  }),
  z.object({
    url: z.url({ protocol: /^https?$/ }).max(1000),
    headers: z.record(z.string().max(200), referring).default({}),
  }),
]);
export type McpServer = z.infer<typeof mcpServer>;

const slug = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/, "Use small letters, digits and hyphens.")
  .refine((name) => !name.startsWith("t3-code"), "Shift uses this name. Choose another.");

export const projectEnvironment = z.object({
  /** Null: the image the repository's `devcontainer.json` names on the base branch, or else Shift's. */
  image: image.nullable().default(null),
  services: z
    .array(projectService)
    .max(6)
    .default([])
    .refine((all) => {
      const ports = all.map((s) => s.port ?? (s.kind === "image" ? 0 : serviceKinds[s.kind].port));
      return new Set(ports).size === ports.length;
    }, "Two services answer on the same port."),
  mcpServers: z.record(slug, mcpServer).default({}),
  /** Instructions agents load when a task calls for them, beside the repository's own. */
  skills: z
    .array(z.object({ name: slug, text: z.string().trim().min(1).max(40_000) }))
    .max(30)
    .default([]),
});
export type ProjectEnvironment = z.infer<typeof projectEnvironment>;

/** `setup`: only the setup command sees it. `agent`: the agent and all it runs can read it, too. */
export const secretScopes = ["setup", "agent"] as const;
export const projectSecretName = variable;
export const projectSecretInput = z.object({
  /** Omitted on update keeps the stored one. */
  value: z
    .string()
    .min(8, "Use at least 8 characters. Shorter ones cannot be hidden in logs.")
    .max(20_000)
    .optional(),
  scope: z.enum(secretScopes).default("setup"),
});
export type ProjectSecretView = {
  name: string;
  scope: (typeof secretScopes)[number];
  updatedAt: string;
};
export type ProjectEnvironmentView = ProjectEnvironment & { secrets: ProjectSecretView[] };

/** The names of the secrets a value refers to. */
export const secretsIn = (value: string) =>
  [...value.matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)].map((m) => m[1]!);

/** What an attempt gets of it. */
export const assignedEnvironment = projectEnvironment.extend({
  /** MCP servers that check for themselves what the agent may do, so that no person is asked first. */
  trusted: z.array(slug).default([]),
  secrets: z
    .array(z.object({ name: z.string(), value: z.string(), scope: z.enum(secretScopes) }))
    .default([]),
});
export type AssignedEnvironment = z.infer<typeof assignedEnvironment>;

/** What the setup command and the agent find in their environment about the services. */
export const serviceVariables = (services: ProjectService[]): Record<string, string> =>
  Object.assign(
    {},
    ...services.map((s) => {
      if (s.kind === "image") return {};
      const { port, environment, gives } = serviceKinds[s.kind];
      return gives(s.port ?? port, { ...environment, ...s.environment });
    }),
  );
