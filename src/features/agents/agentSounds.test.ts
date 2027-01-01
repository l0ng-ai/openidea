import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { playAgentSound } from "./agentSounds";

const playSound = vi.hoisted(() => vi.fn());
vi.mock("@/platform/sound", async (original) => ({
  ...(await original<typeof import("@/platform/sound")>()),
  playSound,
}));

const before = useProject.getState().settings;

beforeEach(() => {
  playSound.mockClear();
  useProject.setState({
    settings: { notifications: { sound: false, agentSounds: { finished: "rising", input: "none" } } } as typeof before,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  useProject.setState({ settings: before });
});

it("plays the sound of the event with Play sound off, and none for an event without one", () => {
  expect(playAgentSound("one:finished:1", "finished")).toBe(true);
  expect(playSound).toHaveBeenCalledExactlyOnceWith("rising");
  expect(playAgentSound("one:input:1", "input")).toBe(false);
  expect(playAgentSound("one:failed:1", "failed")).toBe(false);
  expect(playSound).toHaveBeenCalledTimes(1);
});

it("plays in one of the windows that receive an event", () => {
  const held = new Set<string>();
  const request = (name: string, _options: LockOptions, run: (lock: object | null) => Promise<void>) => {
    const claimed = held.has(name) ? null : {};
    held.add(name);
    return run(claimed);
  };
  vi.stubGlobal("navigator", { locks: { request } });
  expect(playAgentSound("one:finished:1", "finished")).toBe(true);
  expect(playAgentSound("one:finished:1", "finished")).toBe(true);
  expect(playSound).toHaveBeenCalledTimes(1);
  playAgentSound("one:finished:2", "finished");
  expect(playSound).toHaveBeenCalledTimes(2);
});
