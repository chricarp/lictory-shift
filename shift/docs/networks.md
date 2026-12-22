# Companies' networks

## Who talks to whom

| From       | To                                                           | Port       |
| ---------- | ------------------------------------------------------------ | ---------- |
| People     | Hub                                                          | 443        |
| Machines   | Hub                                                          | 443        |
| Machines   | Public repositories without a connection                     | 443        |
| Jobs       | What the machine lets through, and always the hub            | 80 and 443 |
| Hub        | Your model providers, code hosts and identity provider       | 443        |
| Code hosts | Hub, for webhooks. Without them Shift asks every two minutes | 443        |

Nothing connects to a machine.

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
- Jobs reach models only through the hub. Machines need no way to the model server.

## Behind a proxy

- **Machines:** set `HTTPS_PROXY`, and `NO_PROXY` for the hub, in `/etc/lictory-shift/node.env`. Jobs go through it too.
- **Hub:** it calls models and code hosts directly. Open these for it.

## Closed networks

Jobs reach the internet and none of your private networks. To change that on a machine, set in `node.env`:

- `SHIFT_NODE_EGRESS=allowlist` and `SHIFT_NODE_EGRESS_ALLOW=registries,git.example.com`: only these.
- A private host, such as your package registry, always has to be named in full.

[What each setting lets through](../node/README.md#network).

## Without the internet

Copy the images `lictory-shift` and `lictory-shift-engine` to a registry of yours. Set `SHIFT_IMAGE` in `.env` and add
machines with `--image registry.example.com/lictory-shift-engine:<version>`. Update with the release's file.
