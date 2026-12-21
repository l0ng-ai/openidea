import { afterEach, expect, it } from "vitest";

import { formatBinding, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";

import { deleteShortcut } from "../deleteKey";

const initialKeymap = useKeymap.getState();
const initialPlatform = usePlatform.getState();
afterEach(() => {
  useKeymap.setState(initialKeymap, true);
  usePlatform.setState(initialPlatform, true);
});

it("labels the menus only with a Delete key the trees can take", () => {
  usePlatform.setState({ os: "windows" });
  useKeymap.setState({
    preset: "intellij-windows",
    overrides: { "project.delete": ["Ctrl+K Ctrl+D", "Shift+Delete"] },
  });
  expect(deleteShortcut()).toBe(formatBinding("Shift+Delete"));
  useKeymap.setState({ overrides: { "project.delete": ["Ctrl+K Ctrl+D"] } });
  expect(deleteShortcut()).toBeUndefined();
});
