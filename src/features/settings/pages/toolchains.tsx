import { useEffect, useId, useState } from "react";
import type { ToolCheck } from "@/bindings";
import { DEFAULT_TOOLCHAIN, type ToolchainValid } from "@/platform/cmakeSettings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, Checkbox, IconButton, Input, Select, T } from "@/ui";
import { DockerConnectionSelect } from "../components/DockerConnectionSelect";
import { Row, Section } from "../components/Form";
import { useSetting } from "../components/context";
import styles from "./Workflow.module.css";
import own from "./CMake.module.css";

const TOOLS = [
  ["cmake", "CMake"],
  ["buildTool", "Build Tool"],
  ["cCompiler", "C Compiler"],
  ["cxxCompiler", "C++ Compiler"],
  ["debugger", "Debugger"],
] as const;

type ToolKey = (typeof TOOLS)[number][0];

/** A product name and a path, never translated. */
const MINGW = "MinGW";
const MINGW_EXAMPLE = String.raw`C:\msys64\ucrt64`;
const VISUAL_STUDIO = "Visual Studio";
const DOCKER = "Docker";
const DOCKER_EXAMPLE = "ubuntu:24.04";
const VS_EXAMPLE = String.raw`C:\Program Files\Microsoft Visual Studio\2022\Community`;
const VS_ARCHITECTURES = ["x64", "x86", "arm64", "x64_x86", "x64_arm64", "x86_x64", "arm64_x64"];

