/** The Analyze Stack Trace dialog and the console a trace opens in. */
import { useState } from "react";
import { fontWeightOf } from "@/platform/editorSettings";
import { resolveMonoFont } from "@/platform/fonts";
import { hasDesktopClipboard } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Checkbox, Dialog, T } from "@/ui";
import { toolWindowService } from "@/workbench/contributions";
import { detectsCopiedTraces, setDetectsCopiedTraces } from "./clipboardTraces";
import { ConsoleView } from "./ConsoleView";
import { addStackTrace, useStackTraces, type TraceTab } from "./stackTrace";
import styles from "./StackTrace.module.css";

export function StackTraceDialogOverlay() {
  const initial = useStackTraces((s) => s.dialog);
  if (initial === null) return null;
  return <StackTraceDialog initial={initial} />;
}

function StackTraceDialog({ initial }: { initial: string }) {
  const [text, setText] = useState(initial);
  const [detect, setDetect] = useState(detectsCopiedTraces);
  const editor = useProject((s) => s.settings?.editor);
  const { family, size } = resolveMonoFont(undefined, editor);
  const close = () => useStackTraces.setState({ dialog: null });
  const ok = () => {
    if (!addStackTrace(text)) return;
    close();
    toolWindowService().show("run", true);
  };
  return (
    <Dialog
      open
      title="Analyze Stack Trace"
      onClose={close}
      width={634}
      minWidth={340}
      minHeight={220}
      resizable="both"
      className={styles.dialog}
      buttons={[
        { label: "Analyze", role: "default", disabled: !text.trim(), onClick: ok },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <label className={styles.label} htmlFor="stacktrace-text">
          <T>Put a stack trace or a complete thread dump here:</T>
        </label>
        <textarea
          id="stacktrace-text"
          className={styles.text}
          spellCheck={false}
          style={{
            fontFamily: family,
            fontSize: size,
            fontWeight: fontWeightOf(editor?.fontWeight, 400),
            lineHeight: editor?.lineHeight ? `${editor.lineHeight}px` : undefined,
            tabSize: editor?.tabSize || 4,
          }}
          value={text}
          onChange={(e) => setText(e.target.value)}
          data-autofocus=""
        />
        {hasDesktopClipboard() && (
          <Checkbox
            className={styles.option}
            checked={detect}
            onChange={(on) => {
              setDetect(on);
              setDetectsCopiedTraces(on);
            }}
            label="Automatically detect and analyze thread dumps copied to the clipboard outside of OpenIDEA"
          />
        )}
      </div>
    </Dialog>
  );
}

/** A trace tab's console in the Run tool window. */
export function StackTracePanel({ tab }: { tab: TraceTab }) {
  const root = useProject((s) => s.project?.root ?? "/");
  return (
    <ConsoleView
      model={tab.model}
      version={tab.model.size}
      softWrap={false}
      follow={false}
      onFollowChange={() => {}}
      cwd={root}
      aria-label={tx`Stack trace ${tab.title}`}
    />
  );
}
