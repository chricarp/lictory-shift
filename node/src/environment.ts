/** What a program needs to run and to reach the network. None of it is a secret of the node. */
const harmless = [
  "PATH",
  "LD_LIBRARY_PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
];
export const pick = (names: readonly string[], from: NodeJS.ProcessEnv = process.env) =>
  Object.fromEntries(
    names.flatMap((name) => (from[name] === undefined ? [] : [[name, from[name]]])),
  );
export const plainEnvironment = () => pick(harmless);
/** For containers, which have their own programs and certificates. */
export const networkEnvironment = () => pick(harmless.filter((name) => /_proxy$/i.test(name)));
