import { hasFocusedTextField } from "@/platform/ime";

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
  const fit = () => {
    // iOS keeps screen dimensions in portrait order even after the webview rotates.
    // Android can resize innerHeight itself when the keyboard opens.
    const screen = win.screen;
    const screenHeight = win.innerWidth === screen.height ? screen.width : screen.height;
    const full = Math.max(win.innerHeight, screenHeight);
    // With a hardware keyboard iOS still shows a short accessory bar over the bottom edge.
    const editing = hasFocusedTextField(win.document);
    const keyboard = full - vv.height > 120 || (editing && vv.height < win.innerHeight - 1);
    // On iOS the first visualViewport measurement can still exclude the safe areas.
    // Pinning that height in pixels leaves the webview short even after viewport-fit takes effect.
    const height = keyboard ? `${Math.round(vv.height)}px` : "100vh";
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
  vv.addEventListener("resize", fit);
  win.document.addEventListener("focusin", refit);
  win.document.addEventListener("focusout", refit);
  vv.addEventListener("scroll", fit);
  win.addEventListener("scroll", fit);
  return () => {
    win.clearTimeout(settle);
    win.document.removeEventListener("focusin", refit);
    win.document.removeEventListener("focusout", refit);
    vv.removeEventListener("resize", fit);
    vv.removeEventListener("scroll", fit);
    win.removeEventListener("scroll", fit);
    root.style.height = "";
    root.style.removeProperty("--visible-height");
    root.removeAttribute("data-keyboard");
  };
}
