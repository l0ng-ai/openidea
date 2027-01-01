import { afterAll, beforeAll, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useConsole } from "./store";

let dispose: (() => void) | undefined;

beforeAll(async () => {
  setContext("projectOpen", true);
  const { activate } = await import("./index");
  dispose = activate();
});
afterAll(() => {
  dispose?.();
  setContext("projectOpen", false);
});

it("registers a Find Action command that clears the Python Console output", async () => {
  const action = getAction("python.console.clear");
  expect(action).toMatchObject({ title: "Clear Console", category: "Tools" });
  useConsole.setState({ output: [{ text: ">>> 1\n" }] });
  await action!.run({ ctx: {} });
  expect(useConsole.getState().output).toEqual([]);
});
