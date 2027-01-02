import { useEffect, useRef, useState } from "react";
import { BarButton, Icon, Menu, copyText, type MenuItem } from "@/ui";
import { useTx } from "@/platform/i18n";
import type { IosSimulator } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  bootIosSimulator,
  currentIosSimulator,
  openSimulatorApp,
  rebootIosSimulator,
  refreshIosSimulators,
  selectIosSimulator,
  shutDownIosSimulator,
  togglePinnedIosSimulator,
  useIosSimulators,
  watchIosSimulators,
  type PinnedDestination,
} from "@/workbench/iosSimulators";
import styles from "./Run.module.css";

/** Title bar: the simulator or device Xcode launches use, in projects with an Xcode project on macOS. */
export function IosSimulatorChooser() {
  const root = useProject((s) => s.project?.root);
  useEffect(() => (root ? watchIosSimulators(root) : undefined), [root]);
  const shown = useIosSimulators((s) => s.list !== null || s.error !== null);
  return shown ? <Chooser /> : null;
}

const booted = (s: IosSimulator) => !s.physical && s.state === "Booted";

function Chooser() {
  const tx = useTx();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const state = useIosSimulators();
  const { list, error, busy } = state;
  const current = currentIosSimulator(state);
  const label = current?.name ?? (error ? tx("Simulators unavailable") : tx("No simulators"));

  const pins = state.pinned;
  const pinItem = (s: IosSimulator): MenuItem => ({
    label: pins.some((p) => p.udid === s.udid) ? "Unpin" : "Pin",
    icon: "pin",
    run: () => togglePinnedIosSimulator(s),
  });

  const copyUdidItem = (s: { udid: string }): MenuItem => ({
    label: tx("Copy UDID"),
    icon: "copy",
    run: () => void copyText(s.udid),
  });

  const row = (s: IosSimulator): MenuItem => ({
    id: s.udid,
    label: `${s.name} · ${s.runtime}`,
    verbatim: true,
    checked: s.udid === current?.udid,
    hint: s.udid,
    performOnSelect: true,
    run: () => selectIosSimulator(s.udid),
    submenuIcon: "more",
    submenu: [
      ...(booted(s)
        ? [
            { label: tx("Reboot"), icon: "rerun", disabled: !!busy, run: () => void rebootIosSimulator(s) },
            { label: tx("Shut Down"), icon: "stop", disabled: !!busy, run: () => void shutDownIosSimulator(s) },
          ]
        : [
            {
              label: tx("Boot"),
              icon: "run",
              disabled: !!busy || s.state !== "Shutdown",
              run: () => void bootIosSimulator(s),
            },
          ]),
      { kind: "separator" },
      copyUdidItem(s),
      pinItem(s),
    ],
  });
  // A device's row is selectable in any state: the run explains what to do when it is not ready.
  const device = (s: IosSimulator): MenuItem => {
    const unready =
      s.state === "Unavailable"
        ? tx("Not connected")
        : s.state === "Developer Mode Off"
          ? tx("Developer Mode off")
          : null;
    return {
      id: s.udid,
      label: unready ? `${s.name} · ${s.runtime} · ${unready}` : `${s.name} · ${s.runtime}`,
      verbatim: true,
      checked: s.udid === current?.udid,
      hint: s.udid,
      performOnSelect: true,
      run: () => selectIosSimulator(s.udid),
      submenuIcon: "more",
      submenu: [copyUdidItem(s), pinItem(s)],
    };
  };
  // A pinned destination missing from the listing (a phone that is not connected) stays, so the pin isn't lost.
  const missing = (p: PinnedDestination): MenuItem => ({
    id: p.udid,
    label: `${p.name} · ${p.runtime} · ${tx("Not connected")}`,
    verbatim: true,
    hint: p.udid,
    submenuIcon: "more",
    submenu: [copyUdidItem(p), { label: "Unpin", icon: "pin", run: () => togglePinnedIosSimulator(p) }],
  });
  const listed = new Map((list ?? []).map((s) => [s.udid, s]));
  const pinnedItems = pins.map((p) => {
    const s = listed.get(p.udid);
    return s ? (s.physical ? device(s) : row(s)) : missing(p);
  });
  const isPinned = (s: IosSimulator) => pins.some((p) => p.udid === s.udid);
  const unpinned = (list ?? []).filter((s) => !isPinned(s));
  const running = unpinned.filter(booted);
  const idle = unpinned.filter((s) => !s.physical && !booted(s));
  const devices = unpinned.filter((s) => s.physical);
  const items: MenuItem[] = [
    ...(pinnedItems.length ? [{ kind: "header", label: tx("Pinned") } as const, ...pinnedItems] : []),
    ...(running.length ? [{ kind: "header", label: tx("Booted") } as const, ...running.map(row)] : []),
    ...(idle.length ? [{ kind: "header", label: tx("Available") } as const, ...idle.map(row)] : []),
    ...(devices.length ? [{ kind: "header", label: tx("Devices") } as const, ...devices.map(device)] : []),
    ...(error ? [{ label: error, verbatim: true, disabled: true }] : []),
    ...(list && !list.length ? [{ label: tx("No simulators available"), disabled: true }] : []),
    { kind: "separator" },
    { label: tx("Open Simulator"), run: () => void openSimulatorApp() },
  ];

  return (
    <>
      <BarButton
        ref={anchor}
        variant="title"
        className={styles.widgetDevice}
        data-toolbar-icon-dropdown=""
        tooltip={tx("Run Destination")}
        aria-label={tx`Run Destination: ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) void refreshIosSimulators();
          setOpen(!open);
        }}
      >
        <Icon name={error ? "warning" : "project-swift"} size={16} />
        <span className={styles.widgetName} data-toolbar-label="">
          {busy && busy === current?.udid ? `${label}…` : label}
        </span>
        <Icon name="chevron-down" size={16} className={styles.widgetChevron} />
      </BarButton>
      <Menu open={open} anchor={anchor} items={items} placement="bottom-end" onClose={() => setOpen(false)} />
    </>
  );
}
