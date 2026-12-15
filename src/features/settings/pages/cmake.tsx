import { useEffect, useId, useState, type KeyboardEvent } from "react";
import type { CacheEntry, CMakeProfile_Serialize as ListedProfile } from "@/bindings";
import { DEFAULT_CMAKE_PROFILE, type CMakeProfileValid, type ToolchainValid } from "@/platform/cmakeSettings";
import { formatArgs, parseArgs } from "@/platform/commandLine";
import { tx } from "@/platform/i18n";
import { call, commands, IpcError } from "@/platform/ipc";
import { Checkbox, IconButton, Input, Select, T, Toggle } from "@/ui";
import { Row, Section } from "../components/Form";
import { useSetting } from "../components/context";
import { TableEditor } from "./workflowControls";
import styles from "./Workflow.module.css";
import own from "./CMake.module.css";

function ArgumentsInput({
  id,
  value,
  onChange,
  readOnly,
}: {
  id: string;
  value: string[];
  onChange: (args: string[]) => void;
  readOnly?: boolean;
}) {
  const [text, setText] = useState<string>();
  return (
    <Input
      id={id}
      className={styles.wide}
      value={text ?? formatArgs(value)}
      readOnly={readOnly}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseArgs(e.target.value));
      }}
      onBlur={() => setText(undefined)}
    />
  );
}

/** CLion's default build directory: `cmake-build-<build type>`, `cmake-build-default` without one. */
export function defaultBuildDir(buildType: string): string {
  return "cmake-build-" + (buildType ? buildType.toLowerCase() : "default");
}

