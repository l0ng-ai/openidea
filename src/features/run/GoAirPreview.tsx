import { useEffect, useMemo, useState } from "react";
import { call, commands, type GoAirPreview as Preview, type RunConfig } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { relativePath, useProject } from "@/platform/project";
import { withExpandedRunMacros } from "./cwdMacros";
import styles from "./Run.module.css";

const labels = {
  active: "Air is enabled.",
  off: "Air is off.",
  direct: "Runs directly with Go.",
  missing: "Air is not installed.",
  invalid: "Check the Air executable and configuration file.",
  mismatch: "This Air configuration builds another target. Go will run the selected target directly.",
};

/** The host resolves module settings, tool availability and the file with the same rules as Run. */
export function useGoAirPreview(config: RunConfig | undefined) {
  const tx = useTx();
  const project = useProject((s) => s.project);
  const go = useProject((s) => s.settings?.languages?.go);
  const request = useMemo(() => ({ config, project, go }), [config, project, go]);
  const [result, setResult] = useState<{ request: typeof request; preview: Preview | null }>();
  const off = config?.params?.airMode === "off";
  useEffect(() => {
    const { config, project } = request;
    if (!config || off || !project?.trusted) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const launch = await withExpandedRunMacros(config);
        if (!live) return;
        const preview = await call(commands.runGoAirPreview(launch));
        if (live) setResult({ request, preview });
      } catch {
        if (live) setResult({ request, preview: null });
      }
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [request, off]);

  if (!config || !project?.trusted) return null;
  const preview = result?.request === request ? result.preview : undefined;
  const label = off
    ? labels.off
    : preview
      ? labels[preview.status]
      : preview === null
        ? "Air status unavailable."
        : "Checking…";
  return { label: tx(label), file: preview?.configFile };
}

export function GoAirPreview({ config }: { config: RunConfig }) {
  const root = useProject((s) => s.project?.root);
  const preview = useGoAirPreview(config);
  if (!preview || !root) return null;
  const { label, file } = preview;
  return (
    <span className={styles.airPreview} role="status" title={file ?? undefined}>
      {label}
      {file && (
        <>
          {" "}
          <code>{relativePath(root, file)}</code>
        </>
      )}
    </span>
  );
}
