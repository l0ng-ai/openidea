/** Run › Open Core Dump…: the executable and the core file its crash left. */
import { useId, useState } from "react";
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { Dialog, IconButton, Input } from "@/ui";
import { lastCoreDump, openCoreDump } from "../coreDump";
import { useOverlays } from "./popoverStore";
import styles from "./Overlays.module.css";

export function CoreDumpDialog() {
  const open = useOverlays((s) => s.coreDump);
  return open ? <CoreDumpForm /> : null;
}

function CoreDumpForm() {
  const [executable, setExecutable] = useState(() => lastCoreDump().executable);
  const [core, setCore] = useState(() => lastCoreDump().core);
  const files = { executable: executable.trim(), core: core.trim() };
  const ready = !!files.executable && !!files.core;
  const close = () => useOverlays.setState({ coreDump: false });
  const submit = () => {
    if (!ready) return;
    close();
    void openCoreDump(files);
  };
  return (
    <Dialog
      open
      onClose={close}
      title="Open Core Dump"
      width={520}
      aria-label="Open Core Dump"
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: !ready, onClick: submit },
      ]}
    >
      <div className={styles.coreDump}>
        <PathRow label="Executable:" value={executable} onChange={setExecutable} onEnter={submit} autoFocus />
        <PathRow label="Core dump:" value={core} onChange={setCore} onEnter={submit} />
        <p className={styles.coreDumpHint}>
          {tx(
            "Choose the Go program that crashed and the core file it left. Delve reads Linux core dumps on any system.",
          )}
        </p>
      </div>
    </Dialog>
  );
}

function PathRow({
  label,
  value,
  onChange,
  onEnter,
  autoFocus,
}: {
  label: "Executable:" | "Core dump:";
  value: string;
  onChange: (value: string) => void;
  onEnter: () => void;
  autoFocus?: boolean;
}) {
  const id = useId();
  const browse = async () => {
    const title = label === "Executable:" ? tx("Select Executable") : tx("Select Core Dump");
    const picked = await choosePath({ directory: false, title, defaultPath: value.trim() || undefined });
    if (picked) onChange(picked);
  };
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        {tx(label)}
      </label>
      <span className={styles.pathRow}>
        <Input
          id={id}
          mono
          className={styles.pathInput}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeKey(e.nativeEvent) || e.key !== "Enter") return;
            e.preventDefault();
            onEnter();
          }}
          {...(autoFocus && { "data-autofocus": "" })}
        />
        <IconButton icon="folder-open" size="small" title="Browse…" onClick={() => void browse()} />
      </span>
    </div>
  );
}
