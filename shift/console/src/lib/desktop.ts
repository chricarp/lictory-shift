/**
 * What Lictory's desktop app offers the page of a server in it. Its shape is the app's:
 * `apps/platform/src/lib/desktop.ts` in Lictory. Undefined in a browser.
 */
type Desktop = {
  setBadge(count: number): void;
  /** Older apps lack it. */
  setOrganizationName?(name: string | null): void;
};
export const desktop = (globalThis as { lictoryDesktop?: Desktop }).lictoryDesktop;

/** The app opens no second window and hands a browser only an address, without the session or the form. */
export const needsBrowser = "The desktop app cannot open this. Do it in Shift in your browser.";
