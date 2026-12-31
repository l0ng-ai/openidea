import { afterEach, expect, it, vi } from "vitest";
import { useFormFactor } from "@/platform/formFactor";
import { pageGate, type PageGate } from "./pageGate";
import { setMobilePage } from "./store";

let gate: PageGate | undefined;
afterEach(() => {
  gate?.dispose();
  useFormFactor.setState({ formFactor: "desktop", touch: false });
});

it("loads at once on a desktop", () => {
  const load = vi.fn();
  gate = pageGate("todo", load);
  gate.request();
  expect(load).toHaveBeenCalledOnce();
});

it("waits for the page on a phone, and loads once for several requests", () => {
  useFormFactor.setState({ formFactor: "phone", touch: true });
  setMobilePage("more");
  const load = vi.fn();
  gate = pageGate("todo", load);
  gate.request();
  gate.request();
  expect(load).not.toHaveBeenCalled();
  expect(gate.waiting()).toBe(true);
  setMobilePage("tool:project");
  expect(load).not.toHaveBeenCalled();
  setMobilePage("tool:todo");
  expect(load).toHaveBeenCalledOnce();
  // Coming back does not load again; a request while the page is shown does.
  setMobilePage("more");
  setMobilePage("tool:todo");
  expect(load).toHaveBeenCalledOnce();
  gate.request();
  expect(load).toHaveBeenCalledTimes(2);
});

it("loads what waited when the window becomes a desktop, unless it was cancelled", () => {
  useFormFactor.setState({ formFactor: "phone", touch: true });
  setMobilePage("more");
  const load = vi.fn();
  gate = pageGate("todo", load);
  gate.request();
  gate.cancel();
  useFormFactor.setState({ formFactor: "tablet" });
  expect(load).not.toHaveBeenCalled();
  useFormFactor.setState({ formFactor: "phone" });
  gate.request();
  useFormFactor.setState({ formFactor: "tablet" });
  expect(load).toHaveBeenCalledOnce();
});
