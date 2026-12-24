import type { Terminal as Screen } from "@xterm/headless";
import { signInTerminal, type SignInResult } from "@lictory/shift-contracts/sign-ins";
import { ClipboardPaste, ExternalLink } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "../lib/cn.ts";
import { patient } from "../lib/code.ts";
import { CopyButton } from "../ui/bits.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { toast } from "../ui/toast.tsx";
import { deviceCode, linesOf, vendorLink, type Run } from "./screen.ts";

const emulator = patient(() => import("@xterm/headless/lib-headless/xterm-headless.mjs"));

const keys: Record<string, string> = {
  Enter: "\r",
  Backspace: "\u007f",
  Delete: "\u001b[3~",
  ArrowUp: "\u001b[A",
  ArrowDown: "\u001b[B",
  ArrowRight: "\u001b[C",
  ArrowLeft: "\u001b[D",
};

/**
 * A program on a machine, through the hub. What it prints is only ever in this page's memory. Reports
 * once how it ended, which the machine says and not the program.
 */
export default function Terminal({
  path,
  hosts,
  label,
  onResult,
}: {
  path: string;
  /** Where the program's link may lead. */
  hosts: readonly string[];
  label: string;
  onResult: (result: SignInResult) => void;
}) {
  const [lines, setLines] = useState<Run[][]>([]);
  const [linked, setLinked] = useState<string[]>([]);
  const screen = useRef<Screen | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const report = useRef(onResult);
  useEffect(() => {
    report.current = onResult;
  });

  useEffect(() => {
    let over = false;
    let frame = 0;
    const url = new URL(path, location.origin);
    url.protocol = url.protocol.replace("http", "ws");
    const ws = (socket.current = new WebSocket(url));
    ws.binaryType = "arraybuffer";
    const end = (result: SignInResult) => {
      if (over) return;
      over = true;
      report.current(result);
    };
    const ready = emulator().then(({ Terminal: Emulator }) => {
      const term = new Emulator({ ...signInTerminal, scrollback: 500, allowProposedApi: true });
      screen.current = term;
      term.onData((answer) => ws.readyState === ws.OPEN && ws.send(answer));
      term.parser.registerOscHandler(8, (data) => {
        const target = data.slice(data.indexOf(";") + 1);
        if (target) setLinked((all) => (all.includes(target) ? all : [...all, target]));
        return true;
      });
      return term;
    });
    ws.addEventListener("message", ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data === "string") return end(JSON.parse(data) as SignInResult);
      void ready.then((term) =>
        term.write(new Uint8Array(data), () => {
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => setLines(linesOf(term)));
        }),
      );
    });
    ws.addEventListener("close", () =>
      end({ account: null, problem: "The connection broke. Start again." }),
    );
    return () => {
      over = true;
      cancelAnimationFrame(frame);
      ws.close();
      void ready.then((term) => term.dispose());
      screen.current = null;
    };
  }, [path]);

  const type = (text: string) => {
    if (text && socket.current?.readyState === WebSocket.OPEN) socket.current.send(text);
  };
  const paste = (text: string) => {
    const clean = text.trim();
    type(screen.current?.modes.bracketedPasteMode ? `\u001b[200~${clean}\u001b[201~` : clean);
    input.current?.focus();
  };
  const press = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.altKey) return;
    const interrupt = event.ctrlKey && event.key === "c" && !getSelection()?.toString();
    const sent = interrupt ? "\u0003" : event.ctrlKey ? undefined : keys[event.key];
    if (!sent) return;
    event.preventDefault();
    type(sent);
  };

  const texts = lines.map((line) => line.map((run) => run.text).join(""));
  const link = vendorLink([...texts, ...linked], hosts);
  const code = deviceCode(texts);
  return (
    <div className="space-y-3">
      <div
        className="relative rounded-lg bg-code shadow-edge has-focus-visible:outline-2 has-focus-visible:outline-ring"
        // A click that selects something is not one to type.
        onClick={() => getSelection()?.isCollapsed && input.current?.focus()}
      >
        <div
          role="log"
          aria-label={label}
          className="max-h-[45dvh] min-h-44 overflow-y-auto px-3 py-2.5 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap"
        >
          {!lines.length && <p className="text-muted-foreground">Starting {label}</p>}
          {lines.map((line, y) => (
            <div key={y} className="min-h-5">
              {line.map((run, x) => (
                <span key={x} className={cn(run.look)}>
                  {run.text}
                </span>
              ))}
            </div>
          ))}
        </div>
        <textarea
          ref={input}
          autoFocus
          aria-label={`Type to ${label}`}
          rows={1}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          className="absolute bottom-0 left-0 size-px resize-none overflow-hidden opacity-0"
          value=""
          onChange={(e) => type(e.target.value)}
          onPaste={(e) => {
            e.preventDefault();
            paste(e.clipboardData.getData("text"));
          }}
          onKeyDown={press}
        />
      </div>
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        {link && (
          <a
            href={link}
            target="_blank"
            rel="noreferrer"
            className={buttonClass("primary")}
            onClick={() => input.current?.focus()}
          >
            <ExternalLink aria-hidden />
            Open {new URL(link).hostname}
          </a>
        )}
        {link && !code && (
          <Button
            onClick={async () => {
              try {
                paste(await navigator.clipboard.readText());
              } catch {
                toast("The browser did not allow it. Click the terminal and paste there.", true);
              }
            }}
          >
            <ClipboardPaste aria-hidden />
            Paste the code
          </Button>
        )}
        {link && code && (
          <span className="flex items-center gap-1">
            <code className="font-mono text-sm font-semibold">{code}</code>
            <CopyButton text={code} label="Copy the code" />
          </span>
        )}
      </div>
    </div>
  );
}
