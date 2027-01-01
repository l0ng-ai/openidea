import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { AndroidModule } from "@/bindings";
import { BarButton, Icon, Menu, type MenuItem } from "@/ui";
import { executeAction, executeActionFrom } from "@/platform/actions";
import {
  chooseVariant,
  initAndroidModules,
  mainAndroidModule,
  saveBuildVariants,
  useAndroidModules,
} from "@/platform/android";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import styles from "./Run.module.css";

export const useAndroidVariantMenu = create<{ open: boolean }>(() => ({ open: false }));

/** Opens (or closes) the menu; never opens without a module to choose for. */
export function toggleAndroidVariants(): void {
  const any = !!mainAndroidModule(useAndroidModules.getState().modules);
  useAndroidVariantMenu.setState((s) => ({ open: any && !s.open }));
}

let saving: Promise<unknown> = Promise.resolve();

/**
 * Uses `variant` for the module at Gradle path `module`, or for every module having it when `module` is null.
 * Choices save one after another, each from the map the one before saved, so none drops another.
 */
export function selectAndroidVariant(module: string | null, variant: string): Promise<void> {
  useAndroidVariantMenu.setState({ open: false });
  const project = useProject.getState().project;
  const save = saving.then(() => {
    // A choice belongs to the project it was made in.
    if (useProject.getState().project !== project) return;
    const modules = useAndroidModules.getState().modules.filter((m) => module === null || m.path === module);
    const current = useProject.getState().settings?.languages?.android?.buildVariants ?? {};
    return saveBuildVariants(chooseVariant(current, modules, variant));
  });
  saving = save.catch(() => undefined);
  return save;
}

/** Variant names of `modules` in first-seen order. */
function allVariants(modules: readonly AndroidModule[]): string[] {
  return [...new Set(modules.flatMap((m) => m.variants.map((v) => v.name)))];
}

function variantItems(module: AndroidModule): MenuItem[] {
  return module.variants.map((v) => ({
    id: `variant:${module.path}:${v.name}`,
    label: v.name,
    verbatim: true,
    checked: v.name === module.selected,
    run: () => void executeAction("run.androidSelectVariant", { module: module.path, variant: v.name }),
  }));
}

/** Title bar: Android Studio's Build Variants, in projects whose Gradle sync reported Android modules. */
export function AndroidVariantChooser() {
  useEffect(() => initAndroidModules(), []);
  const modules = useAndroidModules((s) => s.modules);
  const main = mainAndroidModule(modules);
  return main?.selected ? <Chooser modules={modules} main={main} /> : null;
}

function Chooser({ modules, main }: { modules: AndroidModule[]; main: AndroidModule }) {
  const tx = useTx();
  const anchor = useRef<HTMLButtonElement>(null);
  const open = useAndroidVariantMenu((s) => s.open);
  const variant = main.selected;
  const withVariants = modules.filter((m) => m.variants.length > 0);
  const items: MenuItem[] =
    withVariants.length === 1
      ? [{ kind: "header", label: tx("Build Variant") }, ...variantItems(withVariants[0]!)]
      : [
          { kind: "header", label: tx("Build Variant") },
          ...withVariants.map((m): MenuItem => ({
            id: `module:${m.path}`,
            label: `${m.path} (${m.selected})`,
            verbatim: true,
            submenu: variantItems(m),
          })),
          { kind: "separator" },
          {
            id: "all-modules",
            label: tx("All Modules"),
            submenu: allVariants(withVariants).map((name) => ({
              id: `all:${name}`,
              label: name,
              verbatim: true,
              checked: withVariants.every((m) => m.selected === name || !m.variants.some((v) => v.name === name)),
              run: () => void executeAction("run.androidSelectVariant", { module: null, variant: name }),
            })),
          },
        ];
  items.push({ kind: "separator" }, { kind: "action", action: "run.androidSdkSettings" });
  return (
    <>
      <BarButton
        ref={anchor}
        variant="title"
        className={styles.widgetDevice}
        data-toolbar-icon-dropdown=""
        tooltip={tx("Build Variant")}
        aria-label={tx`Build variant: ${variant}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => void executeActionFrom("toolbar", "run.androidChooseVariant")}
      >
        <Icon name="project-android" size={16} />
        <span className={styles.widgetName} data-toolbar-label="">
          {variant}
        </span>
        <Icon name="chevron-down" size={16} className={styles.widgetChevron} />
      </BarButton>
      <Menu
        open={open}
        anchor={anchor}
        items={items}
        placement="bottom-end"
        onClose={() => useAndroidVariantMenu.setState({ open: false })}
      />
    </>
  );
}
