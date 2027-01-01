/** Associate with File Type…: adds a file name pattern to a file type, for a file name none recognizes. */
import { useId, useState } from "react";
import {
  addPattern,
  effectivePatterns,
  suggestPatterns,
  validateFileTypes,
  type FileTypeAssociations,
} from "@/platform/fileTypes";
import { t, tx } from "@/platform/i18n";
import { call, commands, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import { loadSettings, useProject } from "@/platform/project";
import { Dialog, EditableCombo } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { languageOptions } from "@/workbench/LanguagePopup";
import { useAssociateFileType, type AssociateFileTypeRequest } from "../associateFileTypeStore";
import { FormGroup, Row, Select } from "../components/Form";
import styles from "./AssociateFileTypeDialog.module.css";

/** The settings key and value that turn `before` into `after` in one write: only the changed list when it is the only one. */
function change(before: FileTypeAssociations, after: FileTypeAssociations): { key: string; value: unknown } | null {
  const lists = Object.keys({ ...before, ...after }).flatMap((id) =>
    (["patterns", "removedPatterns"] as const).flatMap((list) => {
      const value = after[id]?.[list] ?? [];
      return JSON.stringify(value) === JSON.stringify(before[id]?.[list] ?? []) ? [] : [{ id, list, value }];
    }),
  );
  const [first] = lists;
  // A dotted key can't hold an id with a dot (`go.mod`).
  if (first && lists.length === 1 && !first.id.includes("."))
    return { key: `files.fileTypes.${first.id}.${first.list}`, value: first.value };
  return first ? { key: "files.fileTypes", value: after } : null;
}

let saving: Promise<void> = Promise.resolve();

/** Adds `pattern` to `type` in all projects. */
function associate(languages: readonly LanguageInfo[], type: LanguageInfo, pattern: string): Promise<void> {
  // One after another: each starts from what the previous one saved.
  const pending = saving.then(async () => {
    const before = validateFileTypes((await commands.settingsGetGlobal()).files?.fileTypes);
    const changed = change(before, addPattern(before, languages, type.id, pattern));
    if (changed) await call(commands.settingsSet("global", changed.key, JSON.stringify(changed.value)));
    await loadSettings();
    const effective = validateFileTypes(useProject.getState().settings?.files?.fileTypes);
    if (effectivePatterns(type, effective).some((p) => p.pattern === pattern)) return;
    notifications().notify({
      level: "warning",
      title: tx`${pattern} is not used in this project`,
      body: tx`The project has its own file name patterns for ${type.name}. Add the pattern in Settings › Editor › File Types, in the Project scope.`,
    });
  });
  saving = pending.catch(() => {});
  return pending;
}

export function AssociateFileTypeDialog() {
  const request = useAssociateFileType((s) => s.request);
  return request && <AssociateForm {...request} />;
}

const close = () => useAssociateFileType.setState({ request: null });

function AssociateForm({ name, language, languages }: AssociateFileTypeRequest) {
  const id = useId();
  const suggested = suggestPatterns(name);
  const [pattern, setPattern] = useState(suggested[0]!);
  const [typeId, setTypeId] = useState(language ?? "");
  const type = languages.find((l) => l.id === typeId);

  const save = () => {
    if (!type || !pattern.trim()) return;
    close();
    associate(languages, type, pattern.trim()).catch((error: unknown) => {
      notifications().notify({ level: "error", title: "Could not associate the file type", body: String(error) });
    });
  };

  return (
    <Dialog
      open
      title="Associate with File Type"
      onClose={close}
      width={460}
      buttons={[
        { label: "OK", role: "default", disabled: !type || !pattern.trim(), onClick: save },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <FormGroup>
          <Row label="File name pattern" htmlFor={`${id}-pattern`}>
            <EditableCombo
              id={`${id}-pattern`}
              value={pattern}
              options={suggested.map((value) => ({ value, label: value, verbatim: true }))}
              onChange={setPattern}
              liveEdit
              autoFocus
              onEnter={save}
              aria-label={tx("File name pattern")}
            />
          </Row>
          <Row label="File type" hint="Applies to all projects. Change it later in Settings › Editor › File Types.">
            <Select
              value={typeId}
              options={languageOptions(languages)}
              onChange={setTypeId}
              searchable
              aria-label="File type"
            />
          </Row>
        </FormGroup>
      </div>
    </Dialog>
  );
}
