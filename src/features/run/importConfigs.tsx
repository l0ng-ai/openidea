/**
 * "Import from .vscode/launch.json" / "Import from JetBrains run configurations" in Run/Debug
 * Configurations and Find Action: the backend maps the files' entries (`ide-run` `import`), the
 * configurations join the dialog's draft and are saved with it on OK / Apply. A notification says
 * how many came in and why the others were left out.
 */
import type { ReactNode } from "react";
import { tx, txPart } from "@/platform/i18n";
import { call, commands, type RunConfig, type RunImport, type RunImportSource, type SkipReason } from "@/platform/ipc";
import { notifications, useRunConfigTypes } from "@/workbench/contributions";
import { openRunConfigsWindow } from "./runConfigsWindow";
import { loadConfigs, useRun } from "./store";

/** The dialog's link for `source`. */
export function importLabel(source: RunImportSource): string {
  switch (source) {
    case "vscode":
      return tx("Import from .vscode/launch.json");
    case "jetbrains":
      return tx("Import from JetBrains run configurations");
  }
}

/** Why Find Action can't import from `source`. */
function missingText(source: RunImportSource): string {
  switch (source) {
    case "vscode":
      return tx("This project has no .vscode/launch.json");
    case "jetbrains":
      return tx("This project has no JetBrains run configurations (.run, .idea)");
  }
}

/** Find Action's "Import Run Configurations from…": opens Run/Debug Configurations, which imports. */
export async function openImport(source: RunImportSource): Promise<void> {
  const sources = await call(commands.runImportSources()).catch((): RunImportSource[] => []);
  if (!sources.includes(source)) {
    notifications().notify({ group: "run", level: "info", title: missingText(source), key: "run-import" });
    return;
  }
  if (!useRun.getState().loaded) await loadConfigs();
  if (await openRunConfigsWindow({ importSource: source })) {
    useRun.setState({ chooserOpen: false });
    return;
  }
  useRun.setState({ editorOpen: true, chooserOpen: false, editTarget: null, editImport: source });
}

/** Why an entry was not imported. */
export function skipReasonText(reason: SkipReason): string {
  switch (reason.kind) {
    case "nameTaken":
      return tx("A configuration with this name already exists");
    case "sameAs":
      return tx`Same as the existing configuration '${reason.existing}'`;
    case "unsupportedType":
      return tx`Type '${reason.type}' has no equivalent here`;
    case "unsupportedRequest":
      return tx`Request '${reason.request}' isn't supported`;
    case "unsupportedAttach":
      return tx("Only attaching to a host and port is supported");
    case "variable":
      return tx`Uses ${reason.variable}, which is known only when VS Code starts it`;
    case "nothingToRun":
      return tx("No program, module or command to run");
    case "pathVariable":
      return tx`Uses ${reason.variable}, a path variable with no value here`;
    case "severalModules":
      return tx`Uses ${reason.variable}, and the project has several modules`;
    case "missingFile":
      return tx`${reason.file} isn't in the project`;
    case "invalidFile":
      return tx`The file can't be read: ${reason.detail}`;
    case "missingMember":
      return tx`Its configuration '${reason.member}' isn't imported`;
    case "invalid":
      return tx("Not a configuration with a name");
  }
}

export interface ImportFeedback {
  level: "info" | "warning" | "error";
  toastLevel: "success" | "info" | "warning" | "error";
  title: string;
  body?: ReactNode;
  sticky: boolean;
}

