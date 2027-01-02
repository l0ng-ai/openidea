import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { Button, Icon, Spinner, tooltipAttrs, type ButtonProps, type IconName } from "@/ui";
import styles from "./SubmitButton.module.css";

export type SubmitButtonLabel =
  | "Start"
  | "Starting…"
  | "Start Swarm"
  | "Create Task"
  | "Send"
  | "Queue"
  | "Steer"
  | "Send now"
  | "Stop"
  | "Stop This Turn"
  | "Stopping…";

function iconFor(label: SubmitButtonLabel): { name: IconName; size: number } {
  if (label === "Stop" || label === "Stop This Turn" || label === "Stopping…") return { name: "stop", size: 16 };
  if (label === "Queue") return { name: "queue", size: 16 };
  if (label === "Steer" || label === "Send now") return { name: "new-line", size: 14 };
  return { name: "arrow-up", size: 14 };
}

export function SubmitButton({
  label,
  tooltip,
  pending = false,
  variant = "primary",
  ...props
}: Pick<ButtonProps, "disabled" | "onClick" | "variant"> & {
  label: SubmitButtonLabel;
  tooltip?: string;
  pending?: boolean;
}) {
  const tx = useTx();
  const name = tx(label);
  const tip = tooltip ?? name;
  const stop = label === "Stop" || label === "Stop This Turn" || label === "Stopping…";
  const icon = iconFor(label);
  return (
    <Button
      {...props}
      variant={variant}
      size="small"
      className={clsx(styles.submit, stop && styles.stop)}
      aria-label={name}
      {...tooltipAttrs(tip)}
    >
      {pending ? <Spinner size={12} /> : <Icon name={icon.name} size={icon.size} />}
    </Button>
  );
}
