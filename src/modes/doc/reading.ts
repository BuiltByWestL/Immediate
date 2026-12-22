import { ui } from "../../lib/app.svelte";

/**
 * For the part of a document that scrolls: takes the keyboard when the document opens, so
 * Page Down, Space, Home/End and the document's own shortcuts work without clicking first.
 */
export function reading(el: HTMLElement) {
  el.tabIndex = 0;
  el.style.outline = "none";
  if (!ui.dialog && !ui.confirm) el.focus({ preventScroll: true });
}
