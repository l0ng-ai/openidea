/** Tools › Generate Javadoc…: the module, where its documentation goes and which members it lists. */
import { useState, type ReactNode } from "react";
import { choosePath } from "@/platform/choosePath";
import { Checkbox, Dialog, IconButton, Input, Select, T } from "@/ui";
import { generateJavadoc } from "./generate";
import {
  VISIBILITIES,
  closeJavadocDialog,
  javadocOptions,
  rememberJavadocOptions,
  useJavadocDialog,
  type JavadocOptions,
  type JavadocRequestState,
  type Visibility,
} from "./model";
import styles from "./Javadoc.module.css";

const VISIBILITY_LABELS: Record<Visibility, string> = {
  public: "Public",
  protected: "Protected",
  package: "Package",
  private: "Private",
};

function JavadocDialog({ request }: { request: JavadocRequestState }) {
  const { root, modules } = request;
  const [dir, setDir] = useState(request.module.dir);
  const [options, setOptions] = useState(() => javadocOptions(root));
  const set = (patch: Partial<JavadocOptions>) => setOptions((old) => ({ ...old, ...patch }));
  const output = options.output.trim();

  const generate = () => {
    const chosen = { ...options, output };
    rememberJavadocOptions(root, chosen);
    closeJavadocDialog();
    void generateJavadoc({ ...request, module: modules.find((m) => m.dir === dir) ?? request.module }, chosen);
  };
  const browse = async () => {
    const picked = await choosePath({ directory: true, title: "Select Output Directory", defaultPath: output || root });
    if (picked) set({ output: picked });
  };
  const row = (label: ReactNode, control: ReactNode) => (
    <>
      <span className={styles.label}>{label}</span>
      <div className={styles.control}>{control}</div>
    </>
  );

  return (
    <Dialog
      open
      title="Generate Javadoc"
      onClose={closeJavadocDialog}
      width={520}
      buttons={[
        { label: "Generate", role: "default", disabled: !output, onClick: generate },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        {row(
          <T>Module:</T>,
          <Select
            aria-label="Module"
            value={dir}
            searchable={modules.length > 15}
            options={modules.map((m) => ({
              value: m.dir,
              label: m.name,
              verbatim: true,
              detail: m.dir,
              verbatimDetail: true,
            }))}
            onChange={setDir}
          />,
        )}
        {row(
          <T>Output directory:</T>,
          <>
            <Input
              data-autofocus
              mono
              aria-label="Output directory"
              value={options.output}
              onChange={(e) => set({ output: e.target.value })}
            />
            <IconButton icon="folder-open" title="Browse…" onClick={() => void browse()} />
          </>,
        )}
        {row(
          <T>Visibility level:</T>,
          <Select
            aria-label="Visibility level"
            value={options.visibility}
            options={VISIBILITIES.map((value) => ({ value, label: VISIBILITY_LABELS[value] }))}
            onChange={(visibility) => set({ visibility })}
          />,
        )}
        {row(
          <T>Command line arguments:</T>,
          <Input
            mono
            aria-label="Command line arguments"
            value={options.args}
            placeholder="-Xdoclint:none"
            onChange={(e) => set({ args: e.target.value })}
          />,
        )}
        <span />
        <Checkbox label="Include test sources" checked={options.tests} onChange={(tests) => set({ tests })} />
        <span />
        <Checkbox
          label="Open generated documentation in browser"
          checked={options.open}
          onChange={(open) => set({ open })}
        />
      </div>
    </Dialog>
  );
}

export function JavadocDialogHost() {
  const request = useJavadocDialog((s) => s.request);
  return request && <JavadocDialog request={request} />;
}
