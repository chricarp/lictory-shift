import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** Writes `.br` and `.gz` next to each text file, so the hub never compresses while it serves. */
const precompress = (): Plugin => {
  let out = "";
  return {
    name: "shift:precompress",
    apply: "build",
    configResolved: (config) => {
      out = join(config.root, config.build.outDir);
    },
    closeBundle: async () => {
      const files = await readdir(out, { recursive: true });
      for (const name of files.filter((f) => /\.(js|css|html|svg|webmanifest)$/.test(f))) {
        const file = join(out, name);
        const source = await readFile(file);
        if (source.length < 1024) continue;
        const best = { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } };
        await writeFile(`${file}.br`, await promisify(brotliCompress)(source, best));
        await writeFile(`${file}.gz`, await promisify(gzip)(source, { level: 9 }));
      }
    },
  };
};

const hub = process.env.SHIFT_DEV_HUB ?? "http://127.0.0.1:4800";
export default defineConfig({
  plugins: [react(), tailwindcss(), precompress()],
  // One stylesheet: a page whose own came too late would stay without it.
  build: { cssCodeSplit: false, target: "es2023", reportCompressedSize: true },
  // Set the hub's SHIFT_URL to this address in development: it accepts writes only from its own pages.
  server: { proxy: { "/api": { target: hub, changeOrigin: false } } },
});
