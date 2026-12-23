import { expect, onTestFinished, test, vi } from "vitest";

/** Just enough of a page: a field, and events that go through the window first. */
async function page() {
  class HTMLElement extends EventTarget {
    tagName = "INPUT";
    value = "";
    selectionStart = 0;
    selectionEnd = 0;
    setRangeText(text: string) {
      this.value = text + this.value;
    }
  }
  const window = new EventTarget();
  vi.stubGlobal("HTMLElement", HTMLElement);
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window);
  onTestFinished(() => void vi.unstubAllGlobals());
  const { holdKeys } = await import("./keys.ts");
  const field = new HTMLElement();
  const send = (type: string, target: unknown, more = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), more);
    Object.defineProperty(event, "target", { value: target });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const press = (key: string, on: unknown = window, more = {}) =>
    send("keydown", on, { key, ...more });
  return { holdKeys, field, press, focus: () => send("focusin", field) };
}

test("what is typed before the field is there arrives in it", async () => {
  const { holdKeys, field, press, focus } = await page();
  const changed = vi.fn();
  field.addEventListener("input", changed);
  holdKeys(true);
  for (const key of ["P", "a", "x", "Backspace", "y", "Shift"]) press(key);
  expect(press("k", undefined, { ctrlKey: true })).toBe(false);
  focus();
  expect(field.value).toBe("Pay");
  expect(changed).toHaveBeenCalledOnce();
  expect(press("s", field)).toBe(false);
});

test("closed before it came, it keeps nothing", async () => {
  const { holdKeys, field, press, focus } = await page();
  holdKeys(true);
  press("a");
  holdKeys(false);
  expect(press("b")).toBe(false);
  focus();
  expect(field.value).toBe("");
});
