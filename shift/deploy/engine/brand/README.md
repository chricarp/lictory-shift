# Live workspaces

Build the upstream server first. From the repository root run `node shift/deploy/engine/brand/build.mjs`.
Use the printed `SHIFT_ENGINE` path on a development node. The image build runs the same step.
The overlay copies the web source to a temporary directory, replaces icons and branding, removes
single-user setup surfaces and actions the hub refuses, and fails on missing patch targets or
residual marks. Run `node shift/deploy/engine/brand/verify.mjs` to recheck the output. Third-party
notices stay intact. The page names its origin and serves [our notices](../../../docs/notices.md)
at `/notices.txt`.

Hiding an action is not what stops it. `hub/src/workspaces/policy.ts` lists the engine calls a
workspace may make and refuses the rest, so a new engine version may need an entry there.

On the hub set `SHIFT_WORKSPACE_DOMAIN=localhost` with `SHIFT_URL=http://127.0.0.1:4800` for local
development. Use a browser that maps `*.localhost` to loopback. For production use a dedicated
site on a different registrable domain from the console, with no other apps or parent-domain
cookies. The hub keeps workspaces off if the two share one. Set `SHIFT_WORKSPACE_DOMAIN` to its bare suffix, e.g. `jobs.example.net`, and point
`*.jobs.example.net` to the proxy. Use HTTPS on the same port for both sites. The Compose proxy
expects `SHIFT_WORKSPACE_TLS` to name a directory outside the checkout containing `fullchain.pem`
and `privkey.pem`. Obtain the wildcard certificate with a DNS challenge and reload Caddy on
renewal. Without the domain, workspaces are disabled. Other proxies must preserve Host, support
WebSocket upgrades, disable caching and avoid logging cookies, request bodies and query strings.

For replicas, set `SHIFT_TUNNEL_HUBS` on each node to a comma-separated list of the trusted direct
HTTPS URLs of **every** API process. Each receives the node credential. Do not list a load balancer
here. Every replica must share the same public settings, keys and database. A single API defaults
to `SHIFT_URL`. Existing sockets reconnect after a tunnel outage.

A signed-in person POSTs to `/api/v1/jobs/:id/workspace` and navigates to the returned `url`.
The ticket lasts one minute. Use a new top-level tab with no opener. The workspace grants a shell
in the attempt. Never use process isolation for untrusted jobs. Workspace chat, other
actions and shell access are logged before they reach the engine. Terminal input and output are deliberately excluded.

With Chromium installed, after the build, run from `shift/`:

```sh
SHIFT_WORKSPACE_SCREENS=/tmp/shift-screens pnpm exec vitest run hub/src/workspaces
```
