import { IconButton } from "@/ui";
import { useTx } from "@/platform/i18n";
import { useChromeIconSize } from "@/ui/density";
import { LISTEN_ACTION, useListening } from "../listen";
import styles from "./PhpListenButton.module.css";

/** Main toolbar toggle for listening to Xdebug; Customize Main Toolbar adds it. */
export function PhpListenButton() {
  const tx = useTx();
  const listening = useListening();
  const iconSize = useChromeIconSize();
  return (
    <IconButton
      icon={listening ? "debug-listening" : "debug-listen"}
      size="large"
      iconSize={iconSize}
      className={styles.titleButton}
      action={LISTEN_ACTION}
      pressed={listening}
      title={
        listening ? tx("Stop Listening for PHP Debug Connections") : tx("Start Listening for PHP Debug Connections")
      }
    />
  );
}
