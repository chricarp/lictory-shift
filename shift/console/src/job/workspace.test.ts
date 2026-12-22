import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toast } from "../ui/toast.tsx";
import { openWorkspace } from "./workspace.ts";

vi.mock("../ui/toast.tsx", async (actual) => {
  const real = await actual<typeof import("../ui/toast.tsx")>();
  const said = vi.fn();
  return {
    ...real,
    toast: said,
    act: (run: () => Promise<unknown>) =>
      run().then(
        () => true,
        (error: Error) => (said(error.message, true), false),
      ),
  };
});

const url = "http://job-1.localhost/_shift/open#ticket";
const page = () => ({
  title: "",
  body: { style: {}, textContent: "" },
  documentElement: { style: {}, classList: { contains: () => false } },
});
let tab: { opener: unknown; closed: boolean; went: string | null } & Record<string, unknown>;
let answer: (response: Response) => void;
const open = vi.fn();
beforeEach(() => {
  tab = {
    opener: "the console",
    closed: false,
    went: null,
    document: page(),
    location: { replace: (to: string) => (tab.went = to) },
    close: () => (tab.closed = true),
  };
  open.mockReset().mockReturnValue(tab);
  vi.mocked(toast).mockReset();
  vi.stubGlobal("window", { open });
  vi.stubGlobal("document", page());
  vi.stubGlobal("fetch", () => new Promise<Response>((done) => (answer = done)));
});
afterEach(() => vi.unstubAllGlobals());

test("the tab opens in the click, cannot reach back, and follows the address when it comes", async () => {
  const done = openWorkspace("job-1");
  expect(open).toHaveBeenCalledOnce();
  expect(tab.opener).toBeNull();
  expect(tab.went).toBeNull();
  await vi.waitFor(() => answer(Response.json({ url })));
  await done;
  expect(tab).toMatchObject({ went: url, closed: false });
});
test("a refusal closes the tab and says why", async () => {
  const done = openWorkspace("job-1");
  const error = { kind: "conflict", message: "The job is over." };
  await vi.waitFor(() => answer(Response.json({ error }, { status: 409 })));
  await done;
  expect(tab).toMatchObject({ went: null, closed: true });
  expect(toast).toHaveBeenCalledExactlyOnceWith(error.message, true);
});
test("a tab closed meanwhile stays closed, and a blocked one is not asked for", async () => {
  const done = openWorkspace("job-1");
  tab.closed = true;
  await vi.waitFor(() => answer(Response.json({ url })));
  await done;
  expect(tab.went).toBeNull();

  open.mockReturnValue(null);
  await openWorkspace("job-1");
  expect(toast).toHaveBeenCalledOnce();
});
