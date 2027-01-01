import { afterEach, expect, it, vi } from "vitest";
import { closePopup, useLspPopup } from "@/editor/lsp/popupStore";
import { showTargetFiles } from "./targetFiles";

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: async () => [],
}));

afterEach(() => closePopup());

it("lists the targets by their name", async () => {
  const range = { start: { line: 2, col: 0 }, end: { line: 2, col: 0 } };
  await showTargetFiles(
    ["/p/a/Order.java", "/p/b/Order.java"].map((path) => ({ path, range, name: "Order", kind: "class" as const })),
  );
  const { popup } = useLspPopup.getState();
  if (popup?.kind !== "list") throw new Error("no list");
  expect(popup.items.map((item) => item.label)).toEqual(["Order", "Order"]);
});
