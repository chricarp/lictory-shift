import { useStore } from "../lib/store.ts";
import { theme } from "../lib/theme.ts";
import { letters, shortcutList } from "../shell/shortcuts.ts";
import { themes } from "../shell/sidebar.tsx";
import { Kbd, Segmented } from "../ui/bits.tsx";
import { Panel, Toggle } from "../ui/form.tsx";

export default function Appearance() {
  const chosen = useStore(theme);
  const on = useStore(letters);
  return (
    <>
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <span className="font-medium">Theme</span>
          <Segmented label="Theme" value={chosen} onChange={theme.set} options={themes} />
        </div>
      </Panel>
      <Panel title="Keyboard" className="touch:hidden">
        <div className="border-b p-4">
          <Toggle label="Single-key shortcuts" checked={on} onChange={letters.set} />
        </div>
        <dl className="px-4 py-2 sm:columns-2 sm:gap-x-10">
          {shortcutList.map(([keys, does]) => (
            <div
              key={keys}
              className="flex min-h-8 break-inside-avoid items-center justify-between gap-4"
            >
              <dt>{does}</dt>
              <dd className={on || keys.startsWith("mod") ? "" : "opacity-40"}>
                <Kbd keys={keys} />
              </dd>
            </div>
          ))}
        </dl>
      </Panel>
    </>
  );
}
