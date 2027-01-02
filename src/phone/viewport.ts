import { hasFocusedTextField } from "@/platform/ime";
import { cssZoomFactor, PHONE_ZOOM_EVENT } from "@/platform/zoom";

/**
 * The phone's page never zooms or scrolls as a whole. iOS zooms in on a focused field whose
 * text is under 16px (the editor's input) and scrolls the page to keep the field above the
 * keyboard; instead the page takes the visible height, so the workbench lays out above it.
 */
export function installPhoneViewport(win: Window = window): () => void {
  const root = win.document.documentElement;
  const vv = win.visualViewport;
  if (!vv) return () => {};
  let lastHeight = "";
  let lastKeyboard: boolean | null = null;
  // Android reports its keyboard (MainActivity.kt); elsewhere it is told from the visible height.
  let reported = win.navigator.userAgent.includes("Android") && "__TAURI_INTERNALS__" in win ? false : undefined;
  const fit = () => {
    // iOS keeps screen dimensions in portrait order even after the webview rotates.
    // Android in a browser can resize innerHeight itself when the keyboard opens.
    const screen = win.screen;
    const screenHeight = win.innerWidth === screen.height ? screen.width : screen.height;
    const full = Math.max(win.innerHeight, screenHeight);
    // With a hardware keyboard iOS still shows a short accessory bar over the bottom edge.
    const editing = hasFocusedTextField(win.document);
    const keyboard = reported ?? (full - vv.height > 120 || (editing && vv.height < win.innerHeight - 1));
    const zoom = cssZoomFactor(root);
    // On iOS the first visualViewport measurement can still exclude the safe areas.
    // Pinning that height in pixels leaves the webview short even after viewport-fit takes effect.
    // Under CSS zoom (Android), `100vh` scales with the zoom factor and overflows or leaves a gap,
    // while `100%` stays pinned to the viewport and `vv.height` needs `/ zoom`.
    const height = keyboard ? `${Math.round(vv.height / zoom)}px` : zoom !== 1 ? "100%" : "100vh";
    if (height !== lastHeight) {
      lastHeight = height;
      root.style.height = height;
      root.style.setProperty("--visible-height", height);
    }
    if (keyboard !== lastKeyboard) {
      lastKeyboard = keyboard;
      root.toggleAttribute("data-keyboard", keyboard);
    }
    if (win.scrollX || win.scrollY) win.scrollTo(0, 0);
  };
  fit();
  // The keyboard's resize can arrive mid-animation: measure again once it has settled.
  let settle = 0;
  const refit = () => {
    fit();
    win.clearTimeout(settle);
    settle = win.setTimeout(fit, 350);
  };
  const onAndroidKeyboard = (e: Event) => {
    reported = (e as CustomEvent<boolean>).detail;
    fit();
  };
  win.addEventListener("openidea:android-keyboard", onAndroidKeyboard);
  vv.addEventListener("resize", fit);
  win.document.addEventListener("focusin", refit);
  win.document.addEventListener("focusout", refit);
  vv.addEventListener("scroll", fit);
  win.addEventListener("scroll", fit);
  win.addEventListener(PHONE_ZOOM_EVENT, fit);
  return () => {
    win.clearTimeout(settle);
    win.document.removeEventListener("focusin", refit);
    win.document.removeEventListener("focusout", refit);
    win.removeEventListener("openidea:android-keyboard", onAndroidKeyboard);
    vv.removeEventListener("resize", fit);
    vv.removeEventListener("scroll", fit);
    win.removeEventListener("scroll", fit);
    win.removeEventListener(PHONE_ZOOM_EVENT, fit);
    root.style.height = "";
    root.style.removeProperty("--visible-height");
    root.removeAttribute("data-keyboard");
  };
}
