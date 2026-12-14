/**
 * Build, Execution, Deployment › Run Targets: SSH hosts, Docker / Compose
 * containers and WSL distributions run configurations can run on (`RunConfig.target`). Consumed by
 * `ide-run`, `ide-remote` and the run feature.
 */
import { usePluginRunTargets } from "@/platform/pluginRunTargets";
import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import { call, commands, isTauri, type DockerConnection } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import {
  DEFAULT_RUN_TARGET,
  newRemoteId,
  type RunTargetKindValid,
  type RunTargetValid,
} from "@/platform/remoteSettings";
import { Button, Checkbox, IconButton, Input, T, type SelectOption } from "@/ui";
import { Row, Section, Select } from "../components/Form";
import { useSetting } from "../components/context";
import { SshFolderDialog } from "../components/SshFolderDialog";
import { SshConfigSelect, useSshConfigs } from "../components/SshConfigSelect";
import { choosePath } from "@/platform/choosePath";
import { composeServices, DEFAULT_COMPOSE_FILES, relativeToRoot, splitList } from "./runTargetsPaths";
import styles from "./Workflow.module.css";
import own from "./RunTargets.module.css";

function TextField({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id} className={styles.alignedRow}>
      <Input
        id={id}
        mono
        className={styles.wide}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </Row>
  );
}

function ProjectFolderField({ target, onChange }: { target: RunTargetValid; onChange: (v: string) => void }) {
  const projectName = useProject((s) => s.project?.name ?? "project");
  const [browsing, setBrowsing] = useState(false);
  const id = useId();
  return (
    <Row
      label="Project folder on target"
      htmlFor={id}
      className={styles.alignedRow}
      hint="Files are uploaded here and the working directory is mapped into it."
    >
      <span className={own.pathField}>
        <Input
          id={id}
          mono
          className={styles.wide}
          value={target.projectRoot}
          placeholder={`~/${projectName}`}
          onChange={(e) => onChange(e.target.value)}
        />
        <Button size="small" disabled={!target.sshConfig || !isTauri()} onClick={() => setBrowsing(true)}>
          Browse…
        </Button>
      </span>
      {browsing && (
        <SshFolderDialog
          sshConfig={target.sshConfig}
          initial={target.projectRoot || "~"}
          onClose={() => setBrowsing(false)}
          onChoose={(path) => {
            setBrowsing(false);
            onChange(path);
          }}
        />
      )}
    </Row>
  );
}

function ListField({
  label,
  value,
  onChange,
  placeholder,
  hint,
  onBrowse,
}: {
  label: string;
  value: readonly string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
  hint?: string;
  /** Adds a chosen file to the list. */
  onBrowse?: () => Promise<string | null>;
}) {
  const id = useId();
  // Edited as text, which stays as typed while the field has focus; the list is stored on every change, so OK
  // (Enter included) applies an edit that hasn't left the field.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Row label={label} htmlFor={id} className={styles.alignedRow} hint={hint}>
      <Input
        id={id}
        mono
        className={styles.wide}
        value={draft ?? value.join(" ")}
        placeholder={placeholder}
        onChange={(e) => {
          setDraft(e.target.value);
          onChange(splitList(e.target.value));
        }}
        onBlur={() => setDraft(null)}
      />
      {onBrowse && (
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          onClick={async () => {
            const path = await onBrowse();
            if (path && !value.includes(path)) onChange([...value, path]);
          }}
        />
      )}
    </Row>
  );
}

/** The services of a Compose target's files (or the project's default file); empty when none can be read. */
function useComposeServices(files: readonly string[]): string[] {
  const root = useProject((s) => s.project?.root ?? null);
  const key = files.join("\n");
  const [services, setServices] = useState<{ key: string; names: string[] }>({ key: "", names: [] });
  useEffect(() => {
    if (!root || !isTauri()) return;
    let alive = true;
    const join = (f: string) => (/^([/\\]|[A-Za-z]:)/.test(f) ? f : `${root.replace(/[/\\]+$/, "")}/${f}`);
    const paths = (files.length ? files : DEFAULT_COMPOSE_FILES).map(join);
    void commands.fsReadTexts(paths).then((r) => {
      if (!alive || r.status !== "ok") return;
      // Without files, `docker compose` reads only the first default file it finds.
      const texts = files.length ? r.data : r.data.filter((t) => t != null).slice(0, 1);
      const names = [...new Set(texts.flatMap((t) => (t == null ? [] : composeServices(t))))];
      setServices({ key, names });
    });
    return () => {
      alive = false;
    };
  }, [root, key, files]);
  return services.key === key ? services.names : [];
}

