/** PyCharm's Create Test dialog for a Python module (`pythonCreateTest.ts`). */
import { useState } from "react";
import { Checkbox, Dialog, Icon, Input, Select, T, type SelectOption } from "@/ui";
import { useTx } from "@/platform/i18n";
import { pythonTestProblem, type PythonTestFramework, type PythonTestSettings } from "./pythonTests";
import {
  usePythonCreateTestDialog,
  type PythonTestDialogRequest,
  type PythonTestDialogResult,
} from "./pythonCreateTestDialog";
import styles from "./PythonCreateTestDialog.module.css";

const FRAMEWORKS: readonly SelectOption<PythonTestFramework>[] = [
  { value: "pytest", label: "pytest" },
  { value: "unittest", label: "unittest" },
];

export function PythonCreateTestDialog() {
  const request = usePythonCreateTestDialog((s) => s.request);
  if (!request) return null;
  return <PythonCreateTestDialogInner key={request.seq} request={request} />;
}

function PythonCreateTestDialogInner({ request }: { request: PythonTestDialogRequest }) {
  const tx = useTx();
  const { defaults, members } = request;
  const [directory, setDirectory] = useState(defaults.directory);
  const [fileName, setFileName] = useState(defaults.fileName);
  const [className, setClassName] = useState(defaults.className);
  const [framework, setFramework] = useState<PythonTestFramework>(defaults.framework);
  const [checked, setChecked] = useState<ReadonlySet<string>>(
    () => new Set(members.filter((m) => m.checked).map((m) => m.id)),
  );

  const settings: PythonTestSettings = { directory, fileName, className, framework };
  const problem = pythonTestProblem(settings, checked.size);

  const close = (result: PythonTestDialogResult | null) => {
    if (usePythonCreateTestDialog.getState().request === request) {
      usePythonCreateTestDialog.setState({ request: null });
    }
    request.resolve(result);
    request.view.focus();
  };
  const submit = () => {
    if (problem) return;
    close({
      directory: directory.trim(),
      fileName: fileName.trim(),
      className: className.trim(),
      framework,
      selected: members.filter((m) => checked.has(m.id)).map((m) => m.id),
    });
  };
  const toggle = (id: string, on: boolean) =>
    setChecked((all) => {
      const next = new Set(all);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <Dialog
      open
      onClose={() => close(null)}
      title={request.title}
      className={styles.dialog}
      width={540}
      minWidth={350}
      minHeight={460}
      resizable="both"
      buttons={[
        { label: "OK", role: "default", disabled: !!problem, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <T>Target directory</T>
          <Input mono value={directory} onChange={(e) => setDirectory(e.target.value)} />
        </label>
        <label className={styles.field}>
          <T>Test file name</T>
          <Input mono data-autofocus="" autoSelect value={fileName} onChange={(e) => setFileName(e.target.value)} />
        </label>
        <div className={styles.pair}>
          <label className={styles.field}>
            <T>Test framework:</T>
            <Select aria-label="Test framework:" value={framework} options={FRAMEWORKS} onChange={setFramework} />
          </label>
          <label className={styles.field}>
            <T>Test class name</T>
            <Input
              mono
              disabled={framework !== "unittest"}
              value={className}
              onChange={(e) => setClassName(e.target.value)}
            />
          </label>
        </div>
        <div className={styles.memberTitle}>
          <T>Methods to test</T>
        </div>
        <div className={styles.table} role="group" aria-label={tx("Methods to test")}>
          {members.map((m, i) => (
            <div key={m.id}>
              {m.group && m.group !== members[i - 1]?.group && (
                <div className={styles.group} role="presentation">
                  <Icon name={m.groupIcon ?? "class"} size={16} />
                  {m.group}
                </div>
              )}
              <div className={styles.row}>
                <Checkbox
                  className={styles.member}
                  checked={checked.has(m.id)}
                  onChange={(on) => toggle(m.id, on)}
                  label={
                    <span className={styles.memberLabel} title={m.label}>
                      <Icon name={m.icon} size={16} />
                      <span className={styles.label}>{m.label}</span>
                    </span>
                  }
                />
              </div>
            </div>
          ))}
        </div>
        {problem && (
          <span className={styles.error} role="alert">
            {tx(problem)}
          </span>
        )}
      </div>
    </Dialog>
  );
}
