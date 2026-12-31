import { act, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { setFileIconTheme } from "./icons";
import { TreeChevron } from "./TreeRowBody";
import styles from "./Tree.module.css";

afterEach(() => act(() => setFileIconTheme(null)));

const chevron = (expanded: boolean) => <TreeChevron expandable expanded={expanded} onToggle={() => {}} />;

it("turns one chevron, so it can animate between the two states", () => {
  const view = render(chevron(false));
  const icon = view.container.querySelector("svg")!;
  const drawing = icon.innerHTML;
  expect(icon).not.toHaveClass(styles.chevronOpen!);
  view.rerender(chevron(true));
  expect(view.container.querySelector("svg")).toBe(icon);
  expect(icon).toHaveClass(styles.chevronOpen!);
  expect(icon.innerHTML).toBe(drawing);
});

it("switches the icon when an icon theme draws the chevrons", () => {
  const view = render(chevron(true));
  const turned = view.container.querySelector("svg")!.innerHTML;
  act(() =>
    setFileIconTheme({
      file: () => null,
      folder: () => null,
      icon: (name) => (name === "chevron-down" ? "minus" : null),
    }),
  );
  const icon = view.container.querySelector("svg")!;
  expect(icon).not.toHaveClass(styles.chevronOpen!);
  expect(icon.innerHTML).not.toBe(turned);
});