function ServiceField({ target, update }: { target: RunTargetValid; update: (p: Partial<RunTargetValid>) => void }) {
  const names = useComposeServices(target.composeFiles);
  if (!names.length)
    return <TextField label="Service" value={target.service} onChange={(service) => update({ service })} />;
  const options: SelectOption<string>[] = [
    ...(target.service && !names.includes(target.service) ? [target.service] : []),
    ...names,
  ].map((name) => ({ value: name, label: name, verbatim: true }));
  if (!target.service) options.unshift({ value: "", label: "Choose a service" });
  return (
    <Row label="Service" className={styles.alignedRow}>
      <Select
        value={target.service}
        options={options}
        onChange={(service) => update({ service })}
        aria-label="Service"
      />
    </Row>
  );
}

/** The Services tool window's Docker connections (app-wide `docker.json`). */
function useDockerConnections(): DockerConnection[] {
  const [connections, setConnections] = useState<DockerConnection[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    call(commands.dockerSettings()).then(
      (s) => live && setConnections(s.connections ?? []),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return connections;
}

function DockerConnectionSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const connections = useDockerConnections();
  const options: SelectOption[] = [
    { value: "", label: tx("Docker CLI default") },
    ...connections.map((c) => ({ value: c.id, verbatim: true, label: c.name })),
  ];
  if (value && connections.length && !connections.some((c) => c.id === value))
    options.push({ value, label: tx`${value} (missing)` });
  return <Select value={value} options={options} onChange={onChange} aria-label="Docker connection" />;
}

const KIND_OPTIONS: SelectOption[] = [
  { value: "ssh", label: "SSH" },
  { value: "docker", label: "Docker" },
  { value: "compose", label: "Docker Compose" },
];
const WSL_OPTION: SelectOption = { value: "wsl", label: "WSL" };

/** Installed WSL distributions; empty off Windows or without WSL, which hides the WSL type. */
function useWslDistros(): string[] {
  const [distros, setDistros] = useState<string[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    void call(commands.wslDistros())
      .then((found) => live && setDistros(found))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return distros;
}

/** Image, service or distribution of a target that isn't SSH, for the list. */
function containerSummary(t: RunTargetValid): string {
  if (t.kind === "docker") return t.image;
  if (t.kind === "compose") return t.service ? `compose:${t.service}` : "compose";
  if (t.kind === "wsl") return t.distro ? `wsl:${t.distro}` : "wsl";
  return "";
}

function WslFields({
  target,
  distros,
  update,
}: {
  target: RunTargetValid;
  distros: string[];
  update: (p: Partial<RunTargetValid>) => void;
}) {
  const id = useId();
  const options: SelectOption[] = distros.map((d) => ({ value: d, label: d, verbatim: true }));
  if (target.distro && !distros.includes(target.distro))
    options.push({ value: target.distro, label: tx`${target.distro} (missing)` });
  return (
    <>
      <Row label="WSL distribution" className={styles.alignedRow}>
        <Select
          value={target.distro}
          options={options}
          onChange={(distro) => update({ distro })}
          aria-label="WSL distribution"
        />
      </Row>
      <Row
        label="Project folder in WSL"
        htmlFor={id}
        className={styles.alignedRow}
        hint="Empty: the project's path under /mnt, such as /mnt/c/work/app."
      >
        <Input
          id={id}
          mono
          className={styles.wide}
          value={target.projectRoot}
          placeholder="/mnt/c/…"
          onChange={(e) => update({ projectRoot: e.target.value })}
        />
      </Row>
    </>
  );
}

function ContainerFields({ target, update }: { target: RunTargetValid; update: (p: Partial<RunTargetValid>) => void }) {
  const projectName = useProject((s) => s.project?.name ?? "project");
  const compose = target.kind === "compose";
  return (
    <>
      <Row
        label="Docker connection"
        className={styles.alignedRow}
        hint="Only daemons on this machine can mount the project."
      >
        <DockerConnectionSelect
          value={target.dockerConnection}
          onChange={(dockerConnection) => update({ dockerConnection })}
        />
      </Row>
      {compose ? (
        <>
          <ListField
            label="Compose files"
            value={target.composeFiles}
            onChange={(composeFiles) => update({ composeFiles })}
            placeholder="compose.yaml"
            hint="Relative to the project; empty uses the project's default file."
            onBrowse={async () => {
              const path = await choosePath({ directory: false, title: tx("Select Compose File") });
              return path && relativeToRoot(path, useProject.getState().project?.root);
            }}
          />
          <ServiceField target={target} update={update} />
        </>
      ) : (
        <TextField
          label="Image"
          value={target.image}
          onChange={(image) => update({ image })}
          placeholder="python:3.12"
        />
      )}
      <Row
        label="Container folder"
        className={styles.alignedRow}
        hint={
          compose
            ? "Empty: where the service mounts the project."
            : "The project is mounted here; paths and the working directory are mapped into it."
        }
      >
        <Input
          mono
          aria-label="Container folder"
          className={styles.wide}
          value={target.containerRoot}
          placeholder={compose ? "" : `/workspaces/${projectName}`}
          onChange={(e) => update({ containerRoot: e.target.value })}
        />
      </Row>
      <ListField
        label="Published ports"
        value={target.ports}
        onChange={(ports) => update({ ports })}
        placeholder="8000:8000"
      />
      <TextField
        label="Run options"
        value={target.runOptions}
        onChange={(runOptions) => update({ runOptions })}
        placeholder="--network host"
      />
      <Checkbox
        checked={target.imageUser}
        onChange={(imageUser) => update({ imageUser })}
        label="Run as the image's user, not the project folder's owner (Linux)"
      />
    </>
  );
}

export function RunTargetsEditor() {
  const plugins = usePluginRunTargets((s) => s.targets);
  const [defaultTarget, setDefaultTarget] = useSetting<string>("run.defaultTarget");
  const [raw, setTargets] = useSetting<RunTargetValid[] | undefined>("runTargets");
  const targets = raw ?? [];
  const allTargets = [...targets, ...plugins.map((t) => ({ id: t.id, name: `${t.target.name} (${t.pluginName})` }))];
  const defaultOptions: SelectOption[] = [
    { value: "", label: "Local machine" },
    ...allTargets.map((t) => ({ value: t.id, label: t.name })),
  ];
  if (defaultTarget && !allTargets.some((t) => t.id === defaultTarget))
    defaultOptions.push({ value: defaultTarget, label: tx`${defaultTarget} (missing)` });
  const sshConfigs = useSshConfigs();
  const distros = useWslDistros();
  const [selected, setSelected] = useState<string | null>(targets[0]?.id ?? null);
  const current = targets.find((t) => t.id === selected) ?? null;
  const index = current ? targets.indexOf(current) : -1;
  const sshName = (id: string) => {
    const c = sshConfigs.find((x) => x.id === id);
    return c ? c.name || c.host : id;
  };

  const update = (patch: Partial<RunTargetValid>) => {
    if (!current) return;
    setTargets(targets.map((t) => (t.id === current.id ? { ...t, ...patch } : t)));
  };
  const add = (base?: RunTargetValid) => {
    const target: RunTargetValid = base
      ? { ...base, id: newRemoteId("target"), name: `${base.name} (copy)` }
      : {
          ...DEFAULT_RUN_TARGET,
          id: newRemoteId("target"),
          name: `Target ${targets.length + 1}`,
          sshConfig: sshConfigs[0]?.id ?? "",
        };
    setTargets([...targets, target]);
    setSelected(target.id);
  };
  const remove = () => {
    if (!current) return;
    const rest = targets.filter((t) => t.id !== current.id);
    setTargets(rest);
    setSelected(rest[Math.min(index, rest.length - 1)]?.id ?? null);
  };
  const move = (d: -1 | 1) => {
    const j = index + d;
    if (index < 0 || j < 0 || j >= targets.length) return;
    const next = [...targets];
    [next[index], next[j]] = [next[j]!, next[index]!];
    setTargets(next);
  };

  return (
    <div className={styles.toolsLayout}>
      <div className={styles.tableBox}>
        <div className={styles.toolbar} role="toolbar" aria-label={tx("Run targets actions")}>
          <IconButton icon="plus" title="Add" size="small" onClick={() => add()} />
          <IconButton icon="minus" title="Remove" size="small" disabled={!current} onClick={remove} />
          <IconButton
            icon="copy"
            title="Copy"
            size="small"
            disabled={!current}
            onClick={() => current && add(current)}
          />
          <IconButton icon="arrow-up" title="Move Up" size="small" disabled={index <= 0} onClick={() => move(-1)} />
          <IconButton
            icon="arrow-down"
            title="Move Down"
            size="small"
            disabled={index < 0 || index >= targets.length - 1}
            onClick={() => move(1)}
          />
        </div>
        <div className={styles.toolList} role="listbox" aria-label={tx("Run targets")}>
          {targets.length === 0 && plugins.length === 0 && (
            <div className={clsx(styles.toolRow, styles.empty)}>
              <T>No run targets. Click + to add one.</T>
            </div>
          )}
          {plugins.map((t) => (
            <div key={t.id} className={styles.toolRow} role="option" aria-selected={false}>
              <span className={styles.toolName}>{t.target.name}</span>
              <span className={styles.toolGroup}>
                {t.pluginName} · <T>Read-only</T>
              </span>
            </div>
          ))}
          {targets.map((t) => (
            <div
              key={t.id}
              role="option"
              aria-selected={t.id === selected}
              className={clsx(styles.toolRow, t.id === selected && styles.toolRowSelected)}
              onMouseDown={() => setSelected(t.id)}
            >
              <span className={styles.toolName} title={t.name || t.id}>
                {t.name || t.id}
              </span>
              <span
                className={styles.toolGroup}
                title={t.kind === "ssh" ? (t.sshConfig ? sshName(t.sshConfig) : "") : containerSummary(t)}
              >
                {t.kind === "ssh" ? (t.sshConfig ? sshName(t.sshConfig) : "") : containerSummary(t)}
              </span>
            </div>
          ))}
        </div>
      </div>
      <Section>
        <Row label="Default run target">
          <Select
            value={defaultTarget ?? ""}
            onChange={setDefaultTarget}
            aria-label="Default run target"
            options={defaultOptions}
          />
        </Row>
      </Section>
      {current && (
        // Keyed by target id: switching targets remounts the form and drops any
        // uncommitted ListField draft instead of committing it to the new target.
        <Section title="Target Settings" key={current.id}>
          <TextField label="Name" value={current.name} onChange={(name) => update({ name })} />
          <Row label="Type" className={styles.alignedRow}>
            <Select
              value={current.kind}
              options={distros.length || current.kind === "wsl" ? [...KIND_OPTIONS, WSL_OPTION] : KIND_OPTIONS}
              onChange={(kind) =>
                update(
                  kind === "wsl" && !current.distro
                    ? { kind, distro: distros[0] ?? "" }
                    : { kind: kind as RunTargetKindValid },
                )
              }
              aria-label="Type"
            />
          </Row>
          {current.kind === "ssh" ? (
            <>
              <Row label="SSH configuration" className={styles.alignedRow}>
                <SshConfigSelect value={current.sshConfig} onChange={(sshConfig) => update({ sshConfig })} />
              </Row>
              <ProjectFolderField target={current} onChange={(projectRoot) => update({ projectRoot })} />
              <Checkbox
                checked={current.syncBeforeRun}
                onChange={(syncBeforeRun) => update({ syncBeforeRun })}
                label="Upload changed project files before each run"
              />
            </>
          ) : current.kind === "wsl" ? (
            <WslFields target={current} distros={distros} update={update} />
          ) : (
            <ContainerFields target={current} update={update} />
          )}
          <TextField
            label="Python interpreter"
            value={current.python}
            onChange={(python) => update({ python })}
            placeholder="python3"
          />
          <TextField
            label="Node.js interpreter"
            value={current.node}
            onChange={(node) => update({ node })}
            placeholder="node"
          />
          <TextField
            label="Java executable"
            value={current.java}
            onChange={(java) => update({ java })}
            placeholder="java"
          />
          <TextField
            label="PHP interpreter"
            value={current.php}
            onChange={(php) => update({ php })}
            placeholder="php"
          />
        </Section>
      )}
      <div className={styles.note}>
        <T>
          {
            "Choose a target under “Run on” in a run configuration. Interpreters left empty are looked up on the target's PATH. SSH configurations are managed in Tools › SSH Configurations."
          }
        </T>{" "}
        <T>
          {
            "Docker connections come from the Services tool window. Each run gets a new container, removed when it ends. Python, Node.js and PHP configurations can be debugged there; coverage and profiling stay on this machine."
          }
        </T>
        {distros.length > 0 && (
          <>
            {" "}
            <T>
              {
                "WSL targets run in the chosen distribution through wsl.exe, with the project read through /mnt. Debugging, coverage and profiling stay on this machine."
              }
            </T>
          </>
        )}
      </div>
    </div>
  );
}
