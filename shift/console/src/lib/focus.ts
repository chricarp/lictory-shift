/** As a ref: a box that scrolls opens at its end, where output says what went wrong. */
export const toEnd = (element: HTMLElement | null) => {
  if (element) element.scrollTop = element.scrollHeight;
};
/** After an act its button is often gone. Who used the keyboard goes on at the top of the page. */
export const refocus = () => {
  if (document.activeElement === document.body)
    document.querySelector<HTMLElement>("#main h1")?.focus({ preventScroll: true });
};
