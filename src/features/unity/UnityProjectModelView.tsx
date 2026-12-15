/** Unity project tool window: editor version, installed packages, assembly graph and JSON model. */
import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { call, commands, type UnityProjectModel } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { EmptyState, IconButton, Spinner, Tabs } from "@/ui";
import { diagnosticText, packageSourceLabel, platformsText, referenceTarget } from "./modelView";
import styles from "./ProjectModel.module.css";

type ViewTab = "model" | "json";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function UnityProjectModelView() {
  const tx = useTx();
  const root = useProject((state) => state.project?.root ?? null);
  const [snapshot, setSnapshot] = useState<{ root: string; model: UnityProjectModel } | null>(null);
  const [error, setError] = useState<{ root: string; message: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<ViewTab>("model");

  useEffect(() => {
    if (!root) return;
    let live = true;
    call(commands.unityProjectModel()).then(
      (model) => {
        if (live) setSnapshot({ root, model });
      },
      (reason: unknown) => {
        if (!live) return;
        setSnapshot((previous) => (previous?.root === root ? null : previous));
        setError({ root, message: errorMessage(reason) });
      },
    );
    return () => {
      live = false;
    };
  }, [root, tick]);

  const model = snapshot?.root === root ? snapshot.model : null;
  const loadError = error?.root === root ? error.message : null;
  const loading = !!root && !model && !loadError;

  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <Tabs
          variant="compact"
          aria-label="Unity project model views"
          className={styles.tabs}
          activeId={tab}
          onSelect={(id) => setTab(id as ViewTab)}
          items={[
            { id: "model", label: "Model" },
            { id: "json", label: "JSON" },
          ]}
        />
        {model && (
          <span className={styles.muted}>
            {model.assemblies.length} assemblies · {model.packages.length} packages · {model.diagnostics.length}{" "}
            {tx("diagnostics")}
          </span>
        )}
        <IconButton
          icon="refresh"
          size="small"
          title="Refresh Unity Project Model"
          disabled={!root}
          onClick={() => {
            setError(null);
            setTick((value) => value + 1);
          }}
        />
      </div>
      {loadError && (
        <div className={styles.error} role="alert">
          {loadError}
        </div>
      )}
      {loading && !model ? (
        <div className={styles.loading} role="status">
          <Spinner size={16} />
          <span>{tx("Reading Unity project…")}</span>
        </div>
      ) : !model ? (
        !loadError && (
          <EmptyState title="No Unity project model">
            <span>{tx("Open a Unity project to inspect its editor version, packages and assembly definitions.")}</span>
          </EmptyState>
        )
      ) : tab === "json" ? (
        <pre className={styles.json} data-testid="unity-project-model-json">
          {JSON.stringify(model, null, 2)}
        </pre>
      ) : (
        <div className={styles.content}>
          <section className={styles.section} aria-label="Project information">
            <h3>{tx("Project")}</h3>
            <dl className={styles.fields}>
              <dt>{tx("Editor version")}</dt>
              <dd>{model.editorVersion ?? tx("Unknown")}</dd>
              <dt>{tx("Packages from")}</dt>
              <dd>{packageSourceLabel(model.packageSource)}</dd>
            </dl>
          </section>

          <section className={styles.section} aria-label="Packages">
            <h3>{tx("Packages")}</h3>
            {model.packages.length ? (
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>{tx("Name")}</th>
                    <th>{tx("Version")}</th>
                    <th>{tx("Source")}</th>
                    <th>{tx("Depth")}</th>
                  </tr>
                </thead>
                <tbody>
                  {model.packages.map((pkg) => (
                    <tr key={pkg.name}>
                      <td className={styles.mono}>{pkg.name}</td>
                      <td className={styles.mono}>{pkg.version}</td>
                      <td>{pkg.source ?? "—"}</td>
                      <td>{pkg.depth ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className={styles.empty}>{tx("No installed packages were resolved.")}</p>
            )}
          </section>

          <section className={styles.section} aria-label="Assembly definitions">
            <h3>{tx("Assembly definitions")}</h3>
            {model.assemblies.length ? (
              model.assemblies.map((assembly) => (
                <article key={assembly.path} className={styles.card}>
                  <h4>{assembly.name}</h4>
                  <dl className={styles.fields}>
                    <dt>{tx("Path")}</dt>
                    <dd className={styles.mono}>{assembly.path}</dd>
                    <dt>{tx("Root namespace")}</dt>
                    <dd>{assembly.rootNamespace ?? "—"}</dd>
                    <dt>GUID</dt>
                    <dd className={styles.mono}>{assembly.guid ?? "—"}</dd>
                    <dt>{tx("Platforms")}</dt>
                    <dd>{platformsText(assembly.includePlatforms, assembly.excludePlatforms)}</dd>
                    <dt>{tx("Auto referenced")}</dt>
                    <dd>{assembly.autoReferenced ? tx("Yes") : tx("No")}</dd>
                  </dl>
                  {assembly.references.length ? (
                    <ul className={styles.references} aria-label={`${assembly.name} references`}>
                      {assembly.references.map((reference) => (
                        <li
                          key={`${reference.reference}|${reference.kind}|${reference.path ?? ""}|${reference.guid ?? ""}`}
                        >
                          <span className={`${styles.reference} ${styles.mono}`}>{reference.reference}</span>
                          <span className={`${styles.target} ${reference.resolved ? "" : styles.unresolved}`}>
                            → {referenceTarget(reference)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className={styles.empty}>{tx("No references.")}</div>
                  )}
                </article>
              ))
            ) : (
              <p className={styles.empty}>{tx("No .asmdef files were found.")}</p>
            )}
          </section>

          <section className={styles.section} aria-label="Assembly references">
            <h3>{tx(".asmref files")}</h3>
            {model.asmrefs.length ? (
              model.asmrefs.map((file) => (
                <article key={file.path} className={styles.card}>
                  <h4 className={styles.mono}>{file.path}</h4>
                  <dl className={styles.fields}>
                    <dt>GUID</dt>
                    <dd className={styles.mono}>{file.guid ?? "—"}</dd>
                    <dt>{tx("Reference")}</dt>
                    <dd>
                      <span className={styles.mono}>{file.reference.reference}</span> →{" "}
                      <span className={file.reference.resolved ? styles.target : styles.unresolved}>
                        {referenceTarget(file.reference)}
                      </span>
                    </dd>
                  </dl>
                </article>
              ))
            ) : (
              <p className={styles.empty}>{tx("No .asmref files were found.")}</p>
            )}
          </section>

          <section className={styles.section} aria-label="Diagnostics">
            <h3>{tx("Diagnostics")}</h3>
            {model.diagnostics.length ? (
              <ul className={styles.diagnostics}>
                {model.diagnostics.map((diagnostic) => (
                  <li key={JSON.stringify(diagnostic)} className={styles.warning}>
                    {diagnosticText(diagnostic)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.empty}>{tx("No diagnostics.")}</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
