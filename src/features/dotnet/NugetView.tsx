/**
 * NuGet tool window: the selected .NET project's packages, with search and
 * install / update / remove. The package management that used to live in the
 * standalone .NET tool window (#5635).
 */
import { useEffect, useState } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { isOpenable, openExternalUrl } from "@/platform/openUrl";
import { Button, Input } from "@/ui";
import { auditPackageKey, useAudit } from "./audit";
import { compareVersions, useCentral } from "./central";
import { ensureDotnetModel, useDotnet } from "./store";
import { SourcesPanel } from "./SourcesPanel";
import styles from "./Nuget.module.css";

const baseName = (path: string) => path.replace(/\\/g, "/").split("/").pop() ?? path;

export function NugetView() {
  const s = useDotnet();
  const tx = useTx();
  const [versions, setVersions] = useState<Record<string, string>>({});
  const results = new Map<string, string[]>();
  for (const p of s.found) results.set(p.id, [...new Set([...(results.get(p.id) ?? []), p.version])]);
  const project = s.model.projects.find((p) => p.path === s.selected);
  const central = useCentral();
  const matches =
    central.project === s.selected && central.framework === s.framework && central.configuration === s.configuration;
  const info = matches ? central.info : null;
  const audit = useAudit();
  const findings = audit.results[s.selected];
  const working = s.busy || central.busy || audit.busy;
  const knownLatest = (p: { id: string; version: string }) => {
    const latest = matches ? central.latest[p.id.toLowerCase()] : undefined;
    return latest && compareVersions(latest, p.version) > 0 ? latest : undefined;
  };
  const note = (p: { id: string; version: string; transitive?: boolean }) => {
    const key = p.id.toLowerCase();
    const override = info?.overrides[key];
    const file = baseName(info?.versions[key]?.file ?? "");
    const latest = knownLatest(p);
    const deprecation = findings?.deprecated[auditPackageKey(p.id, p.version)];
    const reasons = deprecation?.reasons.join(", ");
    const alternative = deprecation?.alternative;
    const replacement = reasons && alternative ? tx`${reasons}, use ${alternative}` : reasons;
    return [
      override ? tx`Version override ${override} in the project` : "",
      !override && file ? (p.transitive ? tx`Pinned in ${file}` : tx`Defined in ${file}`) : "",
      latest ? tx`Newer version available: ${latest}` : "",
      replacement ? tx`Deprecated: ${replacement}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const action = (id: string, arg?: unknown) => void executeAction(`dotnet.${id}`, arg);
  // The workspace scan used to run when the standalone .NET window opened; without it the
  // window shows no project to manage packages for.
  useEffect(() => {
    void ensureDotnetModel();
  }, []);
  // Where versions live (Directory.Packages.props, VersionOverride) follows the selected project.
  useEffect(() => {
    if (s.selected) void executeAction("dotnet.centralRefresh");
  }, [s.selected, s.framework, s.configuration]);
  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <Button disabled={s.busy} onClick={() => action("packages")}>
          {tx("Refresh packages")}
        </Button>
        <Button disabled={working || !project} onClick={() => action("checkUpdates")}>
          {tx("Check for updates")}
        </Button>
        <label className={styles.inline}>
          <input
            type="checkbox"
            checked={central.prerelease}
            disabled={working}
            onChange={(e) => useCentral.setState({ prerelease: e.target.checked })}
          />
          {tx("Include prereleases")}
        </label>
        <Button disabled={working || !project} onClick={() => action("audit")}>
          {tx("Audit packages")}
        </Button>
        {working && <Button onClick={() => action("cancel")}>{tx("Cancel")}</Button>}
      </div>
      {audit.error && (
        <div role="alert" className={styles.error}>
          {audit.error}
        </div>
      )}
      {matches && central.error && (
        <div role="alert" className={styles.error}>
          {central.error}
        </div>
      )}
      {info?.enabled && (
        <div role="status">{tx("Central package management is on: versions are set in Directory.Packages.props.")}</div>
      )}
      {s.error && (
        <div role="alert" className={styles.error}>
          {s.error}
        </div>
      )}
      <label>
        {tx(".NET project")}
        <select
          aria-label={tx(".NET project")}
          value={s.selected}
          disabled={s.busy}
          onChange={(e) => action("select", { path: e.target.value })}
        >
          {!project && <option value="">{tx("Select a .NET project")}</option>}
          {s.model.projects.map((p) => (
            <option key={p.path} value={p.path}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {project && (
        <>
          <SourcesPanel project={project.path} />
          <form
            className={styles.toolbar}
            onSubmit={(e) => {
              e.preventDefault();
              action("search", { query: s.query });
            }}
          >
            <Input
              aria-label={tx("Search NuGet packages")}
              value={s.query}
              onChange={(e) => useDotnet.setState({ query: e.target.value })}
            />
            <Button type="submit" disabled={s.busy || !s.query.trim()}>
              {tx("Search")}
            </Button>
          </form>
          <ul className={styles.list}>
            {[...results].map(([id, available]) => {
              const version = available.includes(versions[id] ?? "") ? versions[id]! : available[0]!;
              return (
                <li key={id}>
                  <span>{id}</span>
                  <select
                    aria-label={tx("Version")}
                    value={version}
                    disabled={s.busy}
                    onChange={(e) => setVersions({ ...versions, [id]: e.target.value })}
                  >
                    {available.map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                  <Button disabled={s.busy} onClick={() => action("packageChange", { id, version })}>
                    {tx("Install / Update")}
                  </Button>
                  <Button disabled={s.busy} onClick={() => action("search", { query: id, exact: true })}>
                    {tx("Versions")}
                  </Button>
                </li>
              );
            })}
          </ul>
          <ul className={styles.list}>
            {s.packages.map((p) => {
              const latest = knownLatest(p);
              const advisories = findings?.vulnerable[auditPackageKey(p.id, p.version)]?.advisories ?? [];
              return (
                <li key={`${p.id}:${p.version}`}>
                  <span>
                    {p.id} {p.version} {p.transitive ? tx("Transitive") : ""}
                    {note(p) && ` · ${note(p)}`}
                  </span>
                  {advisories.map(({ severity, url }) => (
                    <a
                      key={`${severity}:${url}`}
                      href={isOpenable(url) ? url : undefined}
                      className={styles.advisory}
                      onClick={(e) => {
                        e.preventDefault();
                        void openExternalUrl(url);
                      }}
                    >
                      {tx`Vulnerable (${severity})`}
                    </a>
                  ))}
                  {latest && !p.transitive && (project?.frameworks.length ?? 0) <= 1 && (
                    <Button disabled={working} onClick={() => action("packageChange", { id: p.id, version: latest })}>
                      {tx`Update to ${latest}`}
                    </Button>
                  )}
                  {!p.transitive && (
                    <>
                      <Button disabled={s.busy} onClick={() => action("search", { query: p.id, exact: true })}>
                        {tx("Versions")}
                      </Button>
                      <Button disabled={s.busy} onClick={() => action("packageChange", { id: p.id, version: null })}>
                        {tx("Remove")}
                      </Button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {s.output && (
        <details>
          <summary>{tx("Output")}</summary>
          <pre className={styles.output}>{s.output}</pre>
        </details>
      )}
    </div>
  );
}
