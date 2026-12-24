import { bundlePath } from "@lictory/shift-contracts/releases";
import { bundleIn } from "../domain/releases.ts";
import { router } from "./kit.ts";

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** `curl <hub>/install.sh | sudo sh`. Public: neither the script nor the node holds a secret. */
export const install = router()
  .get("/install.sh", (c) => {
    const { config } = c.var.hub;
    const bundle = bundleIn(config.SHIFT_NODE_BUNDLE);
    c.header("Content-Type", "text/x-shellscript; charset=utf-8");
    c.header("Cache-Control", "no-cache");
    // An error status would leave the shell with nothing to say.
    if (!bundle)
      return c.body(
        'echo "This hub has no node to install. Build one: node deploy/node/bundle.ts install" >&2\nexit 1\n',
      );
    const values: Record<string, string> = {
      HUB: config.SHIFT_URL.replace(/\/+$/, ""),
      VERSION: bundle.version,
      SHA256: bundle.sha256,
      IMAGE: bundle.image,
    };
    return c.body(
      bundle.installer.replace(/^([A-Z0-9]+)=@$/gm, (line, name: string) =>
        values[name] === undefined ? line : `${name}=${quoted(values[name])}`,
      ),
    );
  })
  .get("/install/:file", (c, next) => {
    const bundle = bundleIn(c.var.hub.config.SHIFT_NODE_BUNDLE);
    // Another version is with another hub, or gone.
    if (!bundle || c.req.path !== bundlePath(bundle.version)) return next();
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    c.header("Content-Type", "application/gzip");
    return c.body(bundle.file);
  });
