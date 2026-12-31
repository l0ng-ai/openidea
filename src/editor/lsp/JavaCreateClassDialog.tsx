/** Dialog of the Java "Create class 'X'" quick fix: destination package and target source root. */
import { useEffect, useMemo, useState } from "react";
import { Dialog, EditableCombo, Select, T, type SelectOption } from "@/ui";
import { useTx } from "@/platform/i18n";
import { javaPackageProblem } from "./javaCreateClass";
import {
  useJavaCreateClassDialog,
  type CreateTypeKind,
  type JavaCreateClassRequest,
  type JavaCreateClassResult,
} from "./javaCreateClassStore";
import styles from "./JavaCreateClassDialog.module.css";

const TITLES: Record<CreateTypeKind, string> = {
  class: "Create Class",
  interface: "Create Interface",
  enum: "Create Enum",
  record: "Create Record",
  annotation: "Create Annotation",
};

export function JavaCreateClassDialog() {
  const request = useJavaCreateClassDialog((s) => s.request);
  if (!request) return null;
  return <JavaCreateClassDialogInner key={request.seq} request={request} />;
}

function JavaCreateClassDialogInner({ request }: { request: JavaCreateClassRequest }) {
  const tx = useTx();
  const [packageName, setPackageName] = useState(request.currentPackage);
  const [root, setRoot] = useState(request.defaultRoot);
  const [packages, setPackages] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    void request.loadPackages().then(
      (list) => live && setPackages(list),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [request]);

  const problem = javaPackageProblem(packageName);
  const packageOptions = useMemo<SelectOption[]>(() => {
    const query = packageName.trim().toLowerCase();
    const all = [...new Set([request.currentPackage, ...packages].filter(Boolean))];
    return all
      .filter((name) => !query || name.toLowerCase().includes(query))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ value: name, label: name, verbatim: true, icon: "package" }));
  }, [packageName, packages, request.currentPackage]);
  const rootOptions = useMemo<SelectOption[]>(
    () => request.roots.map((item) => ({ value: item.path, label: item.label, verbatim: true, icon: "folder" })),
    [request.roots],
  );

  const close = (result: JavaCreateClassResult | null) => {
    if (useJavaCreateClassDialog.getState().request === request) {
      useJavaCreateClassDialog.setState({ request: null });
    }
    request.resolve(result);
    request.view.focus();
  };
  const submit = () => {
    if (problem) return;
    close({ packageName: packageName.trim(), root });
  };

  return (
    <Dialog
      open
      onClose={() => close(null)}
      title={tx(TITLES[request.kind])}
      width={440}
      minWidth={320}
      buttons={[
        { label: "OK", role: "default", disabled: !!problem, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <T>Destination package</T>
          <EditableCombo
            aria-label="Destination package"
            value={packageName}
            options={packageOptions}
            liveEdit
            autoFocus
            invalid={!!problem}
            placeholder="Package name"
            onChange={setPackageName}
            onEnter={submit}
          />
        </label>
        {request.roots.length > 1 && (
          <label className={styles.field}>
            <T>Target directory</T>
            <Select aria-label="Target directory" value={root} options={rootOptions} onChange={setRoot} />
          </label>
        )}
        {problem && (
          <span className={styles.error} role="alert">
            {tx(problem)}
          </span>
        )}
      </div>
    </Dialog>
  );
}
