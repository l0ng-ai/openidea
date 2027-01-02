/** Generate Coverage Report: writes the chosen suites as HTML pages into a directory. */
import { useState } from "react";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { choosePath } from "@/platform/choosePath";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Checkbox, Dialog, IconButton, Input, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { activeSuite, captureCoverageProject, type Suite } from "./store";
import styles from "./Coverage.module.css";

const useReportDialog = create<{ suite: Suite | null; writing: boolean }>(() => ({ suite: null, writing: false }));

export const closeGenerateReport = () => useReportDialog.setState({ suite: null });

export function openGenerateReport() {
  if (!isTauri()) {
    notifications().notify({ group: "run", level: "warning", title: "Coverage needs the desktop app" });
    return;
  }
  useReportDialog.setState({ suite: activeSuite() });
}

interface ReportOptions {
  dir: string;
  open: boolean;
}

const OPTIONS_KEY = "openidea.coverage.htmlReport.v1:";

/** The options of the project's last report; IDEA's `htmlReport` directory at first. */
function reportOptions(root: string): ReportOptions {
  try {
    const v = JSON.parse(localStorage.getItem(OPTIONS_KEY + root) ?? "null") as Partial<ReportOptions> | null;
    if (typeof v?.dir === "string" && typeof v.open === "boolean") return { dir: v.dir, open: v.open };
  } catch {
    /* storage unavailable */
  }
  return { dir: `${root.replace(/\/$/, "")}/htmlReport`, open: true };
}

function rememberOptions(root: string, options: ReportOptions) {
  try {
    localStorage.setItem(OPTIONS_KEY + root, JSON.stringify(options));
  } catch {
    /* storage unavailable */
  }
}

const openInBrowser = (path: string) => executeAction("web.openInBrowser", { path });

async function generate(suite: Suite, options: ReportOptions) {
  const project = captureCoverageProject();
  if (!project) return;
  rememberOptions(project.root, options);
  useReportDialog.setState({ writing: true });
  try {
    const index = await call(commands.coverageWriteReport(suite.data, suite.name, options.dir));
    if (!project.isCurrent()) return;
    notifications().notify({
      group: "run",
      level: "info",
      key: "coverage-report",
      title: "Coverage report generated",
      body: index,
      userInitiated: true,
      actions: options.open ? [] : [{ label: "Open in Browser", run: () => void openInBrowser(index) }],
    });
    if (options.open) await openInBrowser(index);
  } catch (e) {
    if (!project.isCurrent()) return;
    notifications().notify({
      group: "run",
      level: "error",
      key: "coverage-report",
      title: "Cannot generate the coverage report",
      body: e instanceof Error ? e.message : String(e),
      userInitiated: true,
    });
  } finally {
    useReportDialog.setState({ writing: false });
  }
}

export function GenerateReportOverlay() {
  const suite = useReportDialog((s) => s.suite);
  const root = useProject((s) => s.project?.root);
  return suite && root ? <GenerateReportDialog suite={suite} root={root} /> : null;
}

function GenerateReportDialog({ suite, root }: { suite: Suite; root: string }) {
  const [options, setOptions] = useState(() => reportOptions(root));
  const dir = options.dir.trim();
  const writing = useReportDialog((s) => s.writing);

  const browse = async () => {
    const picked = await choosePath({ directory: true, title: "Select Output Directory", defaultPath: dir || root });
    if (picked) setOptions((o) => ({ ...o, dir: picked }));
  };

  return (
    <Dialog
      open
      title="Generate Coverage Report"
      onClose={closeGenerateReport}
      width={520}
      buttons={[
        {
          label: "Save",
          role: "default",
          disabled: !dir || writing,
          onClick: () => {
            closeGenerateReport();
            void generate(suite, { ...options, dir });
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.reportForm}>
        <label className={styles.reportField}>
          <T>Output directory:</T>
          <Input
            autoFocus
            mono
            value={options.dir}
            onChange={(e) => setOptions((o) => ({ ...o, dir: e.target.value }))}
          />
        </label>
        <IconButton icon="folder-open" title="Browse…" onClick={() => void browse()} />
        <Checkbox
          checked={options.open}
          onChange={(open) => setOptions((o) => ({ ...o, open }))}
          label="Open generated HTML in browser"
        />
      </div>
    </Dialog>
  );
}
