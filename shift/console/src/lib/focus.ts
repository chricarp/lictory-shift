/** After an act its button is often gone. Who used the keyboard goes on at the top of the page. */
export const refocus = () => {
  if (document.activeElement === document.body)
    document.querySelector<HTMLElement>("#main h1")?.focus({ preventScroll: true });
};
