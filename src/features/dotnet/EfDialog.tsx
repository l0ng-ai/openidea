/** EF Core migration dialog: a consolidated form replacing the sequential prompts. */
import { type ReactNode } from "react";
import { useContextKeys } from "@/platform/context";
import { useTx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { Checkbox, Dialog, IconButton, Input, Select, T } from "@/ui";
import {
  closeEfDialog,
  confirmEfDialog,
  refreshDbContexts,
  updateEfSettings,
  useEfDialog,
  type EfDialogRequest,
  type EfSettings,
} from "./efDialog";
import { migrationNameError, runEfFromDialog } from "./ef";
import styles from "./Publish.module.css";

const verbatim = (value: string) => ({ value, label: value, verbatim: true });

const TITLES: Record<string, string> = {
  add: "Add Migration",
  remove: "Remove Last Migration",
  list: "List Migrations",
  update: "Update Database",
};

const OK_LABELS: Record<string, string> = {
  add: "Add",
  remove: "Remove",
  list: "List",
  update: "Update",
};

function EfDialogForm({ request, settings }: { request: EfDialogRequest; settings: EfSettings }) {
  const tx = useTx();
  const building = useContextKeys((c) => !!c["build.running"]);
  const s = settings;
  const set = (patch: Partial<EfSettings>) => updateEfSettings(patch);
  const nameError = s.migrationName ? migrationNameError(s.migrationName) : null;
  const canSubmit =
    !building &&
    !request.loadingContexts &&
    (request.command !== "add" || (s.migrationName.trim() !== "" && nameError === null));

  const submit = () => {
    if (!canSubmit) return;
    const result = confirmEfDialog();
    if (result) void runEfFromDialog(result.request, result.settings);
  };

  const row = (label: ReactNode, control: ReactNode) => (
    <>
      <span className={styles.label}>{label}</span>
      <div className={styles.control}>{control}</div>
    </>
  );

  const hasContexts = request.contexts.length > 0;

  return (
    <Dialog
      open
      title={tx(TITLES[request.command] ?? "EF Core")}
      onClose={closeEfDialog}
      width={500}
      buttons={[
        {
          label: tx(OK_LABELS[request.command] ?? "Run"),
          role: "default",
          disabled: !canSubmit,
          title: building ? tx("A build is running") : undefined,
          onClick: submit,
        },
        { label: tx("Cancel"), role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {request.command === "add" &&
          row(
            <T>Migration name</T>,
            <>
              <Input
                autoFocus
                aria-label="Migration name"
                value={s.migrationName}
                onChange={(e) => set({ migrationName: e.target.value })}
              />
              {nameError && <div className={styles.hint} style={{ color: "var(--danger)" }}>{nameError}</div>}
            </>,
          )}

        {request.startupProjects.length > 1 &&
          row(
            <T>Startup project</T>,
            <Select
              aria-label="Startup project"
              value={s.startup}
              options={request.startupProjects.map((p) => ({ value: p, label: basename(p), verbatim: true }))}
              onChange={(startup) => set({ startup })}
            />,
          )}

        {row(
          <T>DbContext</T>,
          <>
            <div style={{ display: "flex", gap: "var(--space-1)", alignItems: "center" }}>
              {hasContexts ? (
                <Select
                  aria-label="DbContext"
                  value={s.context}
                  options={[
                    { value: "", label: tx("Default (single DbContext)") },
                    ...request.contexts.map((c) => ({ value: c.fullName, label: c.safeName, verbatim: true })),
                  ]}
                  onChange={(context) => set({ context })}
                />
              ) : (
                <Input
                  mono
                  aria-label="DbContext"
                  value={s.context}
                  placeholder={tx("Default (single DbContext)")}
                  onChange={(e) => set({ context: e.target.value })}
                />
              )}
              <IconButton
                icon="refresh"
                aria-label={tx("Discover DbContexts")}
                title={tx("Discover DbContexts (builds the project)")}
                disabled={request.loadingContexts}
                onClick={() => void refreshDbContexts()}
              />
            </div>
            {request.loadingContexts && (
              <div className={styles.hint}><T>Building and looking for DbContexts</T></div>
            )}
          </>,
        )}

        {request.frameworks.length > 1 &&
          row(
            <T>Target framework</T>,
            <Select
              aria-label="Target framework"
              value={s.framework}
              options={request.frameworks.map(verbatim)}
              onChange={(framework) => set({ framework })}
            />,
          )}

        {request.command === "add" &&
          row(
            <T>Migrations folder</T>,
            <>
              <Input
                mono
                aria-label="Migrations folder"
                value={s.outputDir}
                placeholder="Migrations"
                onChange={(e) => set({ outputDir: e.target.value })}
              />
              <div className={styles.hint}>
                <T>Relative to the project folder (--output-dir)</T>
              </div>
            </>,
          )}

        {row(
          <T>Configuration</T>,
          <Select
            aria-label="Build configuration"
            value={s.configuration}
            options={[
              { value: "", label: tx("Default") },
              ...request.configurations.map(verbatim),
            ]}
            onChange={(configuration) => set({ configuration })}
          />,
        )}

        <span />
        <Checkbox
          label={tx("Skip project build (--no-build)")}
          checked={s.noBuild}
          onChange={(noBuild) => set({ noBuild })}
        />

        {row(
          <T>Additional arguments</T>,
          <Input
            mono
            aria-label="Additional arguments"
            value={s.additionalArgs}
            placeholder="--verbose"
            onChange={(e) => set({ additionalArgs: e.target.value })}
          />,
        )}
      </form>
    </Dialog>
  );
}

export function EfDialogHost() {
  const request = useEfDialog((s) => s.request);
  const settings = useEfDialog((s) => s.settings);
  return request && settings ? <EfDialogForm key={`${request.command}-${request.project}`} request={request} settings={settings} /> : null;
}
