import { afterEach, describe, expect, it, vi } from "vitest";
import { installAndroidPredictiveBack } from "./androidEvents";

describe("installAndroidPredictiveBack", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("translates the active layer during progress and springs back cleanly on cancel", () => {
    vi.useFakeTimers();
    const page = document.createElement("div");
    Object.defineProperty(page, "offsetWidth", { value: 400 });
    document.body.append(page);
    const onProgress = vi.fn();
    const off = installAndroidPredictiveBack({
      canGoBack: () => true,
      target: () => page,
      onProgress,
    });
    try {
      window.dispatchEvent(new CustomEvent("openidea:android-back-progress", { detail: { progress: 0.5, edge: 0 } }));
      expect(page.dataset.swiping).toBe("x");
      expect(page.style.translate).toBe("80px 0");
      expect(page.style.getPropertyValue("--swipe-progress")).toBe("0.500");
      expect(onProgress).toHaveBeenLastCalledWith(0.5);

      window.dispatchEvent(new Event("openidea:android-back-cancel"));
      expect(page.style.translate).toBe("0px 0");
      vi.advanceTimersByTime(220);
      expect(page.style.translate).toBe("");
      expect(page.hasAttribute("data-swiping")).toBe(false);
    } finally {
      off();
      page.remove();
    }
  });
});
