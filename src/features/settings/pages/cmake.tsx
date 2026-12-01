import { useEffect, useId, useState } from "react";
import { DEFAULT_CMAKE_PROFILE, type CMakeProfileValid } from "@/platform/cmakeSettings";
import { formatArgs, parseArgs } from "@/platform/commandLine";
import { tx } from "@/platform/i18n";
import { call, commands, IpcError } from "@/platform/ipc";
import { Checkbox, IconButton, Input, T, Toggle } from "@/ui";
import { Row, Section } from "../components/Form";
import { useSetting } from "../components/context";
import { TableEditor } from "./workflowControls";
import styles from "./Workflow.module.css";
import own from "./CMake.module.css";

function ArgumentsInput({ id, value, onChange }: { id: string; value: string[]; onChange: (args: string[]) => void }) {
  const [text, setText] = useState<string>();
  return (
    <Input
      id={id}
      className={styles.wide}
      value={text ?? formatArgs(value)}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseArgs(e.target.value));
      }}
      onBlur={() => setText(undefined)}
    />
  );
}

/** The project's configure presets, each one a profile unless unchecked. */
function CMakePresets() {
  const [ignore, setIgnore] = useSetting<boolean | undefined>("cmake.ignorePresets");
  const [enabledPresets, setEnabled] = useSetting<string[] | undefined>("cmake.enabledPresets");
  const [presets, setPresets] = useState<{ names: string[] } | { error: string }>();
  useEffect(() => {
    let live = true;
    call(commands.cmakeProfiles())
      .then(({ profiles, presetsError }) => {
        if (!live) return;
        const names = profiles.flatMap((p) => (p.preset ? [p.preset.configure] : []));
        setPresets(presetsError ? { error: presetsError } : { names });
      })
      .catch((e: unknown) => {
        if (!live) return;
        // A remote server older than this app has no presets support at all: nothing to show.
        const older =
          e instanceof IpcError &&
          e.kind === "protocol" &&
          e.message === "command cmake_profiles is not available remotely";
        setPresets(older ? { names: [] } : { error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, []);
  if (!presets || ("names" in presets && presets.names.length === 0)) return null;
  const on = enabledPresets ?? [];
  return (
    <Section title="CMake presets">
      <Toggle label="Use CMakePresets.json" checked={!ignore} onChange={(use) => setIgnore(!use)} />
      {"error" in presets ? (
        <div className={`${styles.note} ${styles.error}`}>{presets.error}</div>
      ) : (
        <div role="group" aria-label={tx("CMake presets")} className={own.presets}>
          {presets.names.map((name) => (
            <Checkbox
              key={name}
              label={name}
              checked={on.includes(name)}
              disabled={ignore}
              onChange={(enable) => setEnabled(enable ? [...on, name] : on.filter((n) => n !== name))}
            />
          ))}
        </div>
      )}
      <div className={styles.note}>
        <T>Each checked configure preset becomes a profile, after the saved profiles below.</T>
      </div>
    </Section>
  );
}

export function CMakeProfiles() {
  const [saved, setProfiles] = useSetting<CMakeProfileValid[] | undefined>("cmake.profiles");
  const profiles = saved ?? [DEFAULT_CMAKE_PROFILE];
  const [selected, setSelected] = useState(0);
  const index = Math.min(selected, Math.max(0, profiles.length - 1));
  const current = profiles[index];
  const id = useId();
  const update = (patch: Partial<CMakeProfileValid>) =>
    setProfiles(profiles.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  const fields = [
    ["name", "Name"],
    ["buildType", "Build type"],
    ["generator", "Generator"],
    ["cmakeArgs", "CMake arguments"],
    ["buildDir", "Build directory"],
    ["buildArgs", "Build arguments"],
  ] as const;
  return (
    <div className={styles.toolsLayout}>
      <CMakePresets />
      <Section title="CMake profiles">
        <div className={styles.tableBox}>
          <div className={styles.toolbar} role="toolbar" aria-label={tx("CMake profile actions")}>
            <IconButton
              icon="plus"
              title="Add"
              size="small"
              onClick={() => {
                setProfiles([
                  ...profiles,
                  { ...DEFAULT_CMAKE_PROFILE, name: tx`CMake profile ${profiles.length + 1}`, env: {} },
                ]);
                setSelected(profiles.length);
              }}
            />
            <IconButton
              icon="minus"
              title="Remove"
              size="small"
              disabled={!current}
              onClick={() => {
                setProfiles(profiles.filter((_, i) => i !== index));
                setSelected(Math.max(0, index - 1));
              }}
            />
          </div>
          <div className={styles.toolList} role="listbox" aria-label={tx("CMake profiles")}>
            {profiles.map((p, i) => (
              <button
                type="button"
                // oxlint-disable-next-line react/no-array-index-key -- profile names can repeat; position is the identity
                key={i}
                role="option"
                aria-selected={index === i}
                className={`${own.profile} ${styles.toolRow} ${index === i ? styles.toolRowSelected : ""}`}
                onClick={() => setSelected(i)}
              >
                {p.name}
              </button>
            ))}
            {profiles.length === 0 && <T>No CMake profiles. Click + to add one.</T>}
          </div>
        </div>
        {saved === undefined && (
          <div className={styles.note}>
            <T>
              Not saved yet: until a profile is edited or added, the build directories already configured in the project
              (else build/) are used.
            </T>
          </div>
        )}
      </Section>
      {current && (
        <Section title="Profile settings">
          {fields.map(([key, label]) => (
            <Row key={key} label={label} htmlFor={`${id}-${key}`} className={styles.alignedRow}>
              {key === "cmakeArgs" || key === "buildArgs" ? (
                <ArgumentsInput
                  key={index}
                  id={`${id}-${key}`}
                  value={current[key]}
                  onChange={(args) => update({ [key]: args })}
                />
              ) : (
                <Input
                  id={`${id}-${key}`}
                  className={styles.wide}
                  value={current[key]}
                  list={key === "buildType" || key === "generator" ? `${id}-${key}-options` : undefined}
                  placeholder={
                    key === "buildDir"
                      ? "cmake-build-" + current.buildType.toLowerCase()
                      : key === "generator"
                        ? tx("CMake default")
                        : undefined
                  }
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
            {["Ninja", "Unix Makefiles", "Ninja Multi-Config", "Visual Studio 17 2022", "Xcode"].map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
          <Row label="Environment variables" stacked>
            <TableEditor
              rows={Object.entries(current.env).map(([name, value]) => ({ name, value }))}
              columns={[
                { key: "name", title: "Name", placeholder: "NAME" },
                { key: "value", title: "Value", placeholder: "value" },
              ]}
              onChange={(rows) => update({ env: Object.fromEntries(rows.map((r) => [r.name ?? "", r.value ?? ""])) })}
              empty="No variables"
              aria-label="Environment variables"
            />
          </Row>
          <div className={styles.note}>
            <T>
              Quote arguments containing spaces. Build arguments go to cmake --build; use -- before native build tool
              options.
            </T>
          </div>
        </Section>
      )}
    </div>
  );
}
