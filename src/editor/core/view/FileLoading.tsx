import { useEffect, useState } from "react";
import { Spinner } from "@/ui";
import { useRemote } from "@/platform/remote";
import { useTx } from "@/platform/i18n";
import type { EditorInput } from "@/workbench/contributions";
import styles from "./EditorArea.module.css";

/** How long a load may take before it says so: quicker opens don't flash a loading state. */
const SHOW_AFTER_MS = 300;

/** Spinner and what the editor waits for, shown once the wait outlasts {@link SHOW_AFTER_MS}. */
export function DelayedLoading({ text }: { text: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  return (
    <div className={styles.loadingPane} role="status">
      <Spinner />
      <span>{text}</span>
    </div>
  );
}

/** A file's tab while the IDE asks which editor shows it (its size, whether it is binary). */
export function FileLoading({ input }: { input: EditorInput }) {
  const tx = useTx();
  const host = useRemote((s) => s.session?.host);
  const name = input.path?.split(/[/\\]/).pop() ?? "";
  return (
    <div className={styles.host}>
      <DelayedLoading text={host ? tx`Requesting file information from ${host}…` : tx`Opening ${name}…`} />
    </div>
  );
}
