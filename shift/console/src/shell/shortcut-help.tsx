import { useStore } from "../lib/store.ts";
import { Kbd } from "../ui/bits.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { letters, shortcutHelp, shortcutList } from "./shortcuts.ts";

export function ShortcutHelp() {
  const open = useStore(shortcutHelp);
  const single = useStore(letters);
  return (
    <Dialog open={open} onClose={() => shortcutHelp.set(false)} title="Shortcuts">
      <dl>
        {shortcutList.map(([keys, does]) => (
          <div key={keys} className="flex min-h-8 items-center justify-between gap-4">
            <dt>{does}</dt>
            <dd className={single || keys.startsWith("mod") ? "" : "line-through opacity-60"}>
              <Kbd keys={keys} />
            </dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
