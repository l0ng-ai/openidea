/** Unity project tool window: editor version, installed packages, assembly graph and JSON model. */
import { useEffect, useState } from "react";
import { registerAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, nextRequestId, type UnityProjectModel } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { EmptyState, IconButton, Spinner, Tabs } from "@/ui";
import { diagnosticText, packageSourceLabel, platformsText, referenceTarget } from "./modelView";
import styles from "./ProjectModel.module.css";

type ViewTab = "model" | "json";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function UnityProjectModelView() {
  const tx = useTx();
  const root = useProject((state) => (state.project?.unity ? state.project.root : null));
  const [snapshot, setSnapshot] = useState<{ root: string; model: UnityProjectModel } | null>(null);
  const [error, setError] = useState<{ root: string; message: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [tab, setTab] = useState<ViewTab>("model");

  useEffect(
    () =>
      registerAction({
        id: "unity.refreshProjectModel",
        title: "Refresh Unity Project Model",
        category: "Unity",
        icon: "refresh",
        run: () => {
          setError(null);
          setTick((value) => value + 1);
        },
      }),
    [],
  );

  useEffect(() => {
    if (!root) return;
    let live = true;
    const request = nextRequestId();
    let pending = true;
    call(commands.unityProjectModel(request)).then(
      (model) => {
        pending = false;
        if (!live) return;
        setError(null);
        setSnapshot({ root, model });
      },
      (reason: unknown) => {
        pending = false;
        if (!live) return;
        setSnapshot((previous) => (previous?.root === root ? null : previous));
        setError({ root, message: errorMessage(reason) });
      },
    );
    return () => {
      live = false;
      if (pending) void commands.cancelRequest(request);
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
        <IconButton
          icon="refresh"
          size="small"
          title="Refresh Unity Project Model"
          disabled={!root}
          action="unity.refreshProjectModel"
        />
      </div>
      {loadError && (
        <div className={styles.error} role="alert">
          {tx(loadError)}
        </div>
      )}
      {loading ? (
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
        <pre tabIndex={0} className={styles.json} data-testid="unity-project-model-json">
          {JSON.stringify(model, null, 2)}
        </pre>
      ) : (
        <div className={styles.content} tabIndex={0}>
          <section className={styles.section} aria-label={tx("Project information")}>
            <h3>{tx("Project")}</h3>
            <dl className={styles.fields}>
              <dt>{tx("Editor version")}</dt>
              <dd>{model.editorVersion ?? tx("Unknown")}</dd>
              <dt>{tx("Packages from")}</dt>
              <dd>{packageSourceLabel(model.packageSource)}</dd>
            </dl>
          </section>

          <section className={styles.section} aria-label={tx("Packages")}>
            <h3>
              {tx("Packages")} ({model.packages.length})
            </h3>
            {model.packages.length ? (
              <ul className={styles.packages}>
                {model.packages.map((pkg) => (
                  <li key={pkg.name}>
                    <div className={styles.packageLine}>
                      <span className={styles.mono}>{pkg.name}</span>
                      <span>{pkg.version}</span>
                    </div>
                    {(pkg.source || pkg.depth != null) && (
                      <div className={styles.packageInfo}>
                        {pkg.source && (
                          <span>
                            {tx("Source")} {pkg.source}
                          </span>
                        )}
                        {pkg.depth != null && (
                          <span>
                            {tx("Depth")} {pkg.depth}
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.empty}>{tx("No installed packages were resolved.")}</p>
            )}
          </section>

          <section className={styles.section} aria-label={tx("Assembly definitions")}>
            <h3>
              {tx("Assembly definitions")} ({model.assemblies.length})
            </h3>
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
                    <ul className={styles.references} aria-label={tx`${assembly.name} references`}>
                      {assembly.references.map((reference, index) => (
                        // oxlint-disable-next-line react/no-array-index-key -- the same reference can occur twice
                        <li key={`${index}|${reference.reference}`}>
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

          <section className={styles.section} aria-label={tx("Assembly references")}>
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

          <section className={styles.section} aria-label={tx("Diagnostics")}>
            <h3>
              {tx("Diagnostics")} ({model.diagnostics.length})
            </h3>
            {model.diagnostics.length ? (
              <ul className={styles.diagnostics}>
                {model.diagnostics.map((diagnostic, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- repeated unresolved references yield identical diagnostics
                  <li key={`${index}|${diagnostic.kind}`} className={styles.warning}>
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
