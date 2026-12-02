/**
 * The motion vocabulary shared by every component: easings, durations and a few imperative helpers built on the Web
 * Animations API. Everything animates `transform` (or the individual `scale` / `translate` properties) and `opacity`
 * only, so it stays on the compositor; and nothing moves when the OS asks for reduced motion.
 */

/** Out-quint: fast start, soft landing (panels, pills, rows). */
export const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
/** A small overshoot: presses releasing, icons popping in. */
export const SPRING = "cubic-bezier(0.34, 1.56, 0.64, 1)";

export const DURATION = {
  press: 150,
  release: 220,
  ripple: 380,
  glide: 200,
  panel: 200,
  backdrop: 180,
  flash: 400,
  row: 220,
  route: 220,
} as const;

export function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function canAnimate(el: Element | null | undefined): el is HTMLElement {
  return !!el && typeof (el as HTMLElement).animate === "function" && !reducedMotion();
}

/** A crisp pulse on a value that just changed under the user's hand (MAX, a preset): a quick swell and settle. */
export function pulse(el: HTMLElement | null | undefined): void {
  if (!canAnimate(el)) return;
  el.style.transformOrigin = getComputedStyle(el).textAlign === "right" ? "100% 50%" : "0 50%";
  el.animate(
    [
      { transform: "scale(1)", opacity: 1 },
      { transform: "scale(1.045)", opacity: 0.7, offset: 0.35 },
      { transform: "scale(1)", opacity: 1 },
    ],
    { duration: 300, easing: SPRING },
  );
}

/** A soft cross-fade of a region whose content was just swapped (a chart's asset or mode). */
export function crossfade(el: HTMLElement | null | undefined): void {
  if (!canAnimate(el)) return;
  el.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
}

/** The entrance of cards and rows after a route change: fade and rise, one after another (capped at 8 steps). */
export function staggerIn(elements: Iterable<Element>, stepMs = 40): void {
  if (reducedMotion()) return;
  let i = 0;
  for (const el of elements) {
    if (!canAnimate(el)) continue;
    el.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], {
      duration: 260,
      delay: Math.min(i, 8) * stepMs,
      easing: EASE_OUT,
      fill: "backwards",
    });
    i++;
  }
}
