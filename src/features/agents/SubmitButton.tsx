import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { Button, Icon, Spinner, tooltipAttrs, type ButtonProps } from "@/ui";
import styles from "./SubmitButton.module.css";

export function SubmitButton({
  label,
  pending = false,
  variant = "primary",
  ...props
}: Pick<ButtonProps, "disabled" | "onClick" | "variant"> & {
  label: "Start" | "Starting…" | "Send" | "Queue" | "Stop";
  pending?: boolean;
}) {
  const tx = useTx();
  const name = tx(label);
  const stop = label === "Stop";
  return (
    <Button
      {...props}
      variant={variant}
      size="small"
      className={clsx(styles.submit, stop && styles.stop)}
      aria-label={name}
      {...tooltipAttrs(name)}
    >
      {pending ? <Spinner size={12} /> : <Icon name={stop ? "stop" : "arrow-up"} size={stop ? 16 : 14} />}
    </Button>
  );
}
