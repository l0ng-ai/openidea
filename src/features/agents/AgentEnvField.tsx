import { useState } from "react";
import { EnvDialog } from "@/ui/EnvDialog";
import { IconButton, Input } from "@/ui";
import { formatAgentEnv, parseAgentEnv } from "./agentEnv";
import { tx } from "@/platform/i18n";
import styles from "./AgentList.module.css";

const parseEnv = (text: string) => parseAgentEnv(text, (pair) => new Error(tx`Expected NAME=value: ${pair}`));

/** Paste-friendly `NAME=value; OTHER=value` field with the shared name/value editor. */
export function AgentEnvField({
  id,
  value,
  disabled,
  onChange,
  onInvalid,
}: {
  id: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onInvalid?: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [dialogEnv, setDialogEnv] = useState<Record<string, string>>({});

  const openDialog = () => {
    try {
      setDialogEnv(parseEnv(value));
      setOpen(true);
    } catch (e) {
      onInvalid?.(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className={styles.field}>
      <Input
        id={id}
        mono
        value={value}
        disabled={disabled}
        placeholder="NAME=value; OTHER=value"
        onChange={(e) => onChange(e.target.value)}
      />
      <IconButton
        icon="list"
        size="small"
        iconSize={14}
        title="Edit Environment Variables"
        disabled={disabled}
        onClick={openDialog}
      />
      {open && (
        <EnvDialog env={dialogEnv} onOk={(env) => onChange(formatAgentEnv(env))} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