/** The project's presets as profiles (read-only), and why they cannot be read, if they cannot. */
function usePresets(): { presets: ListedProfile[]; error: string | null } {
  const [state, setState] = useState<{ presets: ListedProfile[]; error: string | null }>({ presets: [], error: null });
  useEffect(() => {
    let live = true;
    call(commands.cmakeProfiles())
      .then(({ profiles, presetsError }) => {
        if (!live) return;
        const presets = (profiles as ListedProfile[]).filter((p) => p.preset);
        setState({ presets, error: presetsError });
      })
      .catch((e: unknown) => {
        if (!live) return;
        // A remote server older than this app has no presets support at all: nothing to show.
        const older =
          e instanceof IpcError &&
          e.kind === "protocol" &&
          e.message === "command cmake_profiles is not available remotely";
        setState({ presets: [], error: older ? null : e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/** `-DNAME=value` / `-DNAME:TYPE=value` among CMake options: the cache variable it sets. */
export function cacheOverride(arg: string): { name: string; value: string } | null {
  const match = /^-D([^=:]+)(?::[^=]*)?=(.*)$/s.exec(arg);
  return match ? { name: match[1]!, value: match[2]! } : null;
}

/** CMake options with `name` set to `value` (replacing an earlier -D of it), or without it (`null`). */
export function withCacheValue(args: string[], entry: Pick<CacheEntry, "name" | "kind">, value: string | null) {
  const rest = args.filter((a) => cacheOverride(a)?.name !== entry.name);
  return value === null ? rest : [...rest, `-D${entry.name}${entry.kind ? `:${entry.kind}` : ""}=${value}`];
}

/** CLion's Cache variables: the build directory's `CMakeCache.txt`, edited through CMake options. */
function CacheVariables({
  buildDir,
  cmakeArgs,
  readOnly,
  onChange,
}: {
  buildDir: string;
  cmakeArgs: string[];
  readOnly: boolean;
  onChange: (args: string[]) => void;
}) {
  const [entries, setEntries] = useState<CacheEntry[] | null>(null);
  const [advanced, setAdvanced] = useState(false);
  useEffect(() => {
    let live = true;
    call(commands.cmakeCache(buildDir))
      .then((list) => live && setEntries(list))
      .catch(() => live && setEntries([]));
    return () => {
      live = false;
    };
  }, [buildDir]);
  const overrides = new Map(
    cmakeArgs.flatMap((a) => {
      const o = cacheOverride(a);
      return o ? [[o.name, o.value] as const] : [];
    }),
  );
  if (entries === null) return null;
  // Variables set by the options but not in the cache yet are shown too (in bold, as user-defined).
  const known = new Set(entries.map((e) => e.name));
  const rows: CacheEntry[] = [
    ...entries.filter((e) => advanced || !e.advanced || overrides.has(e.name)),
    ...[...overrides.keys()]
      .filter((name) => !known.has(name))
      .map((name) => ({ name, kind: "", value: "", help: "", advanced: false })),
  ];
  return (
    <Row label="Cache variables" stacked>
      {entries.length === 0 ? (
        <div className={styles.note}>
          <T>No CMakeCache.txt yet: the variables show once the profile is configured.</T>
        </div>
      ) : (
        <Checkbox label="Show advanced" checked={advanced} onChange={setAdvanced} />
      )}
      {rows.length > 0 && (
        <table className={own.cache} aria-label={tx("Cache variables")}>
          <tbody>
            {rows.map((entry) => {
              const overridden = overrides.get(entry.name);
              const value = overridden ?? entry.value;
              const set = (next: string | null) => onChange(withCacheValue(cmakeArgs, entry, next));
              return (
                <tr key={entry.name} className={overridden === undefined ? "" : own.overridden} title={entry.help}>
                  <td className={own.cacheName}>{entry.name}</td>
                  <td>
                    {entry.kind === "BOOL" ? (
                      <Checkbox
                        aria-label={entry.name}
                        checked={/^(ON|TRUE|YES|Y|1)$/i.test(value)}
                        disabled={readOnly}
                        onChange={(on) => set(on ? "ON" : "OFF")}
                      />
                    ) : (
                      <Input
                        aria-label={entry.name}
                        className={styles.wide}
                        value={value}
                        readOnly={readOnly}
                        onChange={(e) => set(e.target.value)}
                      />
                    )}
                  </td>
                  <td>
                    {overridden !== undefined && !readOnly && (
                      <IconButton icon="undo" title="Revert" size="small" onClick={() => set(null)} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Row>
  );
}

/** A copy of `profile` the user can edit: a saved profile with the next free name. */
function copyOf(profile: CMakeProfileValid | ListedProfile, taken: string[]): CMakeProfileValid {
  let name = `${profile.name}-copy`;
  for (let n = 2; taken.includes(name); n++) name = `${profile.name}-copy${n}`;
  return {
    name,
    buildType: profile.buildType,
    generator: profile.generator,
    cmakeArgs: [...profile.cmakeArgs],
    buildDir: profile.buildDir,
    buildArgs: [...profile.buildArgs],
    env: { ...profile.env },
    enabled: true,
    toolchain: profile.toolchain,
  };
}

/** Settings › Build, Execution, Deployment › CMake, laid out as CLion's: the saved profiles and the
 * presets in one list, each enabled or not, presets read-only until copied. */
export function CMakeProfiles() {
  const [saved, setProfiles] = useSetting<CMakeProfileValid[] | undefined>("cmake.profiles");
  const [enabledPresets, setEnabledPresets] = useSetting<string[] | undefined>("cmake.enabledPresets");
  const [ignore, setIgnore] = useSetting<boolean | undefined>("cmake.ignorePresets");
  const [toolchains] = useSetting<ToolchainValid[] | undefined>("toolchains", "global");
  const { presets, error } = usePresets();
  const profiles = saved ?? [DEFAULT_CMAKE_PROFILE];
  const shownPresets = ignore ? [] : presets;
  const total = profiles.length + shownPresets.length;
  const [selected, setSelected] = useState(0);
  const index = Math.min(selected, Math.max(0, total - 1));
  const preset: ListedProfile | undefined =
    index >= profiles.length ? shownPresets[index - profiles.length] : undefined;
  const current: CMakeProfileValid | ListedProfile | undefined = preset ?? profiles[index];
  const presetName = preset?.preset?.configure;
  // Absent until the user chooses: every visible preset is enabled.
  const explicit = Array.isArray(enabledPresets) ? enabledPresets : undefined;
  const presetNames = shownPresets.flatMap((p) => (p.preset?.configure ? [p.preset.configure] : []));
  const enabledNames = explicit ?? presetNames;
  const enabled = (i: number) =>
    i < profiles.length
      ? profiles[i]!.enabled !== false
      : enabledNames.includes(shownPresets[i - profiles.length]?.preset?.configure ?? "");
  const id = useId();
  const update = (patch: Partial<CMakeProfileValid>) =>
    setProfiles(profiles.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  const names = [...profiles.map((p) => p.name), ...shownPresets.map((p) => p.name)];
  const copy = () => {
    if (!current) return;
    setProfiles([...profiles, copyOf(current, names)]);
    setSelected(profiles.length);
  };
  const move = (by: -1 | 1) => {
    const to = index + by;
    if (preset || to < 0 || to >= profiles.length) return;
    const next = [...profiles];
    [next[index], next[to]] = [next[to]!, next[index]!];
    setProfiles(next);
    setSelected(to);
  };
  const setEnabled = (value: boolean) => {
    if (presetName) {
      const next = value ? [...enabledNames, presetName] : enabledNames.filter((n) => n !== presetName);
      setEnabledPresets([...new Set(next)]);
    } else update({ enabled: value });
  };
  const onListKey = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      copy();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setSelected(Math.max(0, Math.min(total - 1, index + (e.key === "ArrowDown" ? 1 : -1))));
    }
  };
  const toolchainNames = (toolchains ?? []).map((t) => t.name);
  const toolchainOptions = [
    { value: "", label: tx("Use Default") },
    ...toolchainNames.map((name) => ({ value: name, label: name, verbatim: true })),
    ...(current?.toolchain && !toolchainNames.includes(current.toolchain)
      ? [{ value: current.toolchain, label: tx`${current.toolchain} (not found)` }]
      : []),
  ];
  const readOnly = !!preset;
  const fields = [
    ["name", "Name"],
    ["buildType", "Build type"],
    ["generator", "Generator"],
    ["cmakeArgs", "CMake options"],
    ["buildDir", "Build directory"],
    ["buildArgs", "Build options"],
  ] as const;
  return (
    <div className={styles.toolsLayout}>
      <Section title="CMake profiles">
        <div className={styles.tableBox}>
          <div className={styles.toolbar} role="toolbar" aria-label={tx("CMake profile actions")}>
            <IconButton
              icon="plus"
              title="Add"
              size="small"
              onClick={() => {
                const next = profiles.length + 1;
                setProfiles([...profiles, { ...DEFAULT_CMAKE_PROFILE, name: tx`CMake profile ${next}`, env: {} }]);
                setSelected(profiles.length);
              }}
            />
            <IconButton
              icon="minus"
              title="Remove"
              size="small"
              disabled={!current || readOnly}
              onClick={() => {
                setProfiles(profiles.filter((_, i) => i !== index));
                setSelected(Math.max(0, index - 1));
              }}
            />
            <IconButton icon="copy" title="Copy" size="small" disabled={!current} onClick={copy} />
            <IconButton
              icon="arrow-up"
              title="Move Up"
              size="small"
              disabled={readOnly || index === 0}
              onClick={() => move(-1)}
            />
            <IconButton
              icon="arrow-down"
              title="Move Down"
              size="small"
              disabled={readOnly || index >= profiles.length - 1}
              onClick={() => move(1)}
            />
          </div>
          <div
            className={styles.toolList}
            role="listbox"
            aria-label={tx("CMake profiles")}
            tabIndex={0}
            onKeyDown={onListKey}
          >
            {[...profiles, ...shownPresets].map((p, i) => (
              <button
                type="button"
                // oxlint-disable-next-line react/no-array-index-key -- profile names can repeat; position is the identity
                key={i}
                role="option"
                aria-selected={index === i}
                className={`${own.profile} ${styles.toolRow} ${index === i ? styles.toolRowSelected : ""} ${
                  enabled(i) ? "" : own.disabled
                }`}
                onClick={() => setSelected(i)}
              >
                {p.name}
                {i >= profiles.length && (
                  <span className={own.badge}>
                    <T>preset</T>
                  </span>
                )}
              </button>
            ))}
            {total === 0 && <T>No CMake profiles. Click + to add one.</T>}
          </div>
        </div>
        {saved === undefined && (
          <div className={styles.note}>
            <T>
              Not saved yet: CMake presets are used when the project has them. Otherwise the build directories already
              configured in the project (else build/) are used.
            </T>
          </div>
        )}
      </Section>
      {current && (
        <Section title="Profile settings">
          <Checkbox label="Enable profile" checked={enabled(index)} onChange={setEnabled} />
          {readOnly && (
            <div className={styles.note}>
              <T>From CMakePresets.json: read-only. Copy it (Ctrl+D) to edit a profile of your own.</T>
            </div>
          )}
          {fields.slice(0, 2).map(([key, label]) => (
            <Row key={key} label={label} htmlFor={`${id}-${key}`} className={styles.alignedRow}>
              <Input
                id={`${id}-${key}`}
                className={styles.wide}
                value={current[key]}
                readOnly={readOnly}
                list={key === "buildType" ? `${id}-buildType-options` : undefined}
                placeholder={key === "buildType" ? tx("Default") : undefined}
                onChange={(e) => update({ [key]: e.target.value })}
              />
            </Row>
          ))}
          <Row label="Toolchain" htmlFor={`${id}-toolchain`} className={styles.alignedRow}>
            <Select
              id={`${id}-toolchain`}
              className={styles.wide}
              value={current.toolchain}
              options={toolchainOptions}
              disabled={readOnly}
              onChange={(toolchain) => update({ toolchain })}
            />
          </Row>
          {fields.slice(2).map(([key, label]) => (
            <Row key={key} label={label} htmlFor={`${id}-${key}`} className={styles.alignedRow}>
              {key === "cmakeArgs" || key === "buildArgs" ? (
                <ArgumentsInput
                  key={`${index}-${key}`}
                  id={`${id}-${key}`}
                  value={current[key]}
                  readOnly={readOnly}
                  onChange={(args) => update({ [key]: args })}
                />
              ) : (
                <Input
                  id={`${id}-${key}`}
                  className={styles.wide}
                  value={current[key]}
                  readOnly={readOnly}
                  list={key === "generator" ? `${id}-generator-options` : undefined}
                  placeholder={key === "buildDir" ? defaultBuildDir(current.buildType) : tx("Let CMake decide")}
                  onChange={(e) => update({ [key]: e.target.value })}
                />
              )}
            </Row>
          ))}
          <datalist id={`${id}-buildType-options`}>
            {["Debug", "Release", "RelWithDebInfo", "MinSizeRel"].map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
          <datalist id={`${id}-generator-options`}>
            {["Ninja", "Unix Makefiles", "MinGW Makefiles", "Ninja Multi-Config", "Visual Studio 17 2022", "Xcode"].map(
              (v) => (
                <option key={v} value={v} />
              ),
            )}
          </datalist>
          <CacheVariables
            key={index}
            buildDir={current.buildDir || defaultBuildDir(current.buildType)}
            cmakeArgs={current.cmakeArgs}
            readOnly={readOnly}
            onChange={(cmakeArgs) => update({ cmakeArgs })}
          />
          <Row label="Environment" stacked>
            <TableEditor
              rows={Object.entries(current.env).map(([name, value]) => ({ name, value }))}
              columns={[
                { key: "name", title: "Name", placeholder: "NAME" },
                { key: "value", title: "Value", placeholder: "value" },
              ]}
              onChange={(rows) =>
                readOnly || update({ env: Object.fromEntries(rows.map((r) => [r.name ?? "", r.value ?? ""])) })
              }
              empty="No variables"
              aria-label="Environment variables"
            />
          </Row>
          <div className={styles.note}>
            <T>
              Quote arguments containing spaces. Build options go to cmake --build; use -- before native build tool
              options.
            </T>
          </div>
        </Section>
      )}
      {(presets.length > 0 || error) && (
        <Section title="CMake presets">
          <Toggle label="Use CMakePresets.json" checked={!ignore} onChange={(use) => setIgnore(!use)} />
          {error && <div className={`${styles.note} ${styles.error}`}>{error}</div>}
          <div className={styles.note}>
            <T>Presets are enabled until you clear Enable profile.</T>
          </div>
        </Section>
      )}
    </div>
  );
}
