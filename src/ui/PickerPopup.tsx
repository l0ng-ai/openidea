import { useMemo } from "react";
import { useFormFactor } from "@/platform/formFactor";
import { Dialog, useSheetNav } from "./Dialog";
import { Popup, type PopupProps } from "./Popup";
import styles from "./PickerPopup.module.css";

function Back({ close }: { close: PopupProps["onClose"] }) {
  useSheetNav(useMemo(() => ({ back: () => close("escape"), backLabel: "Back" }), [close]));
  return null;
}

/** On phones, search on a page and show a row's actions in a bottom sheet. */
export function PickerPopup({
  phoneView = "page",
  ...props
}: PopupProps & { phoneView?: "page" | "detail" | "actions" }) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  if (!phone) return <Popup {...props} />;
  const menu = phoneView === "actions";
  return (
    <Dialog
      open={props.open}
      title={props["aria-label"]}
      onClose={() => props.onClose("escape")}
      className={menu ? undefined : styles.sheet}
      phoneBottomSheet={menu}
      dismissOnBackdrop={menu}
    >
      {phoneView !== "page" && <Back close={props.onClose} />}
      {props.children}
    </Dialog>
  );
}
