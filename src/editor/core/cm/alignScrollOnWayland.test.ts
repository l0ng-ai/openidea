import { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { alignScrollOnWayland } from "./alignScrollOnWayland";

let view: EditorView | undefined;
const initialPlatform = usePlatform.getState();

afterEach(() => {
  view?.destroy();
  view = undefined;
  usePlatform.setState(initialPlatform);
});

function scroller(wayland: boolean, webkitVersion: string | null = "2.52.6") {
  usePlatform.setState({ os: "linux", wayland, webkitVersion });
  view = new EditorView({ parent: document.body, doc: "a\n".repeat(200) });
  const element = view.scrollDOM;
  let top = 0;
  const write = vi.fn((value: number) => {
    top = value;
  });
  Object.defineProperties(element, {
    onscrollend: { value: null },
    scrollTop: { get: () => top, set: write },
  });
  view.dispatch({ effects: StateEffect.appendConfig.of(alignScrollOnWayland) });
  return {
    write,
    scroll(value: number) {
      top = value;
      element.dispatchEvent(new Event("scroll"));
    },
    end() {
      element.dispatchEvent(new Event("scrollend"));
    },
  };
}

it("realigns once at the end of a vertical scroll and preserves its offset", () => {
  const { scroll, end, write } = scroller(true);
  scroll(30);
  scroll(60);
  expect(write).not.toHaveBeenCalled();
  end();
  expect(write.mock.calls).toEqual([[59], [60]]);
  // WebKit reports the correction as a second scroll and scrollend at the same offset.
  scroll(60);
  end();
  expect(write.mock.calls).toEqual([[59], [60]]);
  scroll(0);
  end();
  expect(write.mock.calls).toEqual([[59], [60], [1], [0]]);
});

it("leaves WebKitGTK 2.54 and newer alone, whose compositor no longer needs the realign", () => {
  const latest = scroller(true, "2.54.4");
  latest.scroll(60);
  latest.end();
  expect(latest.write).not.toHaveBeenCalled();
});

it("leaves horizontal scrolls and non-Wayland views alone", () => {
  const wayland = scroller(true);
  wayland.scroll(0);
  wayland.end();
  expect(wayland.write).not.toHaveBeenCalled();
  view?.destroy();

  const x11 = scroller(false);
  x11.scroll(60);
  x11.end();
  expect(x11.write).not.toHaveBeenCalled();
});
