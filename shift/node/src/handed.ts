import { fileName, MAX_FILE, MOST_AGENT_FILES } from "@lictory/shift-contracts/files";
import { isHubError } from "./hub.ts";
import { reason, warn } from "./log.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";

// What the agent hands to people: it puts files in one folder, and the hub keeps them with the job.

/** In the folder for temporary files, which every coding tool may write to. */
const folderIn = (sandbox: Sandbox) => `${sandbox.paths.tmp}/for-people`;

/**
 * Each file right in the folder, after what tells one version from the next. Links lead elsewhere.
 * After $3 files one without a name says that there are more: reading each takes time and a line of the log.
 */
const LIST = `
cd "$1" 2>/dev/null || exit 0
left=$3
for file in *; do
  if [ -L "$file" ] || [ ! -f "$file" ]; then continue; fi
  if [ "$left" = 0 ]; then printf 'more\\0\\0'; break; fi
  left=$((left - 1))
  size=$(wc -c < "$file") || continue
  if [ "$size" -gt "$2" ]; then sum=large; else sum=$(cksum < "$file") || continue; fi
  printf '%s\\0%s\\0' "$sum" "$file"
done
`;

type Given = {
  sandbox: () => Promise<Sandbox>;
  /** The names of the secrets in it. */
  secretsIn: (content: Buffer) => Promise<string[]>;
  keep: (name: string, content: Buffer) => Promise<unknown>;
  say: (message: string) => void;
};
export class Handed {
  readonly #given: Given;
  /** Every file dealt with, kept or not, as it was then. */
  readonly #known = new Map<string, string>();
  #collecting: Promise<void> = Promise.resolve();
  constructor(given: Given) {
    this.#given = given;
  }

  /** Makes the folder, and says so to the agent. */
  async open(): Promise<string> {
    const sandbox = await this.#given.sandbox();
    const folder = folderIn(sandbox);
    await sandbox.run(["mkdir", "-p", folder], { cwd: sandbox.paths.root, timeoutMs: 20_000 });
    return `People see what you put in ${folder}: a screenshot of what you built, a report. Files up to ${MAX_FILE / 2 ** 20} MB, no folders.`;
  }
  /** Hands over what is new. That it fails holds nothing up. */
  collect(): Promise<void> {
    return (this.#collecting = this.#collecting
      .then(() => this.#collect())
      .catch((error) => warn("Could not collect the agent's files", { error: reason(error) })));
  }
  async #collect() {
    const sandbox = await this.#given.sandbox();
    const [folder, cwd] = [folderIn(sandbox), sandbox.paths.root];
    const { stdout } = await sandbox.run(
      ["sh", "-c", LIST, "sh", folder, String(MAX_FILE), String(MOST_AGENT_FILES)],
      { cwd, timeoutMs: 60_000 },
    );
    const words = stdout.split("\0");
    for (let at = 0; at + 1 < words.length; at += 2) {
      const [sum, name] = [words[at]!, words[at + 1]!];
      if (this.#known.get(name) === sum) continue;
      const refused = name && (await this.#hand(sandbox, folder, name, sum));
      this.#known.set(name, sum);
      if (!name) this.#given.say(`People get the first ${MOST_AGENT_FILES} files of the agent's.`);
      if (refused) this.#given.say(`Did not keep ${fileName(name)}: ${refused}`);
    }
  }
  /** Why not, if not. */
  async #hand(sandbox: Sandbox, folder: string, name: string, sum: string): Promise<string | null> {
    const large = `it is larger than ${MAX_FILE / 2 ** 20} MB.`;
    if (sum === "large") return large;
    const { code, stdout } = await sandbox.run(
      ["head", "-c", String(MAX_FILE + 1), `${folder}/${name}`],
      {
        cwd: sandbox.paths.root,
        encoding: "latin1",
        keepBytes: MAX_FILE + 1,
        timeoutMs: 60_000,
      },
    );
    // Gone again, or empty: nothing to see.
    if (code !== 0 || !stdout) return null;
    const content = Buffer.from(stdout, "latin1");
    if (content.length > MAX_FILE) return large;
    const secrets = await this.#given.secretsIn(Buffer.concat([Buffer.from(`${name}\n`), content]));
    if (secrets.length) return `it has ${secrets.join(", ")}.`;
    return this.#given.keep(name, content).then(
      () => null,
      (error) => {
        if (isHubError(error, "invalid")) return error.message;
        throw error;
      },
    );
  }
}
