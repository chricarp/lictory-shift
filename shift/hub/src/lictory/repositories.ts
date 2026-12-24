/** One name for a repository however its address is written, or null for what is none. */
export function address(raw: string) {
  const u = URL.parse(raw.replace(/^[\w.-]+@([\w.-]+):([\w./~-]+)$/, "ssh://$1/$2"));
  if (
    !u ||
    !["https:", "ssh:", "http:"].includes(u.protocol) ||
    u.password ||
    u.search ||
    u.hash ||
    (u.username && u.protocol !== "ssh:")
  )
    return null;
  const path = u.pathname.replace(/\/$/, "").replace(/\.git$/, "");
  if (!/^\/[\w.~-]+(?:\/[\w.~-]+)+$/.test(path)) return null;
  return u.host + (u.hostname === "github.com" ? path.toLowerCase() : path);
}

type Listed = { repositories: readonly string[] };
/** Whether an administrator named this very repository, by its `address`, and not only its owner. */
export const names = ({ repositories }: Listed, key: string) =>
  repositories.includes(key.toLowerCase());
/** Whether the list lets Lictory send work for a repository. */
export const allows = (link: Listed, key: string) =>
  names(link, key) ||
  link.repositories.some((r) => r.endsWith("/*") && key.toLowerCase().startsWith(r.slice(0, -1)));
