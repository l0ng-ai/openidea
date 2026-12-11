import { describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import { hasIcon } from "@/ui/icons";
import { registerVcsActions } from "../actions";

// Customize Main Toolbar › Add… offers only visible actions that have an icon.
describe("Git › Merge… in Customize Main Toolbar", () => {
  it("has an icon, so Add… can offer it", () => {
    const unregister = registerVcsActions();
    try {
      const action = getAction("vcs.merge");
      expect(action).toBeDefined();
      expect(action?.hidden).toBeFalsy();
      expect(action?.icon).toBe("git-merge");
      expect(hasIcon(action!.icon!)).toBe(true);
    } finally {
      unregister();
    }
  });
});
