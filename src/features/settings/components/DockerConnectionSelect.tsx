/** Picks one of the Services tool window's Docker connections (the app-wide `docker.json`). */
import { useEffect, useState } from "react";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type DockerConnection } from "@/platform/ipc";
import type { SelectOption } from "@/ui";
import { Select } from "./Form";

/** The connections and whether they are read: outside the app there are none to wait for. */
export function useDockerConnections(): { connections: DockerConnection[]; loaded: boolean } {
  const [connections, setConnections] = useState<DockerConnection[]>([]);
  const [loaded, setLoaded] = useState(!isTauri());
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    call(commands.dockerSettings()).then(
      (s) => {
        if (!live) return;
        setConnections(s.connections ?? []);
        setLoaded(true);
      },
      () => live && setLoaded(true),
    );
    return () => {
      live = false;
    };
  }, []);
  return { connections, loaded };
}

export function DockerConnectionSelect({
  value,
  onChange,
  "aria-label": ariaLabel = "Docker connection",
}: {
  value: string;
  onChange: (id: string) => void;
  "aria-label"?: string;
}) {
  const { connections, loaded } = useDockerConnections();
  const options: SelectOption[] = [
    { value: "", label: "Docker CLI default" },
    ...connections.map((c) => ({ value: c.id, verbatim: true, label: c.name })),
  ];
  // A connection deleted in the Services tool window stays visible, so the field can be fixed.
  if (loaded && value && !connections.some((c) => c.id === value))
    options.push({ value, label: tx`${value} (missing)` });
  return <Select value={value} options={options} onChange={onChange} aria-label={ariaLabel} />;
}