/** The notification telling what an import brought in and what it left out. */
export function importSummary(result: RunImport): ImportFeedback {
  const n = result.imported.length;
  const file = result.file;
  const alreadyExists = result.skipped.filter((s) => s.reason.kind === "nameTaken" || s.reason.kind === "sameAs");
  const otherSkipped = result.skipped.filter((s) => s.reason.kind !== "nameTaken" && s.reason.kind !== "sameAs");
  const existingCount = alreadyExists.length;
  const existingLine =
    existingCount === 0
      ? null
      : existingCount === 1
        ? tx("1 configuration is already in this list.")
        : tx`${existingCount} configurations are already in this list.`;

  const skippedNotes = [
    ...(existingLine ? [existingLine] : []),
    ...otherSkipped.map((s) => tx`Skipped '${s.name || txPart("Unnamed")}': ${skipReasonText(s.reason)}`),
  ];
  const ignoredNotes = result.imported
    .filter((c) => c.ignored.length)
    .map((c) => tx`Left out of '${c.config.name}': ${c.ignored.join(", ")}`);
  const localNotes = result.imported
    .filter((c) => c.config.local)
    .map((c) => tx`'${c.config.name}' is saved in run.local.toml because it uses values from this machine`);

  let title: string;
  let toastLevel: ImportFeedback["toastLevel"];
  let lines: string[];
  let sticky: boolean;

  if (n === 0 && existingCount > 0 && otherSkipped.length === 0) {
    title = tx`All configurations from ${file} are already imported`;
    toastLevel = "success";
    lines = existingLine ? [existingLine] : [];
    sticky = false;
  } else if (n === 0 && result.skipped.length === 0) {
    title = tx`No run configurations found in ${file}`;
    toastLevel = "info";
    lines = [];
    sticky = false;
  } else if (n === 0) {
    title = tx`No new run configurations from ${file}`;
    toastLevel = "info";
    lines = skippedNotes;
    sticky = otherSkipped.length > 0;
  } else {
    title =
      n === 1 ? tx`Imported ${n} run configuration from ${file}` : tx`Imported ${n} run configurations from ${file}`;
    toastLevel = otherSkipped.length === 0 && ignoredNotes.length === 0 ? "success" : "info";
    const notes = [...skippedNotes, ...ignoredNotes, ...localNotes];
    lines = [...notes, tx("Click OK or Apply to save them.")];
    sticky = otherSkipped.length > 0 || ignoredNotes.length > 0 || localNotes.length > 0;
  }

  return {
    level: "info",
    toastLevel,
    title,
    ...(lines.length
      ? {
          body: lines.map((line, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- messages can repeat; position is the identity
            <div key={i}>{line}</div>
          )),
        }
      : {}),
    sticky,
  };
}

/**
 * Configurations from `source` that `draft` (the dialog's configurations, detected ones
 * included) doesn't have by name; null when the file can't be read.
 */
export async function importConfigs(
  source: RunImportSource,
  draft: readonly RunConfig[],
  onFeedback?: (feedback: ImportFeedback) => void,
): Promise<RunConfig[] | null> {
  try {
    const result = await call(commands.runImportConfigs(source, [...draft]));
    const types = useRunConfigTypes.getState().types;
    await Promise.all(
      result.imported.map(async (entry) => {
        const prepare = types.get(entry.config.kind)?.prepareImport;
        if (!prepare) return;
        const { config, unmapped } = await prepare(entry.config);
        entry.config = config;
        entry.ignored.push(...(unmapped ?? []));
      }),
    );
    const summary = importSummary(result);
    onFeedback?.(summary);
    notifications().notify({
      group: "run",
      key: "run-import",
      level: summary.level,
      title: summary.title,
      body: summary.body,
      sticky: summary.sticky,
    });
    if (onFeedback) notifications().expire?.("run-import");
    return result.imported.map((c) => c.config);
  } catch (e) {
    const errFeedback: ImportFeedback = {
      level: "error",
      toastLevel: "error",
      title: tx("Cannot import run configurations"),
      body: e instanceof Error ? e.message : String(e),
      sticky: true,
    };
    onFeedback?.(errFeedback);
    notifications().notify({
      group: "run",
      level: "error",
      title: errFeedback.title,
      body: errFeedback.body,
      key: "run-import",
    });
    if (onFeedback) notifications().expire?.("run-import");
    return null;
  }
}
