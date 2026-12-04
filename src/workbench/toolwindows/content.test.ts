import { describe, expect, it } from "vitest";
import {
  canSelectAdjacentContent,
  closeSelectedContent,
  contentTabRegistry,
  selectAdjacentContent,
  togglePinSelectedContent,
} from "./content";

describe("tool window content tabs", () => {
  it("closes the selected tab of the first strip that can, else reports false", () => {
    const closed: string[] = [];
    const register = contentTabRegistry("run");
    expect(contentTabRegistry("run")).toBe(register);
    const disposeA = register({ closeSelected: () => false, togglePinSelected: () => false });
    const disposeB = register({ closeSelected: () => (closed.push("b"), true), togglePinSelected: () => false });
    expect(closeSelectedContent("run")).toBe(true);
    expect(closed).toEqual(["b"]);
    disposeB();
    expect(closeSelectedContent("run")).toBe(false);
    disposeA();
    expect(closeSelectedContent("other")).toBe(false);
  });

  it("pins the selected tab of the first strip that can, else reports false", () => {
    const pinned: string[] = [];
    const register = contentTabRegistry("find");
    const disposeA = register({ closeSelected: () => false, togglePinSelected: () => false });
    const disposeB = register({ closeSelected: () => false, togglePinSelected: () => (pinned.push("b"), true) });
    expect(togglePinSelectedContent("find")).toBe(true);
    expect(pinned).toEqual(["b"]);
    disposeB();
    expect(togglePinSelectedContent("find")).toBe(false);
    disposeA();
  });

  it("selects the next or previous tab of the first strip with more than one", () => {
    const moves: number[] = [];
    const register = contentTabRegistry("terminal");
    const single = { closeSelected: () => false, togglePinSelected: () => false, canSelectAdjacent: () => false };
    const disposeA = register({ ...single, selectAdjacent: () => false });
    expect(canSelectAdjacentContent("terminal")).toBe(false);
    expect(selectAdjacentContent("terminal", 1)).toBe(false);
    const disposeB = register({
      ...single,
      canSelectAdjacent: () => true,
      selectAdjacent: (delta) => (moves.push(delta), true),
    });
    expect(canSelectAdjacentContent("terminal")).toBe(true);
    expect(selectAdjacentContent("terminal", 1)).toBe(true);
    expect(selectAdjacentContent("terminal", -1)).toBe(true);
    expect(moves).toEqual([1, -1]);
    disposeB();
    disposeA();
  });
});
