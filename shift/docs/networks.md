# Companies' networks

## Who talks to whom

| From       | To                                                           | Port       |
| ---------- | ------------------------------------------------------------ | ---------- |
| People     | Hub                                                          | 443        |
| Machines   | Hub                                                          | 443        |
| Machines   | Public repositories without a connection                     | 443        |
| Machines   | npm's registry, for the coding agents                        | 443        |
| Jobs       | What the machine lets through, and always the hub            | 80 and 443 |
| Hub        | Your model providers, code hosts, identity provider, Lictory | 443        |
| Hub        | npm's registry, for the versions of the coding agents        | 443        |
| Code hosts | Hub, for webhooks. Without them Shift asks every two minutes | 443        |

Nothing connects to a machine.

## A private network with Tailscale

People on laptops and phones, and machines anywhere, reach a hub that the internet does not see. The traffic goes through
your own [tailnet](https://tailscale.com/docs), encrypted from end to end. Shift opens no port.

1. [Install Tailscale](https://tailscale.com/download) on the hub's server and run `sudo tailscale up`. Turn on
   [MagicDNS and HTTPS](https://login.tailscale.com/admin/dns) for the tailnet.
2. In the hub's folder: `sudo sh setup.sh --tailscale`. The address is the server's name there, such as
   `https://shift.tail1234.ts.net`, with a certificate that browsers trust.
3. Put the machines into the tailnet too, then [add them](../node/README.md) as usual.

- **Phones:** install the Tailscale app, open the address in the browser and choose **Add to Home Screen**. Shift opens like
  an app and can notify you. There is nothing to get from a store.
- **Who gets in:** Tailscale's access rules decide which devices reach the hub, Shift's accounts what a person may do. Both
  apply. Allow port 443 of the hub to your team and your machines.
- **Jobs** reach the hub and nothing else in the tailnet, unless you [name a host](#closed-networks).
- **Code hosts** outside the tailnet cannot call back. Shift asks them every two minutes instead. What
  [a trigger](automation.md) of yours sends has to come from inside.
- **Live workspaces** need a domain of your own, because Tailscale has no wildcard names. Point both names at the
  server's address in the tailnet, get their certificates with a DNS challenge, and use your own proxy with `--no-proxy`.
- **Leaving:** `sh setup.sh https://shift.example.com --proxy`. Then run the install command again on each machine.

WireGuard, NetBird, Headscale or a company VPN work as well: give the server a name there and use
[your own proxy](install.md#on-a-server) with a certificate.

## A certificate authority of your own

- **Hub:** put its certificate into `ca.pem` next to `setup.sh`, several one after another, and run `sh setup.sh`. The
  hub then trusts it for models, code hosts and sign-in.
- **Machines:** add it to the system's store, as `curl` and `git` there need it too:

  ```sh
  sudo cp company.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates
  sudo systemctl restart lictory-shift-node
  ```

  Jobs get it from there: Node, git, curl, Python, pip and cargo trust it. Java does not; add it in
  [your own image](../node/README.md#tools-for-your-repositories).

## Model servers of your own

Anything that speaks the OpenAI or Anthropic protocol, such as vLLM, Ollama or LiteLLM. Enter its address; Shift finds
out which protocol it speaks and which models it has.

- **On the hub's own server** enter `http://localhost:11434/v1`. The hub reaches it as `host.docker.internal`, so the
  server must listen on more than localhost, for example with `OLLAMA_HOST=0.0.0.0`. Close the port to others. With
  rootless Docker enter the server's address on your network instead.
- Jobs send images with the request, so close the server's own way out: `--allowed-media-domains` of vLLM with no host of
  yours in it.
- Jobs reach models only through the hub. Machines need no way to the model server.

## Behind a proxy

- **Machines:** set `HTTPS_PROXY`, and `NO_PROXY` for the hub (`shift.example.com` or
  `10.0.0.5:8443`), in `/etc/lictory-shift-node/node.env`. Jobs go through it too.
- **Hub:** set `HTTPS_PROXY`, `HTTP_PROXY` for plain addresses, and `NO_PROXY` for your own servers in `.env`, then run
  `sh setup.sh`. Models, code hosts, sign-in, webhooks and Lictory go through it; email does not. What the hub refuses to reach
  stays refused. If it cannot look up the names of the internet, name your identity provider in
  `SHIFT_IDENTITY_PRIVATE_HOSTS` too, and connect models as an administrator.

## Coding agents from your own registry

The hub looks up which versions there are, and each machine installs them, both from `https://registry.npmjs.org`. For
a mirror of yours, enter its address in **Machines, Agents**. It has to carry npm's packages unchanged: machines check
them against the checksum the hub read.

When a machine needs another address or a sign-in, give it a file with npm's settings and name it in `node.env`. It wins
over the address in the console, and jobs do not see it. The service's user has to be able to read it.

```sh
SHIFT_NODE_NPMRC=/etc/lictory-shift-node/npmrc   # registry=https://npm.example.com/ and what npm needs to sign in there
```

The hub itself does not sign in to a registry. A machine that does not reach its registry says so under
**Machines, Agents**, and tries again by itself.

## Closed networks

Jobs reach the internet and none of your private networks. To change that on a machine, set in `node.env`:

- `SHIFT_NODE_EGRESS=allowlist` and `SHIFT_NODE_EGRESS_ALLOW=registries,git.example.com`: only these.
- A private host, such as your package registry, always has to be named in full.

- Jobs on a [plan](security.md#subscriptions) call the vendor themselves, so name its hosts. Signing in reaches them anyway.
  - Claude: `claude.ai,claude.com,platform.claude.com,api.anthropic.com`
  - ChatGPT: `auth.openai.com,chatgpt.com,api.openai.com`
  - Copilot: `github.com,api.github.com,*.githubcopilot.com`

[What each setting lets through](../node/README.md#network).

## Without the internet

Copy the images `lictory-shift` and `lictory-shift-engine` to a registry of yours. Set `SHIFT_IMAGE` in `.env` and add
machines with `--image registry.example.com/lictory-shift-engine:<version>`. Update with the release's file.

Coding agents come from [your registry](#coding-agents-from-your-own-registry). Without one, build an image that has them,
with internet: `node deploy/engine/build.ts my-engine --build-arg CLAUDE=2.1.352`, also `CODEX`, `COPILOT`, `OPENCODE` and
`PI`. The console then shows them as “from the image”, and a newer version is a new image.
