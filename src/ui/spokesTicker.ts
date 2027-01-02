/**
 * Turns every spokes `Spinner` from one shared timer, eight steps a second. As an infinite
 * CSS animation WebKitGTK ticks them on every frame and redraws the window each time, which
 * costs about a quarter of a core for as long as a terminal command runs.
 */
import { reducedMotion } from "@/platform/motion";

const STEPS = 8;
export const STEP_MS = 1000 / STEPS;

const nodes = new Set<SVGElement>();
let timer: number | null = null;
let step = 0;

const transform = () => `rotate(${(step * 360) / STEPS}deg)`;

function tick() {
  if (reducedMotion()) return;
  step = (step + 1) % STEPS;
  const value = transform();
  for (const node of nodes) {
    if (node.closest("[data-kept-hidden], [hidden]")) continue;
    node.style.transform = value;
  }
}

/** Runs the timer only while a spinner is mounted and the window can be seen. */
function sync() {
  const run = nodes.size > 0 && !document.hidden;
  if (run && timer === null) timer = window.setInterval(tick, STEP_MS);
  if (!run && timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

/** Spins `node` in step with every other spokes spinner until the returned function is called. */
export function spinSpokes(node: SVGElement): () => void {
  if (nodes.size === 0) document.addEventListener("visibilitychange", sync);
  nodes.add(node);
  node.style.transform = transform();
  sync();
  return () => {
    if (!nodes.delete(node)) return;
    if (nodes.size === 0) document.removeEventListener("visibilitychange", sync);
    sync();
  };
}
