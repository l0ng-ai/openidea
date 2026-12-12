import { expect, it } from "vitest";
import { executeAction } from "@/platform/actions";
import { useMenuSlotItems } from "@/workbench/contributions";
import { activate } from "./index";
import { closePairDialog, usePairDialog } from "./model";

it("opens the pairing dialog from Tools while the feature is active", async () => {
  const pairingItem = () => useMenuSlotItems.getState().slots.pluginTools?.find((i) => i.action === "mobile.pair");
  const dispose = activate();
  try {
    const item = pairingItem();
    expect(item?.label).toBe("Pair Mobile Device…");
    await executeAction(item!.action);
    expect(usePairDialog.getState().open).toBe(true);
  } finally {
    closePairDialog();
    dispose();
  }
  expect(pairingItem()).toBeUndefined();
});
