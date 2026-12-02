/** Package sources of the selected project's NuGet.Config hierarchy (#7420). */
import { useEffect, useState } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { Button, Input } from "@/ui";
import { selectSourceConfig, useSources } from "./sources";
import styles from "./Nuget.module.css";

export function SourcesPanel({ project }: { project: string }) {
  const s = useSources();
  const tx = useTx();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const action = (id: string, arg?: unknown) => void executeAction(`dotnet.${id}`, arg);
  useEffect(() => {
    action("sources");
  }, [project]);
  const target = s.configs.find((c) => c.path === s.target);
  return (
    <details>
      <summary>{tx("Package sources")}</summary>
      {s.error && (
        <div role="alert" className={styles.error}>
          {s.error}
        </div>
      )}
      <ul className={styles.list} aria-label={tx("Package sources")}>
        {s.sources.map((p) => (
          <li key={p.name}>
            <span>
              {p.name} {p.enabled ? "" : tx("Disabled")} {p.url}
            </span>
            <Button
              disabled={s.busy || !s.targetNames.includes(p.name)}
              onClick={() => action("sourceChange", { op: p.enabled ? "disable" : "enable", name: p.name })}
            >
              {p.enabled ? tx("Disable") : tx("Enable")}
            </Button>
            <Button
              disabled={s.busy || !s.targetNames.includes(p.name)}
              onClick={() => action("sourceChange", { op: "remove", name: p.name })}
            >
              {tx("Remove")}
            </Button>
          </li>
        ))}
      </ul>
      {s.sources.some((source) => !s.targetNames.includes(source.name)) && (
        <p>{tx("Choose the NuGet.Config file that defines this source to change it.")}</p>
      )}
      <label>
        {tx("Write changes to")}
        <select
          aria-label={tx("NuGet.Config file")}
          value={s.target}
          disabled={s.busy}
          onChange={(e) => void selectSourceConfig(e.target.value)}
        >
          {s.configs.map((c) => (
            <option key={c.path} value={c.path}>
              {c.scope === "user" ? tx`User-wide: ${c.path}` : c.path}
            </option>
          ))}
        </select>
      </label>
      {target?.scope === "user" && <div role="status">{tx("This file applies to every project of this user.")}</div>}
      <form
        className={styles.toolbar}
        onSubmit={(e) => {
          e.preventDefault();
          action("sourceChange", { op: "add", name, url });
          setName("");
          setUrl("");
        }}
      >
        <Input aria-label={tx("Source name")} value={name} onChange={(e) => setName(e.target.value)} />
        <Input aria-label={tx("Source URL or folder")} value={url} onChange={(e) => setUrl(e.target.value)} />
        <Button type="submit" disabled={s.busy || !name.trim() || !url.trim()}>
          {tx("Add source")}
        </Button>
      </form>
      <div>{tx("Credentials are handled by dotnet and its credential providers; the IDE does not store them.")}</div>
    </details>
  );
}