/** Which executable each tool of `toolchain` resolves to, with its version, refreshed as it is edited. */
function useCheck(toolchain: ToolchainValid | undefined): Partial<Record<ToolKey, ToolCheck>> | null {
  const [check, setCheck] = useState<Partial<Record<ToolKey, ToolCheck>> | null>(null);
  const key = JSON.stringify(toolchain ?? null);
  useEffect(() => {
    if (!toolchain) return;
    let live = true;
    setCheck(null);
    const timer = setTimeout(() => {
      call(commands.toolchainCheck(toolchain))
        .then((result) => live && setCheck(result))
        .catch(() => live && setCheck({}));
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `key` is the toolchain's content
  }, [key]);
  return check;
}

function CheckLine({ check }: { check: ToolCheck | undefined }) {
  if (!check) return <div className={styles.note}>…</div>;
  if (check.problem) {
    return (
      <div className={`${styles.note} ${styles.error}`}>
        {check.path ? `${tx(check.problem)}: ${check.path}` : tx(check.problem)}
      </div>
    );
  }
  return (
    <div className={styles.note}>
      {check.version ?? ""} {check.path ? `(${check.path})` : ""}
    </div>
  );
}

/** CLion's placeholder of an empty tool field: "Detected: gmake". */
function detectedName(check: ToolCheck | undefined): string | null {
  const name = check?.path?.split(/[\\/]/).pop();
  return name && !check?.problem ? tx`Detected: ${name}` : null;
}

/** Settings › Build, Execution, Deployment › Toolchains (IDE-wide, as in CLion): the first one is
 * the default; a CMake profile picks another by name. */
export function Toolchains() {
  const [saved, setToolchains] = useSetting<ToolchainValid[] | undefined>("toolchains");
  // As in CLion there is always a toolchain: until one is saved, the default System one, which
  // takes every tool from PATH (what the backend does without toolchains).
  const implicit = !saved?.length;
  const toolchains = implicit ? [DEFAULT_TOOLCHAIN] : saved;
  const [selected, setSelected] = useState(0);
  const [detecting, setDetecting] = useState(false);
  const index = Math.min(selected, Math.max(0, toolchains.length - 1));
  const current = toolchains[index];
  const check = useCheck(current);
  const id = useId();
  const update = (patch: Partial<ToolchainValid>) =>
    setToolchains(toolchains.map((t, i) => (i === index ? { ...t, ...patch } : t)));
  const names = toolchains.map((t) => t.name);
  const freeName = (base: string) => {
    let name = base;
    for (let n = 2; names.includes(name); n++) name = `${base} ${n}`;
    return name;
  };
  const add = (toolchain: ToolchainValid) => {
    setToolchains([...toolchains, { ...toolchain, name: freeName(toolchain.name) }]);
    setSelected(toolchains.length);
  };
  const move = (by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= toolchains.length) return;
    const next = [...toolchains];
    [next[index], next[to]] = [next[to]!, next[index]!];
    setToolchains(next);
    setSelected(to);
  };
  const detect = async () => {
    setDetecting(true);
    try {
      const found = (await call(commands.toolchainsDetect())) as ToolchainValid[];
      const fresh = found.filter((f) => !toolchains.some((t) => t.kind === f.kind && t.path === f.path));
      if (fresh.length) {
        setToolchains([...toolchains, ...fresh.map((f) => ({ ...DEFAULT_TOOLCHAIN, ...f }))]);
        setSelected(toolchains.length);
      }
    } finally {
      setDetecting(false);
    }
  };
  return (
    <div className={styles.toolsLayout}>
      <Section title="Toolchains">
        <div className={styles.tableBox}>
          <div className={styles.toolbar} role="toolbar" aria-label={tx("Toolchain actions")}>
            <IconButton icon="plus" title="Add" size="small" onClick={() => add({ ...DEFAULT_TOOLCHAIN })} />
            <IconButton
              icon="minus"
              title="Remove"
              size="small"
              disabled={!current || implicit}
              onClick={() => {
                setToolchains(toolchains.filter((_, i) => i !== index));
                setSelected(Math.max(0, index - 1));
              }}
            />
            <IconButton
              icon="copy"
              title="Copy"
              size="small"
              disabled={!current}
              onClick={() => current && add(current)}
            />
            <IconButton icon="arrow-up" title="Move Up" size="small" disabled={index === 0} onClick={() => move(-1)} />
            <IconButton
              icon="arrow-down"
              title="Move Down"
              size="small"
              disabled={index >= toolchains.length - 1}
              onClick={() => move(1)}
            />
          </div>
          <div className={styles.toolList} role="listbox" aria-label={tx("Toolchains")}>
            {toolchains.map((t, i) => (
              <button
                type="button"
                // oxlint-disable-next-line react/no-array-index-key -- names can repeat; position is the identity
                key={i}
                role="option"
                aria-selected={index === i}
                className={`${own.profile} ${styles.toolRow} ${index === i ? styles.toolRowSelected : ""}`}
                onClick={() => setSelected(i)}
              >
                {t.name}
                {i === 0 && (
                  <span className={own.badge}>
                    <T>default</T>
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
        <Button onClick={() => void detect()} disabled={detecting}>
          {detecting ? tx("Detecting…") : tx("Detect toolchains")}
        </Button>
        <div className={styles.note}>
          <T>The first toolchain is the default one; a CMake profile can choose another.</T>
        </div>
        {implicit && (
          <div className={styles.note}>
            <T>Not saved yet: until a toolchain is edited or added, the tools found on PATH are used.</T>
          </div>
        )}
      </Section>
      {current && (
        <Section title="Toolchain settings">
          <Row label="Name" htmlFor={`${id}-name`} className={styles.alignedRow}>
            <Input
              id={`${id}-name`}
              className={styles.wide}
              value={current.name}
              onChange={(e) => update({ name: e.target.value })}
            />
          </Row>
          <Row label="Kind" htmlFor={`${id}-kind`} className={styles.alignedRow}>
            <Select
              id={`${id}-kind`}
              className={styles.wide}
              value={current.kind}
              options={[
                { value: "system", label: tx("System") },
                { value: "mingw", label: MINGW, verbatim: true },
                { value: "visualStudio", label: VISUAL_STUDIO, verbatim: true },
                { value: "docker", label: DOCKER, verbatim: true },
              ]}
              onChange={(kind) => update({ kind })}
            />
          </Row>
          {current.kind === "docker" && (
            <>
              <Row label="Image" htmlFor={`${id}-image`} className={styles.alignedRow}>
                <Input
                  id={`${id}-image`}
                  className={styles.wide}
                  value={current.image}
                  placeholder={DOCKER_EXAMPLE}
                  onChange={(e) => update({ image: e.target.value })}
                />
              </Row>
              <Row
                label="Docker connection"
                className={styles.alignedRow}
                hint="Only daemons on this machine can mount the project."
              >
                <DockerConnectionSelect
                  value={current.dockerConnection}
                  onChange={(dockerConnection) => update({ dockerConnection })}
                />
              </Row>
              <Row
                label="Run options"
                htmlFor={`${id}-runOptions`}
                className={styles.alignedRow}
                hint="Extra `docker run` options, such as --network host or a mount."
              >
                <Input
                  id={`${id}-runOptions`}
                  className={styles.wide}
                  value={current.runOptions}
                  placeholder="--network host"
                  onChange={(e) => update({ runOptions: e.target.value })}
                />
              </Row>
              <Row label="User" className={styles.alignedRow}>
                <Checkbox
                  checked={current.imageUser}
                  onChange={(imageUser) => update({ imageUser })}
                  label="Run as the image's user, not the project folder's owner (Linux)"
                />
              </Row>
            </>
          )}
          {(current.kind === "mingw" || current.kind === "visualStudio") && (
            <Row
              label={current.kind === "mingw" ? "Toolset" : "Installation"}
              htmlFor={`${id}-path`}
              className={styles.alignedRow}
            >
              <Input
                id={`${id}-path`}
                className={styles.wide}
                value={current.path}
                placeholder={current.kind === "mingw" ? MINGW_EXAMPLE : VS_EXAMPLE}
                onChange={(e) => update({ path: e.target.value })}
              />
            </Row>
          )}
          {current.kind === "visualStudio" && (
            <Row label="Architecture" htmlFor={`${id}-arch`} className={styles.alignedRow}>
              <Input
                id={`${id}-arch`}
                className={styles.wide}
                value={current.arch}
                list={`${id}-arch-options`}
                placeholder={tx("Host architecture")}
                onChange={(e) => update({ arch: e.target.value })}
              />
              <datalist id={`${id}-arch-options`}>
                {VS_ARCHITECTURES.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </Row>
          )}
          <Row
            label="Environment file"
            htmlFor={`${id}-environmentFile`}
            className={styles.alignedRow}
            hint={current.kind === "docker" ? "Its variables are passed to the container." : undefined}
          >
            <Input
              id={`${id}-environmentFile`}
              className={styles.wide}
              value={current.environmentFile}
              placeholder={tx("None")}
              onChange={(e) => update({ environmentFile: e.target.value })}
            />
          </Row>
          {TOOLS.filter(([key]) => current.kind !== "docker" || key !== "debugger").map(([key, label]) => (
            <Row key={key} label={label} htmlFor={`${id}-${key}`} className={styles.alignedRow}>
              <div>
                <Input
                  id={`${id}-${key}`}
                  className={styles.wide}
                  value={current[key]}
                  placeholder={detectedName(check?.[key]) ?? tx("Detect")}
                  onChange={(e) => update({ [key]: e.target.value })}
                />
                {check && <CheckLine check={check[key]} />}
              </div>
            </Row>
          ))}
          <div className={styles.note}>
            {current.kind === "docker" ? (
              <T>
                Configure, build and run happen in a container of the image, with the project folder mounted at the path
                it has here. The tools are the image's own: leave a field empty to use the name it resolves.
              </T>
            ) : (
              <T>
                For MinGW, empty fields are detected from the toolset, otherwise from PATH. Visual Studio uses vcvarsall
                for its compiler, headers and libraries. Explicit compilers and build tools are passed to CMake as
                CMAKE_C_COMPILER, CMAKE_CXX_COMPILER and CMAKE_MAKE_PROGRAM. The environment file is a script (sh, or a
                batch file on Windows) whose variables CMake, the build and the programs it runs get.
              </T>
            )}
          </div>
        </Section>
      )}
    </div>
  );
}
