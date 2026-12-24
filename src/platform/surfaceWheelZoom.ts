import { editorPrefs } from "./editorSettings";
import { useProject } from "./project";
import { wheelZoomStep } from "./wheelZoom";

/** Leave ordinary scrolling to WebKit without a blocking wheel listener while zoom is off. */
export function installSurfaceWheelZoom(
  host: HTMLElement,
  step: (delta: number) => void,
  skip?: (event: WheelEvent) => boolean,
): () => void {
  const onWheel = (event: WheelEvent) => {
    const zoom = wheelZoomStep(event);
    if (zoom === null || skip?.(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (zoom) step(zoom);
  };
  let listening = false;
  const sync = () => {
    const enabled = editorPrefs().general.wheelZoom;
    if (enabled === listening) return;
    listening = enabled;
    if (enabled) host.addEventListener("wheel", onWheel, { capture: true, passive: false });
    else host.removeEventListener("wheel", onWheel, true);
  };
  sync();
  const unsubscribe = useProject.subscribe((state, prev) => {
    if (state.settings !== prev.settings) sync();
  });
  return () => {
    unsubscribe();
    host.removeEventListener("wheel", onWheel, true);
  };
}
