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
  phoneBack,
  verbatimTitle,
  ...props
}: PopupProps & { phoneView?: "page" | "detail" | "actions"; phoneBack?: boolean; verbatimTitle?: boolean }) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  if (!phone) return <Popup {...props} />;
  const menu = phoneView === "actions";
  const showBack = phoneBack ?? phoneView !== "page";
  const label = props["aria-label"];
  return (
    <Dialog
      open={props.open}
      title={verbatimTitle && typeof label === "string" ? <>{label}</> : label}
      aria-label={typeof label === "string" ? label : undefined}
      buttons={menu && !showBack ? [{ label: "Close", role: "cancel" }] : undefined}
      onClose={() => props.onClose("escape")}
      className={menu ? undefined : styles.sheet}
      phoneBottomSheet={menu}
      dismissOnBackdrop={menu}
    >
      {showBack && <Back close={props.onClose} />}
      {props.children}
    </Dialog>
  );
}
