import { useRef, useState } from "react";
import { BarButton, Icon, IconButton, Menu, type MenuItem } from "@/ui";
import { executeAction, getAction } from "@/platform/actions";
import { useChromeIconSize } from "@/ui/density";
import { useTx } from "@/platform/i18n";
import { showStatusInfo } from "@/workbench/contributions";
import { disconnectedReason, pipelineStatusLines, useUnity, useUnityPipeline } from "./store";
import styles from "./Unity.module.css";

const MENU: MenuItem[] = [
  { kind: "action", action: "unity.recompile" },
  { kind: "action", action: "unity.runEditModeTests" },
  { kind: "action", action: "unity.runPlayModeTests" },
  { kind: "action", action: "unity.showConsole" },
  { kind: "action", action: "unity.captureGameView" },
  { kind: "action", action: "unity.captureSceneView" },
  { kind: "action", action: "unity.saveScreenshot" },
  { kind: "action", action: "unity.refresh" },
  { kind: "action", action: "debug.attachUnity" },
  { kind: "action", action: "unity.addPackage" },
  { kind: "action", action: "unity.showProjectModel" },
  { kind: "separator" },
  { label: "Unity Settings…", run: () => void executeAction("file.settings", "languages.unity") },
];

/** Main toolbar, beside the run widget: the Unity Editor's Play, Pause and Step, and its connection. */
export function UnityTitleItem() {
  const tx = useTx();
  const state = useUnity((s) => s.state);
  const pipeline = useUnityPipeline((s) => s.state);
  const anchor = useRef<HTMLButtonElement>(null);
  const iconSize = useChromeIconSize();
  const [open, setOpen] = useState(false);

  const connected = state.kind === "connected" ? state : null;
  const reason = disconnectedReason(state);
  const playing = !!connected?.playing;
  const status =
    connected || pipeline.kind === "connected" ? tx("Connected to Unity Editor") : tx("Not Connected to Unity Editor");
  const playReason = connected?.compileErrors && !playing ? tx("Fix the compile errors to enter Play mode") : reason;
  const pipelineLines = pipelineStatusLines(pipeline);
  const pipelineTitle = pipelineLines.length ? pipelineLines.join(" · ") : null;

  const button = (action: string, icon: string, off: string | null, pressed?: boolean) => {
    const title = getAction(action)?.title ?? action;
    const why = off && `${title} — ${off}`;
    return (
      <IconButton
        icon={icon}
        action={action}
        size="large"
        iconSize={iconSize}
        className={styles.button}
        aria-label={title}
        title={why ?? title}
        pressed={pressed}
        // Not `disabled`: the keyboard reaches the button, which then says why it is off.
        aria-disabled={!!off}
        aria-description={off ?? undefined}
        onClick={(e) => {
          if (!why) return;
          e.preventDefault();
          showStatusInfo(why);
        }}
      />
    );
  };

  return (
    <div className={styles.controls} role="group" aria-label={tx("Unity Editor")}>
      {button("unity.play", "run", playReason, playing)}
      {button("unity.pause", "pause", reason, !!connected?.paused)}
      {button("unity.step", "unity-step", reason ?? (playing ? null : tx("Available in Play mode")))}
      <IconButton
        ref={anchor}
        icon={connected || pipeline.kind === "connected" ? "unity-connected" : "unity-disconnected"}
        size="large"
        iconSize={iconSize}
        className={styles.button}
        aria-label={status}
        title={pipelineTitle ? `${status} — ${pipelineTitle}` : reason ? `${status} — ${reason}` : status}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        items={[
          { label: status, disabled: true, hint: pipelineLines.length ? undefined : (reason ?? undefined) },
          ...pipelineLines.map((label): MenuItem => ({ label, disabled: true })),
          { kind: "separator" },
          ...MENU,
        ]}
        aria-label={status}
      />
    </div>
  );
}

export function UnityPipelineStatus() {
  const tx = useTx();
  const pipeline = useUnityPipeline((s) => s.state);
  const lines = pipelineStatusLines(pipeline);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!lines.length) {
    if (open) setOpen(false);
    return null;
  }
  const label = [tx("Unity Editor"), ...lines].join(" · ");
  return (
    <>
      <BarButton
        ref={anchor}
        tooltip={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="unity-connected" size={14} />
        <span className={styles.status}>{lines.at(-1)}</span>
      </BarButton>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        items={[
          ...lines.map((label): MenuItem => ({ label, disabled: true })),
          { kind: "separator" },
          { kind: "action", action: "unity.recompile" },
        ]}
        aria-label={label}
      />
    </>
  );
}
