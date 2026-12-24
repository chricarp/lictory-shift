// Run from any directory after building apps/server. Vite and TanStack can write
// generated files, so they run in a throwaway copy with read-only inputs linked.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { verify } from "./verify.mjs";

const root = resolve(import.meta.dirname, "../../../..");
const read = (file) => readFileSync(file, "utf8");
const out = join(import.meta.dirname, "dist");
const scratch = mkdtempSync(join(tmpdir(), "shift-brand-"));
const web = join(scratch, "apps/web");
const patch = (file, find, replace) => {
  const path = join(web, file);
  const old = read(path);
  const updated = old.replace(find, replace);
  if (updated === old) throw new Error("Update the Shift overlay for " + file + " (" + find + ")");
  writeFileSync(path, updated);
};
try {
  mkdirSync(web, { recursive: true });
  for (const name of [
    "native",
    "apps/mobile",
    "scripts",
    "packages",
    "node_modules",
    "apps/server",
    "apps/desktop",
    "apps/web/node_modules",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.effect.json",
    "tsconfig.base.json",
    "third-party-licenses",
    "third-party-licenses.config.json",
    "package.json",
  ])
    symlinkSync(join(root, name), join(scratch, name));
  cpSync(join(root, "apps/web"), web, {
    recursive: true,
    filter: (path) => !["dist", "node_modules", "public"].includes(path.split("/").at(-1)),
  });
  const assets = join(web, "public");
  mkdirSync(assets);
  const mark = read(join(root, "shift/docs/brand/lictory-shift-light.svg")).match(
    /<path d="([^"]+)"/,
  )[1];
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-35 -10 192 192"><rect x="-35" y="-10" width="192" height="192" rx="36" fill="#111214"/><path fill="#ea6a2f" d="' +
    mark +
    '"/></svg>';
  writeFileSync(join(assets, "shift.svg"), icon);
  writeFileSync(
    join(assets, "manifest.webmanifest"),
    JSON.stringify({
      name: "Lictory Shift",
      short_name: "Shift",
      display: "standalone",
      start_url: "/",
      theme_color: "#111214",
      icons: [{ src: "/shift.svg", sizes: "any", type: "image/svg+xml" }],
    }),
  );
  cpSync(join(root, "shift/docs/notices.md"), join(assets, "notices.txt"));
  patch("index.html", /\/favicon.ico|\/apple-touch-icon.png/g, "/shift.svg");
  patch("index.html", 'sizes="48x48"', 'sizes="any"');
  patch("index.html", /T3 Code/g, "Lictory Shift");
  patch(
    "src/branding.logic.ts",
    /return \(\s*\/\/ oxlint[^]+?\? "Dev" : "Beta"\)\s*\);/,
    'return "Latest";',
  );
  patch(
    "src/components/T3AppIcon.tsx",
    /import appIconUrl from .*;/,
    'const appIconUrl="/shift.svg";',
  );
  patch(
    "src/components/T3Wordmark.tsx",
    /<svg [^]+?<\/svg>/,
    '<svg {...props} viewBox="0 0 123 172"><path fill="#ea6a2f" d="' + mark + '"/></svg>',
  );
  const chrome = "src/components/sidebar/SidebarChrome.tsx";
  patch(
    chrome,
    /function SidebarBrandMark[^]+?\n}/,
    `function SidebarBrandMark(){
 return <span className="inline-flex items-center gap-2 font-semibold text-sm"><T3Wordmark aria-hidden className="h-5 w-auto"/>Lictory Shift</span>
}`,
  );
  patch(chrome, /<SidebarUtilityItem\s+icon=\{\s*<>[^]+?onClick=\{handleSettingsClick\}\s*\/>/, "");
  patch(chrome, /<Sidebar(?:ProviderUpdatePill|UpdateArchitectureWarning|UpdatePill) \/>/g, "");
  // The hub refuses what these start (hub/src/workspaces/policy.ts), so do not offer them.
  patch(
    chrome,
    "const [hiddenEntries] = useHiddenNavigationEntries();",
    'const hiddenEntries = ["pullRequests", "issues", "usage"];',
  );
  patch(
    chrome,
    "<SidebarUtilityMenu />",
    `$&
        <p className="px-2 pt-1 text-xs text-muted-foreground">
          <a className="underline" href="/notices.txt" target="_blank" rel="noopener">Notices</a>
        </p>`,
  );
  patch(
    "src/components/sidebar/SidebarThreadHeader.tsx",
    /<SidebarHeaderIconButton\s+label=\{gt`New thread`\}[^]+?<\/SidebarHeaderIconButton>/,
    "",
  );
  patch(
    "src/components/threadActionMenu.logic.ts",
    /withShortcutDetails\((groupedItems|menuItems),/g,
    "withShortcutDetails($1.filter(({ id }) => /^(rename|regenerate-title|mark-unread|copy)/.test(id)),",
  );
  const details = "src/components/chat/ThreadDetailsPanel.tsx";
  patch(details, /\b(environment|workspace): density === "full" && /g, "$1: false && ");
  patch(details, "scripts: visible.scripts && ", "scripts: false && ");
  patch(details, "branch: offersGit && ", "branch: false && ");
  patch(details, "visible.automations ? (", "false ? (");
  patch(details, /showActions=\{visible\.gitActions\}/g, "showActions={false}");
  patch("src/components/ChatView.tsx", "{showComposerContextStrip && (", "{false && (");
  patch(
    "src/components/chat/ComposerControlsBar.tsx",
    "disabled={providerCatalogPending || isSendBusy}",
    "disabled",
  );
  patch(
    "src/components/chat/ComposerFooterControls.tsx",
    "disabled={option.disabledReason !== undefined}",
    "disabled",
  );
  patch("src/components/ui/standalone-page.tsx", ">Code</span>", ">Lictory Shift</span>");
  patch(
    "src/components/sidebar/SidebarProjectScopeMenu.tsx",
    "\n    ADD_PROJECT_SCOPE_ITEM_VALUE,",
    "",
  );
  patch(
    "src/components/Sidebar.tsx",
    /<button\s+type="button"\s+onClick=\{openAddProjectCommandPalette\}[^]+?<\/button>/,
    "",
  );
  const palette = "src/components/CommandPalette.tsx";
  patch(
    palette,
    "buildRootGroups({ actionItems,",
    "buildRootGroups({ actionItems: actionItems.filter(a=>!/(add-project|new-project|new-thread|project-pin|settings|pair|connect|update|triage|frontend|link-pull-request|pull-requests|issues|usage|workflows|another-app|share-thread|restart-agent)/.test(a.value)),",
  );
  patch(
    palette,
    /const settingsSearchItems = useCommandPaletteSettingsItems\(.*\);/,
    "const settingsSearchItems = [];",
  );
  patch(
    "src/components/ChatView.tsx",
    "const showOpenInPicker = shouldShowOpenInPicker(",
    "const showOpenInPicker = false && shouldShowOpenInPicker(",
  );
  const shell = "src/routes/__root.tsx";
  patch(shell, "void configureClientTracing();", "void 0;");
  patch(shell, "<DesktopWebLinkCoordinator />", "null");
  patch(
    shell,
    "beforeLoad: async ({ location }) => {",
    `$&
    if (/^\\/(settings|welcome|connect|pair|guest|approve-agent|connect-agent|new|draft|pull-requests|issues|usage|workflows)(\\/|$)/.test(location.pathname)) throw redirect({ to: "/", replace: true });`,
  );
  patch(
    shell,
    /<(?:ConnectOnboardingDialog|RelayClientInstallDialog|ChatGptWelcomeCoordinator|AddProjectToMachineDialogHost|ConnectDeviceApprovalCoordinator|UseInAnotherAppDialogHost|GuestShareDialogHost) \/>/g,
    "{null}",
  );
  patch(
    shell,
    /<FirstRunGate\s+enabled=\{primaryEnvironmentAuthenticated\}/,
    "<FirstRunGate enabled={false}",
  );
  patch(
    "src/routes/_chat.index.tsx",
    /function IndexDraftLanding\(\) \{[^]+?\n}/,
    `function IndexDraftLanding(){
 const threads=useVisibleThreadShells();
 const router=useRouter();
 const thread=threads.toSorted((a,b)=>a.createdAt.localeCompare(b.createdAt))[0];
 useEffect(()=>{ if(thread) void router.navigate({ to:"/$environmentId/$threadId",params:{environmentId:thread.environmentId,threadId:thread.id},replace:true }); },[thread,router]);
 return <p role="status" className="p-6 text-sm">Opening workspace…</p>;
}`,
  );
  cpSync(join(import.meta.dirname, "copy.mjs"), join(web, "copy.mjs"));
  patch(
    "vite.config.ts",
    "plugins: [\n      bootstrapTitlePlugin(),",
    "plugins: [\n      shiftCopy, bootstrapTitlePlugin(),",
  );
  patch(
    "vite.config.ts",
    "plugins: () => [wholeCjkFontsOnlyPlugin()]",
    "plugins: () => [shiftCopy, wholeCjkFontsOnlyPlugin()]",
  );
  patch(
    "vite.config.ts",
    "import react from",
    'import shiftCopy from "./copy.mjs";\nimport react from',
  );
  patch("vite.config.ts", 'baseName: "T3 Code"', 'baseName: "Lictory Shift"');
  execFileSync(join(root, "node_modules/.bin/vp"), ["build"], {
    cwd: web,
    stdio: "inherit",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      T3CODE_WEB_SOURCEMAP: "false",
      APP_VERSION: JSON.parse(read(join(web, "package.json"))).version,
    },
  });
  // A relay or sign-in of somebody's hosted service would let a job be reached from outside Shift.
  const server = join(root, "apps/server/dist");
  for (const name of readdirSync(server).filter((n) => n.endsWith(".mjs")))
    if (/relay\.t3\.codes|hzxSgY2cH10sDU2r|pk_live_Y2xlcm/.test(read(join(server, name))))
      throw new Error(
        `${name} was built with a hosted relay. Take it out of .env and build again.`,
      );
  const client = join(web, "dist");
  verify(client);
  rmSync(out, { force: true, recursive: true });
  cpSync(join(root, "apps/server/dist"), out, {
    recursive: true,
    filter: (p) => !p.endsWith(".map") && !p.endsWith("/client"),
  });
  cpSync(client, join(out, "client"), { recursive: true });
  symlinkSync(join(root, "apps/server/node_modules"), join(out, "node_modules"));

  console.log("SHIFT_ENGINE=" + join(out, "bin.mjs"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
