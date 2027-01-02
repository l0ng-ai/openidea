import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useAiPolicy } from "@/platform/aiPolicy";
import { registerToolWindow } from "../contributions";
import { useToolWindows } from "./visible";

const Empty = () => null;

afterEach(() => {
  useAiPolicy.setState({ projectNoai: false });
});

describe("useToolWindows visibility", () => {
  it("hides a tool window whose visible predicate is false and reacts when it changes", () => {
    const dispose = registerToolWindow({
      id: "agents-visibility-test",
      title: "Agents",
      icon: "folder",
      anchor: "right",
      requiresProject: false,
      visible: () => !useAiPolicy.getState().projectNoai,
      component: Empty,
    });
    const { result } = renderHook(() => useToolWindows());
    const shown = () => result.current.some((w) => w.id === "agents-visibility-test");
    expect(shown()).toBe(true);
    act(() => useAiPolicy.setState({ projectNoai: true }));
    expect(shown()).toBe(false);
    act(() => useAiPolicy.setState({ projectNoai: false }));
    expect(shown()).toBe(true);
    dispose();
  });
});
