import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { call, commands, nextRequestId, type SpringStarters } from "@/platform/ipc";
import { isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { DependencyPicker, Dialog, T } from "@/ui";
import { maybeEditorService } from "@/workbench/contributions";
import { mavenPomAtPath } from "./model";
import { useBuild } from "./store";
import styles from "./BuildTools.module.css";

export function springPom(arg: unknown): string | null {
  const project = useProject.getState().project;
  const { model, root } = useBuild.getState();
  if (!project?.trusted || project.root !== root || !model?.maven) return null;
  const path = arg === undefined ? maybeEditorService()?.activePath() : (arg as { path?: unknown } | null)?.path;
  if (typeof path !== "string" || !isAbsolutePath(path) || !path.endsWith("/pom.xml")) return null;
  const projects = model.maven.projects;
  const pom = mavenPomAtPath(projects, root, path);
  return projects.find((p) => p.pom === pom)?.springBootVersion ? path : null;
}

export function EditStartersHost() {
  const target = useBuild((s) => s.starters);
  return target && <EditStarters key={`${target.session}:${target.path}`} target={target} />;
}

function EditStarters({ target }: { target: { path: string; session: number } }) {
  const tx = useTx();
  const { path, session } = target;
  const [catalog, setCatalog] = useState<SpringStarters | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const request = nextRequestId();
    let pending = true;
    void call(commands.mavenSpringStarters(path, request)).then(
      (data) => {
        if (!pending) return;
        pending = false;
        setCatalog(data);
        setSelected(data.selected);
      },
      (e) => {
        if (!pending) return;
        pending = false;
        setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      if (pending) {
        pending = false;
        void commands.cancelRequest(request).catch(() => {});
      }
    };
  }, [path]);

  function close() {
    if (useBuild.getState().starters === target) useBuild.setState({ starters: null });
  }

  const changed =
    catalog && (catalog.selected.length !== selected.length || selected.some((id) => !catalog.selected.includes(id)));
  async function apply() {
    if (!catalog || !changed || saving || useBuild.getState().starters !== target) return;
    if (projectSession() !== session || !springPom({ path })) return close();
    setSaving(true);
    setError(null);
    try {
      await call(commands.mavenEditStarters(path, catalog.stamp, selected));
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title="Edit Starters…"
      onClose={() => {
        if (!saving) close();
      }}
      buttons={[
        {
          label: saving ? "Applying…" : "Apply",
          role: "default",
          disabled: saving || !changed,
          onClick: () => void apply(),
        },
        { label: "Cancel", role: "cancel", disabled: saving },
      ]}
    >
      <div className={styles.starters}>
        {!catalog && !error && (
          <div role="status">
            <T>Loading…</T>
          </div>
        )}
        {catalog && (
          <>
            <div>{tx`Spring Boot ${catalog.bootVersion}`}</div>
            <DependencyPicker
              autoFocus
              disabled={saving}
              groups={catalog.groups}
              chosen={selected}
              onChange={setSelected}
            />
          </>
        )}
        {error && (
          <div role="alert" className={styles.startersError}>
            {tx(error)}
          </div>
        )}
      </div>
    </Dialog>
  );
}
