/** Create Network… / Create Volume… in the Services tree: asks for the name and selects the new node. */
import { useRef, useState } from "react";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { Dialog, Input, T } from "@/ui";
import { openServicesDialog } from "./dialogStack";
import { connectionKey, groupChildren, treeKey, type GroupKind } from "./model";
import { connectionState, createObject, refresh, useServices } from "./store";
import styles from "./Services.module.css";

type Creatable = "network" | "volume";

const GROUP = { network: "networks", volume: "volumes" } as const satisfies Record<Creatable, GroupKind>;

/** Why `name` can't be used, or null. */
export function objectNameError(object: Creatable, name: string, taken: ReadonlySet<string>): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name))
    return tx("Use at least two letters, digits, '_', '.' or '-', starting with a letter or digit.");
  if (!taken.has(name)) return null;
  return object === "network"
    ? tx`A network named '${name}' already exists.`
    : tx`A volume named '${name}' already exists.`;
}

export function openCreateObjectDialog(conn: string, object: Creatable) {
  openServicesDialog((close) => <CreateObjectDialog conn={conn} object={object} onDone={close} />);
}

async function selectCreated(conn: string, object: Creatable, name: string) {
  const find = () => {
    const snapshot = connectionState(conn).snapshot;
    return (
      snapshot &&
      groupChildren(snapshot, GROUP[object]).find(
        (n) => (n.kind === "network" && n.network.name === name) || (n.kind === "volume" && n.volume.name === name),
      )
    );
  };
  await refresh(conn);
  // That refresh may have been one already running, from before the object existed.
  if (!find()) await refresh(conn);
  const node = find();
  if (!node) return;
  const group = GROUP[object];
  await executeAction("services.selectItem", {
    key: treeKey(conn, node),
    expandKeys: [connectionKey(conn), treeKey(conn, { kind: "group", key: `group:${group}`, group, count: 0 })],
    focus: true,
  });
}

function CreateObjectDialog({ conn, object, onDone }: { conn: string; object: Creatable; onDone: () => void }) {
  const existing = useServices((s) => connectionState(conn, s).snapshot?.[GROUP[object]]);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const cancelled = useRef(false);
  const trimmed = name.trim();
  const error = objectNameError(object, trimmed, new Set(existing?.map((o) => o.name)));
  // Not before anything is typed, nor for the object being created once the tree lists it.
  const shownError = trimmed && !creating ? error : null;
  const submit = async () => {
    if (error || creating) return;
    setCreating(true);
    if (!(await createObject(conn, object, trimmed))) return setCreating(false);
    if (cancelled.current) return;
    onDone();
    await selectCreated(conn, object, trimmed);
  };
  return (
    <Dialog
      open
      title={object === "network" ? "Create Network" : "Create Volume"}
      onClose={() => {
        cancelled.current = true;
        onDone();
      }}
      width={420}
      buttons={[
        { label: "Create", role: "default", disabled: !!error || creating, onClick: () => void submit() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <label className={styles.fieldLabel} htmlFor="docker-object-name">
          <T>{object === "network" ? "Network name" : "Volume name"}</T>
        </label>
        <Input
          id="docker-object-name"
          data-autofocus
          mono
          value={name}
          invalid={!!shownError}
          aria-describedby={shownError ? "docker-object-error" : undefined}
          onChange={(e) => setName(e.target.value)}
        />
        {shownError && (
          <span id="docker-object-error" className={styles.stderr} role="alert">
            {shownError}
          </span>
        )}
      </div>
    </Dialog>
  );
}
