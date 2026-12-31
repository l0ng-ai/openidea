import { StrictMode, useRef } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useExitFade } from "./exitFade";

function Surface() {
  const ref = useRef<HTMLDivElement>(null);
  useExitFade(ref);
  return (
    <div ref={ref} role="dialog" id="surface">
      <span id="inner">Text</span>
    </div>
  );
}

const leaving = () => document.querySelectorAll<HTMLElement>("[data-leaving]");

afterEach(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
  delete document.documentElement.dataset.reduceMotion;
});

it("leaves an inert picture of a closing surface until its fade ends", async () => {
  let finish = () => {};
  Element.prototype.animate = vi.fn(
    () => ({ finished: new Promise<void>((resolve) => (finish = resolve)) }) as unknown as Animation,
  );
  const view = render(<Surface />, { wrapper: StrictMode });
  await act(async () => {});
  expect(leaving()).toHaveLength(0);

  view.rerender(<></>);
  await act(async () => {});
  expect(leaving()).toHaveLength(1);
  expect(leaving()[0]!.inert).toBe(true);
  expect(document.querySelector('[role="dialog"], #surface, #inner')).toBeNull();

  await act(async () => finish());
  expect(leaving()).toHaveLength(0);
});

it("leaves nothing under reduced motion", async () => {
  Element.prototype.animate = vi.fn();
  document.documentElement.dataset.reduceMotion = "";
  render(<Surface />).rerender(<></>);
  await act(async () => {});
  expect(leaving()).toHaveLength(0);
});
