import { useRef } from "react";
import { create } from "zustand";
import type { CMakeProfile_Serialize as CMakeProfile } from "@/bindings";
import { BarButton, Icon, Menu, type MenuItem } from "@/ui";
import { executeAction, executeActionFrom } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRun } from "./store";
import styles from "./Run.module.css";

interface ProfileChooserState {
  open: boolean;
  /** The enabled profiles, loaded when the menu opens (saved ones, then presets). */
  profiles: CMakeProfile[] | null;
  problem: string | null;
}

export const useCMakeProfiles = create<ProfileChooserState>(() => ({ open: false, profiles: null, problem: null }));

/** The profile the detected CMake configurations come from (only the active one is detected). */
export function activeCMakeProfile(configs: { params?: Record<string, string> | null }[]): string | null {
  return configs.find((c) => c.params?.cmakeProfile)?.params?.cmakeProfile ?? null;
}

/** Opens (or closes) the menu, listing the enabled profiles afresh. */
export async function toggleCMakeProfiles(): Promise<void> {
  const open = !useCMakeProfiles.getState().open;
  useCMakeProfiles.setState({ open });
  if (!open) return;
  try {
    const { profiles } = await call(commands.cmakeProfiles());
    useCMakeProfiles.setState({
      profiles: (profiles as CMakeProfile[]).filter((p) => p.enabled !== false),
      problem: null,
    });
  } catch (e) {
    useCMakeProfiles.setState({ profiles: [], problem: e instanceof Error ? e.message : String(e) });
  }
}

/** Makes `name` the active profile: the configurations are detected again from it. */
export async function selectCMakeProfile(name: string): Promise<void> {
  const project = useProject.getState().project;
  useCMakeProfiles.setState({ open: false });
  if (!project) return;
  const settings = await call(commands.settingsSet("project", "cmake.activeProfile", JSON.stringify(name)));
  if (useProject.getState().project === project) useProject.setState({ settings });
}

/** Title bar: CLion's CMake profile switcher, in projects whose configurations come from a profile. */
export function CMakeProfileChooser() {
  const active = useRun((s) => activeCMakeProfile(s.configs));
  return active ? <Chooser active={active} /> : null;
}

function Chooser({ active }: { active: string }) {
  const tx = useTx();
  const anchor = useRef<HTMLButtonElement>(null);
  const { open, profiles, problem } = useCMakeProfiles();
  const items: MenuItem[] = [
    { kind: "header", label: tx("CMake Profile") },
    ...(profiles ?? []).map((p): MenuItem => ({
      id: `profile:${p.name}`,
      label: p.name,
      verbatim: true,
      checked: p.name === active,
      run: () => void executeAction("run.cmakeSelectProfile", p.name),
    })),
    ...(profiles === null ? [{ label: tx("Loading…"), disabled: true }] : []),
    ...(problem ? [{ label: problem, verbatim: true, disabled: true }] : []),
    { kind: "separator" },
    { kind: "action", action: "run.cmakeReload" },
    { kind: "action", action: "run.cmakeResetCache" },
    { kind: "action", action: "run.cmakeSettings" },
  ];
  return (
    <>
      <BarButton
        ref={anchor}
        variant="title"
        className={styles.widgetDevice}
        data-toolbar-icon-dropdown=""
        tooltip={tx("CMake Profile")}
        aria-label={tx`CMake profile: ${active}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => void executeActionFrom("toolbar", "run.cmakeChooseProfile")}
      >
        <Icon name="settings" size={16} />
        <span className={styles.widgetName} data-toolbar-label="">
          {active}
        </span>
        <Icon name="chevron-down" size={16} className={styles.widgetChevron} />
      </BarButton>
      <Menu
        open={open}
        anchor={anchor}
        items={items}
        placement="bottom-end"
        onClose={() => useCMakeProfiles.setState({ open: false })}
      />
    </>
  );
}
