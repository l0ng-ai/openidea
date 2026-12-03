/**
 * Reusable remote command management dialog (backed by native `deployment.commands`),
 * supporting both standalone management and picker selection for "After deploy".
 */
import { useId, useMemo, useState } from "react";
import { tx } from "@/platform/i18n";
import { newRemoteId, type DeploymentCommandValid } from "@/platform/remoteSettings";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Button, Dialog, IconButton, Input, SearchField, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { saveDeploymentCommands } from "./store";
import styles from "./DeployToHost.module.css";

function CommandEditorDialog({
  initial,
  onSave,
  onClose,
}: {
  initial: DeploymentCommandValid | null;
  onSave: (cmd: DeploymentCommandValid) => void;
  onClose: () => void;
}) {
  const nameId = useId();
  const cmdId = useId();
  const [name, setName] = useState(initial?.name ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const valid = !!name.trim();

  const submit = () => {
    if (!valid) return;
    onSave({
      id: initial?.id ?? newRemoteId("cmd"),
      name: name.trim(),
      command,
    });
  };

  return (
    <Dialog
      open
      width={460}
      title={initial ? "Edit Command" : "Add Command"}
      onClose={onClose}
      buttons={[
        { label: "OK", role: "default", disabled: !valid, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.formGrid}>
        <label htmlFor={nameId} className={styles.fieldLabel}>
          <T>Name</T>
        </label>
        <Input
          id={nameId}
          autoFocus
          value={name}
          placeholder="e.g. Restart Tomcat"
          onChange={(e) => setName(e.target.value)}
        />
        <label htmlFor={cmdId} className={styles.fieldLabel}>
          <T>Command</T>
        </label>
        <textarea
          id={cmdId}
          className={styles.textarea}
          rows={4}
          value={command}
          placeholder={tx("sh /opt/scripts/restart.sh")}
          onChange={(e) => setCommand(e.target.value)}
        />
      </div>
    </Dialog>
  );
}

export function CommandManagementDialog({
  open,
  onClose,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  /** When provided, acts as a command picker with Select & Clear actions. */
  onSelect?: (command: string) => void;
}) {
  const saved = useWorkflowSettings((s) => s.deployment.commands);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ mode: "add" } | { mode: "edit"; item: DeploymentCommandValid } | null>(null);
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return saved;
    return saved.filter((c) => c.name.toLowerCase().includes(q) || c.command.toLowerCase().includes(q));
  }, [saved, query]);

  if (!open) return null;

  const persist = async (next: DeploymentCommandValid[]) => {
    setBusy(true);
    try {
      await saveDeploymentCommands(next);
    } catch (e) {
      notifications().notify({
        group: "run",
        level: "error",
        title: "Cannot save commands",
        body: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (item: DeploymentCommandValid) => {
    const name = item.name;
    const ok = await confirm({
      title: "Delete Command",
      icon: "warning",
      message: tx`Delete command '${name}'?`,
      ok: "Delete",
    });
    if (!ok) return;
    await persist(saved.filter((c) => c.id !== item.id));
  };

  const buttons = onSelect
    ? [
        {
          label: "Clear Command",
          role: "extra" as const,
          onClick: () => {
            onSelect("");
            onClose();
          },
        },
        { label: "Close", role: "cancel" as const },
      ]
    : [{ label: "Close", role: "cancel" as const }];

  return (
    <>
      <Dialog
        open
        width={560}
        title={onSelect ? "Select Command" : "Command Management"}
        onClose={onClose}
        footerStart={
          <Button size="small" icon="plus" disabled={busy} onClick={() => setEditing({ mode: "add" })}>
            <T>Add Command</T>
          </Button>
        }
        buttons={buttons}
      >
        <div className={styles.dialogBody}>
          <SearchField value={query} onChange={setQuery} placeholder="Filter commands" aria-label="Filter commands" />
          <div className={styles.listBox} role="list" aria-label={tx("Saved commands")}>
            {filtered.length === 0 ? (
              <div className={styles.tableEmpty}>
                <T>No saved commands yet.</T>
              </div>
            ) : (
              filtered.map((item) => (
                <div key={item.id} role="listitem" className={styles.listRow}>
                  <div className={styles.listMeta}>
                    <div className={styles.listTitle}>{item.name}</div>
                    <div className={styles.listSub}>{item.command.trim() || tx("(empty command)")}</div>
                  </div>
                  <div className={styles.rowActions}>
                    {onSelect && (
                      <Button
                        size="small"
                        onClick={() => {
                          onSelect(item.command);
                          onClose();
                        }}
                      >
                        <T>Select</T>
                      </Button>
                    )}
                    <IconButton
                      icon="edit"
                      size="small"
                      title="Edit command"
                      aria-label="Edit command"
                      disabled={busy}
                      onClick={() => setEditing({ mode: "edit", item })}
                    />
                    <IconButton
                      icon="trash"
                      size="small"
                      title="Delete command"
                      aria-label="Delete command"
                      disabled={busy}
                      onClick={() => void remove(item)}
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </Dialog>

      {editing && (
        <CommandEditorDialog
          initial={editing.mode === "edit" ? editing.item : null}
          onClose={() => setEditing(null)}
          onSave={(savedCmd) => {
            const exists = saved.some((c) => c.id === savedCmd.id);
            const next = exists ? saved.map((c) => (c.id === savedCmd.id ? savedCmd : c)) : [...saved, savedCmd];
            setEditing(null);
            void persist(next);
          }}
        />
      )}
    </>
  );
}
