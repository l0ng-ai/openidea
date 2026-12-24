/** The "Macro recording" status bar item and the Edit Macros dialog. */
import { useState } from "react";
import { create } from "zustand";
import { executeAction, getAction } from "@/platform/actions";
import { t, tx } from "@/platform/i18n";
import { BarButton, Dialog, Icon, IconButton, List, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { confirm } from "@/workbench/messages";
import { promptInput } from "@/workbench/inputDialogs";
import { deleteMacro, deleteMacroStep, describeStep, renameMacro, useMacros } from "./model";
import styles from "./macros.module.css";

const useEditOpen = create<{ open: boolean }>(() => ({ open: false }));
export const showEditMacros = () => useEditOpen.setState({ open: true });

const actionTitle = (id: string) => getAction(id)?.title ?? id;

/** Shown while recording (IDEA: "Macro recording started" in the status bar); click stops. */
export function MacroStatus() {
  const steps = useMacros((s) => s.recording?.length);
  if (steps === undefined) return null;
  return (
    <BarButton
      className={styles.status}
      tooltip="Stop Macro Recording"
      aria-label="Stop Macro Recording"
      onClick={() => void executeAction("macro.stopRecording")}
    >
      <span className={styles.dot} aria-hidden="true" />
      <T>Recording macro…</T>
      <Icon name="stop" size={14} />
    </BarButton>
  );
}

export function MacrosDialogHost() {
  const open = useEditOpen((s) => s.open);
  return open ? <EditMacrosDialog onClose={() => useEditOpen.setState({ open: false })} /> : null;
}

function EditMacrosDialog({ onClose }: { onClose: () => void }) {
  const saved = useMacros((s) => s.saved);
  // By name: another window may add or delete macros meanwhile.
  const [selected, setSelected] = useState(saved[0]?.name);
  const [activeStep, setActiveStep] = useState(0);
  const active = Math.max(
    0,
    saved.findIndex((m) => m.name === selected),
  );
  const macro = saved[active];
  const steps = macro?.steps ?? [];
  const step = Math.min(activeStep, steps.length - 1);

  const rename = async () => {
    if (!macro) return;
    const name = await promptInput({
      title: "Rename Macro",
      label: "New name:",
      initial: macro.name,
      okLabel: "Rename",
      validate: (v) =>
        !v.trim()
          ? "Enter a macro name"
          : v.trim() !== macro.name && saved.some((m) => m.name === v.trim())
            ? "A macro with this name exists"
            : null,
    });
    if (name && renameMacro(macro.name, name)) setSelected(name.trim());
  };
  const remove = async () => {
    if (!macro) return;
    if (
      await confirm({
        title: "Delete Macro",
        message: tx`Delete the macro '${macro.name}'?`,
        ok: "Delete",
        icon: "warning",
      })
    ) {
      deleteMacro(macro.name);
      setSelected((saved[active + 1] ?? saved[active - 1])?.name);
      setActiveStep(0);
    }
  };

  return (
    <Dialog
      open
      title="Edit Macros"
      onClose={onClose}
      width={620}
      buttons={[{ label: t("common.close"), role: "cancel" }]}
    >
      <div className={styles.edit}>
        <SplitGroup orientation="horizontal" storageKey="openidea.macros.split" className={styles.panes}>
          <SplitPanel id="macro-list" defaultSize="50%" minSize="25%">
            <div className={styles.toolbar} role="toolbar" aria-label={tx("Macros")}>
              <IconButton
                icon="minus"
                title="Delete Macro"
                size="small"
                disabled={!macro}
                onClick={() => void remove()}
              />
              <IconButton
                icon="edit"
                title="Rename Macro"
                size="small"
                disabled={!macro}
                onClick={() => void rename()}
              />
            </div>
            <List
              items={saved}
              getKey={(m) => m.name}
              activeIndex={active}
              onActiveChange={(i) => {
                setSelected(saved[i]?.name);
                setActiveStep(0);
              }}
              autoFocus
              className={styles.list}
              aria-label="Macros"
              empty={
                <div className={styles.empty}>
                  <T>No saved macros</T>
                </div>
              }
              renderItem={(m) => (
                <div className={styles.row} title={m.name}>
                  {m.name}
                </div>
              )}
            />
          </SplitPanel>
          <SplitHandle aria-label={tx("Macros")} />
          <SplitPanel id="macro-steps" defaultSize="50%" minSize="25%">
            <div className={styles.toolbar} role="toolbar" aria-label={tx("Recorded steps")}>
              <IconButton
                icon="minus"
                title="Remove Step"
                size="small"
                disabled={!macro || step < 0}
                onClick={() => macro && deleteMacroStep(macro.name, step)}
              />
            </div>
            <List
              items={steps}
              // Recorded steps repeat; position is the identity.
              getKey={(_, i) => String(i)}
              activeIndex={step}
              onActiveChange={setActiveStep}
              className={styles.list}
              aria-label={tx("Recorded steps")}
              renderItem={(s) => {
                const text = describeStep(s, actionTitle);
                return (
                  <div className={styles.row} title={text}>
                    {text}
                  </div>
                );
              }}
            />
          </SplitPanel>
        </SplitGroup>
      </div>
    </Dialog>
  );
}
