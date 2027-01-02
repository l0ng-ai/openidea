import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { UnrealTargets } from "@/bindings";
import { BarButton, Icon, Menu, type MenuItem } from "@/ui";
import { executeAction, executeActionFrom } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRun } from "./store";
import styles from "./Run.module.css";

/** One part of what an Unreal Engine project builds. */
export interface UnrealChoice {
  key: "target" | "configuration" | "platform";
  value: string;
}

interface TargetChooserState {
  open: boolean;
  /** `null` outside a project with C++ code and an engine. */
  info: UnrealTargets | null;
  /** UnrealBuildTool is listing the targets. */
  loading: boolean;
  problem: string | null;
}

const CLOSED: TargetChooserState = { open: false, info: null, loading: false, problem: null };
export const useUnrealTargets = create<TargetChooserState>(() => CLOSED);

const HOST_PLATFORM = "Win64";
let latest = 0;

/** Reads the targets; `query` also asks UnrealBuildTool, which knows their types and the platforms. */
async function load(query: boolean): Promise<void> {
  const request = ++latest;
  if (query) useUnrealTargets.setState({ loading: true, problem: null });
  try {
    const info = await call(commands.unrealTargets(query));
    if (request === latest) useUnrealTargets.setState({ info, loading: false });
  } catch (e) {
    if (request !== latest) return;
    useUnrealTargets.setState({ loading: false, problem: query ? (e instanceof Error ? e.message : String(e)) : null });
  }
}

/** Opens (or closes) the menu; never opens without a target to choose. */
export async function toggleUnrealTargets(): Promise<void> {
  const { open, info } = useUnrealTargets.getState();
  useUnrealTargets.setState({ open: !open && !!info });
  if (!open && info) await load(true);
}

let saving: Promise<unknown> = Promise.resolve();

/** Builds and runs `value` from now on; the other parts of the choice stay. */
export function selectUnrealTarget({ key, value }: UnrealChoice): Promise<void> {
  useUnrealTargets.setState({ open: false });
  const project = useProject.getState().project;
  const save = saving.then(async () => {
    // A choice belongs to the project it was made in.
    if (!project || useProject.getState().project !== project) return;
    const settings = await call(commands.settingsSet("project", `unreal.${key}`, JSON.stringify(value)));
    if (useProject.getState().project === project) useProject.setState({ settings });
  });
  saving = save.catch(() => undefined);
  return save;
}

/** Title bar: the target, configuration and platform of an Unreal Engine project with C++ code. */
export function UnrealTargetChooser() {
  const root = useProject((s) => (s.project?.unreal ? s.project.root : null));
  const unreal = useProject((s) => s.settings?.unreal);
  // Detected again when a `.Target.cs` changes.
  const configs = useRun((s) => s.configs);
  useEffect(() => {
    if (!root) {
      latest++;
      useUnrealTargets.setState(CLOSED);
      return;
    }
    void load(false);
  }, [root, unreal, configs]);
  const info = useUnrealTargets((s) => s.info);
  return root && info ? <Chooser info={info} /> : null;
}

function Chooser({ info }: { info: UnrealTargets }) {
  const tx = useTx();
  const anchor = useRef<HTMLButtonElement>(null);
  const { open, loading, problem } = useUnrealTargets();
  const platforms = info.targets.find((t) => t.name === info.target)?.platforms ?? [];
  const configurations = platforms.find((p) => p.name === info.platform)?.configurations ?? [info.configuration];
  const built = ["", info.configuration, ...(info.platform === HOST_PLATFORM ? [] : [info.platform])].join(" · ");
  const label = info.target + built;
  const item = (key: UnrealChoice["key"], value: string): MenuItem => ({
    id: `${key}:${value}`,
    label: value,
    verbatim: true,
    checked: info[key] === value,
    run: () => void executeAction("run.unrealSelectTarget", { key, value }),
  });
  const items: MenuItem[] = [
    { kind: "header", label: tx("Target") },
    ...info.targets.map((t) => item("target", t.name)),
    { kind: "separator" },
    { kind: "header", label: tx("Configuration") },
    ...configurations.map((c) => item("configuration", c)),
    { kind: "separator" },
    { kind: "header", label: tx("Platform") },
    ...platforms.map((p) => item("platform", p.name)),
    ...(loading ? [{ label: tx("Loading…"), disabled: true }] : []),
    ...(problem ? [{ label: problem, verbatim: true, disabled: true }] : []),
  ];
  return (
    <>
      <BarButton
        ref={anchor}
        variant="title"
        className={styles.widgetChooser}
        data-toolbar-icon-dropdown=""
        tooltip={tx("Unreal Target")}
        aria-label={tx`Unreal target: ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => void executeActionFrom("toolbar", "run.unrealChooseTarget")}
      >
        <Icon name="build-project" size={16} />
        <span className={styles.widgetSplitName} data-toolbar-label="">
          <span className={styles.widgetName}>{info.target}</span>
          <span>{built}</span>
        </span>
        <Icon name="chevron-down" size={16} className={styles.widgetChevron} />
      </BarButton>
      <Menu
        open={open}
        anchor={anchor}
        items={items}
        placement="bottom-end"
        onClose={() => useUnrealTargets.setState({ open: false })}
      />
    </>
  );
}
