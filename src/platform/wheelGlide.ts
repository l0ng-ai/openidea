/**
 * macOS Smooth scrolling (`wheel_glide.rs`) turns each mouse wheel step into small pixel-precise
 * events that look like a trackpad's, and says here which device they come from.
 */
let gliding = false;

if (typeof window !== "undefined")
  window.addEventListener("ide:wheel-glide", (e) => {
    gliding = (e as CustomEvent<boolean>).detail;
  });

/** Whether wheel events come from a mouse wheel, which has no gestures and no inertia. */
export const wheelGlides = () => gliding;
