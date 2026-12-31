/*
 * Motion that CSS cannot start on its own (app/globals.css has the moves):
 * a dialog leaving, and one state crossfading into the next. DOM only, and
 * nothing here runs under reduced motion beyond the instant change.
 */

/** Longer than any exit (--dur-exit), in case the animation never ends. */
const EXIT_TIMEOUT_MS = 320;

/**
 * Plays a dialog's exit, then calls `done` (by default, closes it). `panel` is
 * the element that moves, when it is not the dialog itself.
 */
export function closeWithMotion(dialog: HTMLElement, done: () => void, panel: HTMLElement = dialog): void {
  if (dialog.hasAttribute("data-closing")) return;
  dialog.setAttribute("data-closing", "");
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    panel.removeEventListener("animationend", onEnd);
    done();
    // Still on screen (the caller kept it): as if it had never been closing.
    dialog.removeAttribute("data-closing");
  };
  const onEnd = (event: Event) => {
    if (event.target === panel) finish();
  };
  const timer = setTimeout(finish, EXIT_TIMEOUT_MS);
  panel.addEventListener("animationend", onEnd);
}

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A still copy of what `node` shows, to fade out over what replaces it. It is
 * inert and unnamed: nothing can find, focus or read it.
 */
export function snapshot(node: HTMLElement): HTMLElement {
  const ghost = node.cloneNode(true) as HTMLElement;
  for (const el of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) {
    for (const name of ["id", "data-testid", "role", "name", "aria-live", "aria-label", "aria-busy"]) el.removeAttribute(name);
  }
  // The copy is shown as it was on screen, not replaying its own entrance.
  for (const el of [ghost, ...ghost.querySelectorAll<HTMLElement>(".skeleton")]) el.style.animation = "none";
  ghost.setAttribute("aria-hidden", "true");
  ghost.setAttribute("inert", "");
  return ghost;
}

/** Fades `ghost` out over `node` while `node` fades in: both in the same place. */
export function crossfade(node: HTMLElement, ghost: HTMLElement, duration = 150): void {
  const parent = node.parentElement;
  if (!parent || reducedMotion() || typeof node.animate !== "function") return;
  if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
  Object.assign(ghost.style, {
    position: "absolute",
    top: `${node.offsetTop}px`,
    left: `${node.offsetLeft}px`,
    width: `${node.offsetWidth}px`,
    height: `${node.offsetHeight}px`,
    margin: "0",
    overflow: "hidden",
    pointerEvents: "none",
  });
  parent.appendChild(ghost);
  const timing = { duration, easing: "cubic-bezier(0, 0, 0.15, 1)" };
  node.animate([{ opacity: 0 }, { opacity: 1 }], timing);
  const out = ghost.animate([{ opacity: 1 }, { opacity: 0 }], { ...timing, fill: "forwards" });
  const remove = () => ghost.remove();
  out.finished.then(remove, remove);
}

/**
 * A ref for a loading placeholder (`.skeleton`): when what it stood for
 * arrives, a copy of it stays where it was and fades out over the content in
 * 150 ms, which is the crossfade of the two in one cell. All of a screen's
 * placeholders leave together: nothing is staggered.
 */
export function placeholderRef(node: HTMLElement | null) {
  if (!node) return;
  // React calls this while the node is still on the page.
  return () => fadeAway(node);
}

function fadeAway(node: HTMLElement): void {
  // The outermost placeholder leaves for all those inside it.
  if (reducedMotion() || typeof node.animate !== "function" || node.parentElement?.closest(".skeleton")) return;
  // One that never showed (under 150 ms) is simply replaced.
  if (!(Number(getComputedStyle(node).opacity) > 0)) return;
  const rect = node.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  // Inside a dialog it stays there: the top layer is above the page.
  const dialog = node.closest("dialog");
  const home = dialog ?? document.body;
  const origin = dialog ? dialog.getBoundingClientRect() : { top: -window.scrollY, left: -window.scrollX };
  const ghost = snapshot(node);
  Object.assign(ghost.style, {
    position: "absolute",
    top: `${rect.top - origin.top + (dialog?.scrollTop ?? 0)}px`,
    left: `${rect.left - origin.left + (dialog?.scrollLeft ?? 0)}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: "0",
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "1",
  });
  home.appendChild(ghost);
  const out = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: 150,
    easing: "cubic-bezier(0, 0, 0.15, 1)",
    fill: "forwards",
  });
  const remove = () => ghost.remove();
  out.finished.then(remove, remove);
}
