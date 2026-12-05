import { useEffect, useRef, useState } from "react";
import { BarButton, Icon, Menu, type MenuItem } from "@/ui";
import { useTx } from "@/platform/i18n";
import type { RunConfig } from "@/platform/ipc";
import { loadDeviceProviders, providerFor, providerKey, refreshDevices, selectDevice, useDevices } from "./devices";
import styles from "./Run.module.css";

/**
 * Title bar device chooser (Rider's): shown next to the configuration chooser when a
 * plugin's device provider applies to the selected configuration.
 */
export function DeviceChooser({ config }: { config: RunConfig | undefined }) {
  const tx = useTx();
  const providers = useDevices((s) => s.providers);
  const provider = providerFor(config, providers);
  const key = provider ? providerKey(provider) : "";
  const devices = useDevices((s) => s.devices[key]);
  const selected = useDevices((s) => s.selected[key]);
  const loading = useDevices((s) => !!s.loading[key]);
  const error = useDevices((s) => s.errors[key]);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    void Promise.resolve().then(loadDeviceProviders);
  }, [config?.id]);

  // The list on first show, so a booted device is picked before the first run.
  useEffect(() => {
    if (provider && !devices && !loading) void refreshDevices(provider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!provider) return null;

  const groups = new Map<string, MenuItem[]>();
  for (const d of devices ?? []) {
    const group = d.group ?? provider.name;
    const items = groups.get(group) ?? [];
    items.push({
      label: d.detail ? `${d.name} · ${d.detail}` : d.name,
      verbatim: true,
      checked: d.id === selected?.id,
      run: () => selectDevice(provider, d),
    });
    groups.set(group, items);
  }
  const items: MenuItem[] = [...groups].flatMap(([group, list]) => [
    { kind: "header" as const, label: group, verbatim: true },
    ...list,
  ]);
  if (error) items.push({ label: error, verbatim: true, disabled: true });
  else if (devices && !devices.length) items.push({ label: "No devices found", disabled: true });
  if (items.length > 0) items.push({ kind: "separator" });
  items.push({
    label: loading ? "Refreshing…" : "Refresh Devices",
    icon: "refresh",
    disabled: loading,
    run: () => void refreshDevices(provider),
  });

  return (
    <>
      <BarButton
        ref={anchor}
        variant="title"
        className={styles.widgetChooser}
        tooltip={tx("Run Device")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) void refreshDevices(provider);
          setOpen((v) => !v);
        }}
      >
        <span className={styles.widgetName}>{selected?.name ?? tx("Select Device")}</span>
        <Icon name="chevron-down" size={14} className={styles.widgetChevron} />
      </BarButton>
      <Menu open={open} anchor={anchor} items={items} placement="bottom-start" onClose={() => setOpen(false)} />
    </>
  );
}
