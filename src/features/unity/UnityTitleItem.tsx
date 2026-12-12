import { useRef, useState } from "react";
import { IconButton, Menu, type MenuItem, tooltipAttrs } from "@/ui";
import { executeAction, getAction } from "@/platform/actions";
import { useChromeIconSize } from "@/ui/density";
import { useTx } from "@/platform/i18n";
import { disconnectedReason, useUnity } from "./store";
import styles from "./Unity.module.css";

const MENU: MenuItem[] = [
  { kind: "action", action: "unity.refresh" },
  { kind: "action", action: "debug.attachUnity" },
  { kind: "separator" },
  { label: "Unity Settings…", run: () => void executeAction("file.settings", "languages.unity") },
];

/** Main toolbar, beside the run widget: the Unity Editor's Play, Pause and Step, and its connection. */
export function UnityTitleItem() {
  const tx = useTx();
  const state = useUnity((s) => s.state);
  const anchor = useRef<HTMLButtonElement>(null);
  const iconSize = useChromeIconSize();
  const [open, setOpen] = useState(false);

  const connected = state.kind === "connected" ? state : null;
  const reason = disconnectedReason(state);
  const playing = !!connected?.playing;
  const status = connected ? tx("Connected to Unity Editor") : tx("Not Connected to Unity Editor");
  const playReason = connected?.compileErrors && !playing ? tx("Fix the compile errors to enter Play mode") : reason;

  const button = (action: string, icon: string, off: string | null, pressed?: boolean) => {
    const title = getAction(action)?.title ?? action;
    return (
      // A disabled button gets no pointer events; the wrapper shows why.
      <span className={styles.slot} {...tooltipAttrs(off ? `${title} — ${off}` : undefined, undefined, true)}>
        <IconButton
          icon={icon}
          action={action}
          size="large"
          iconSize={iconSize}
          className={styles.button}
          pressed={pressed}
          disabled={!!off}
        />
      </span>
    );
  };

  return (
    <div className={styles.controls} role="group" aria-label={tx("Unity Editor")}>
      {button("unity.play", "run", playReason, playing)}
      {button("unity.pause", "pause", reason, !!connected?.paused)}
      {button("unity.step", "unity-step", reason ?? (playing ? null : tx("Available in Play mode")))}
      <IconButton
        ref={anchor}
        icon={connected ? "unity-connected" : "unity-disconnected"}
        size="large"
        iconSize={iconSize}
        className={styles.button}
        aria-label={status}
        title={reason ? `${status} — ${reason}` : status}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        items={[{ label: status, disabled: true, hint: reason ?? undefined }, { kind: "separator" }, ...MENU]}
        aria-label={status}
      />
    </div>
  );
}
