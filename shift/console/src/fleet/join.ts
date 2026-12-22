/** Starts a node in a checkout of this release. The one place that knows how. */
export const joinCommand = (url: string, token: string) =>
  `SHIFT_URL='${url}' SHIFT_NODE_TOKEN='${token}' node node/src/main.ts`;
