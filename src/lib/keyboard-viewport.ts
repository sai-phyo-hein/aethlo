/**
 * Keep the app the height of the part of the screen you can see, so on a
 * phone the chat input sits right above the on-screen keyboard instead of
 * under it.
 *
 * - Android Chrome/Firefox: index.html's viewport meta asks for
 *   interactive-widget=resizes-content, so the page itself shrinks when the
 *   keyboard opens (100dvh follows).
 * - iPhone Safari ignores that and only shrinks the "visual viewport" (and
 *   scrolls the page up). Here we copy the visual viewport's height into
 *   --app-height (App.css uses it) and undo Safari's scroll, so the layout
 *   ends at the top of the keyboard.
 */
export function followKeyboard(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let frame = 0;
  const update = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      root.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
      // Safari scrolls the whole page to show the focused input; the app
      // already fits the visible area, so put it back at the top.
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    });
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
}
