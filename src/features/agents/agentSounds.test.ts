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
  expect(playSound).toHaveBeenCalledExactlyOnceWith("rising", 50);
  expect(playAgentSound("one:input:1", "input")).toBe(false);
  expect(playAgentSound("one:failed:1", "failed")).toBe(false);
  expect(playSound).toHaveBeenCalledTimes(1);
});

it("plays at the notification volume, staying silent at 0% without falling back", () => {
  useProject.setState({
    settings: { notifications: { sound: true, volume: 80, agentSounds: { finished: "rising" } } } as typeof before,
  });
  expect(playAgentSound("one:finished:1", "finished")).toBe(true);
  expect(playSound).toHaveBeenCalledExactlyOnceWith("rising", 80);
  playSound.mockClear();
  useProject.setState({
    settings: { notifications: { sound: true, volume: 0, agentSounds: { finished: "rising" } } } as typeof before,
  });
  // Still claims the event, so the notification is silent rather than playing the chime.
  expect(playAgentSound("one:finished:2", "finished")).toBe(true);
  expect(playSound).toHaveBeenCalledExactlyOnceWith("rising", 0);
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
