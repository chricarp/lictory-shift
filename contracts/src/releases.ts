import { z } from "zod";

/** In the root of a node's bundle. `version` names the bundle's exact content. */
export const release = z.object({
  version: z.string().regex(/^[0-9A-Za-z.-]{1,80}$/),
  /** The engine image this version was made with. */
  image: z.string().min(1).max(300),
});
export type Release = z.infer<typeof release>;
/** Beside the bundle, where a hub finds it. */
export const releaseFile = release.extend({ sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export const bundlePath = (version: string) => `/install/${version}.tar.gz`;
