/** Create Container… on a Docker image: asks for the container's options and starts it as a Docker Image run. */
import { Fragment, useState } from "react";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import type { DockerImage } from "@/platform/ipc";
import { Dialog, Input, T } from "@/ui";
import { openServicesDialog } from "./dialogStack";
import { imageRef, imageRemovalRef, isUntaggedImage } from "./model";
import { containerName, dockerImageType, typedConfig } from "./runTypes";
import { connectionState, newId, useServices } from "./store";
import styles from "./Services.module.css";

const OPTIONS = [
  { key: "ports", label: "Bind ports", placeholder: "8080:80, 5005:5005" },
  { key: "volumes", label: "Bind mounts", placeholder: "./data:/data; cache:/root/.cache" },
  { key: "containerEnv", label: "Container environment", placeholder: "KEY=value; OTHER=value" },
  { key: "command", label: "Command", placeholder: "The image's default" },
  { key: "runOptions", label: "Run options", placeholder: "e.g. --rm --network host" },
] as const;

/** The name a Docker Image run derives from the image, numbered when a container already has it. */
export function freeContainerName(image: DockerImage, taken: ReadonlySet<string>): string {
  const base = containerName({}, isUntaggedImage(image) ? "" : imageRef(image));
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

/** Why `name` can't be used, or null. */
export function containerNameError(name: string, taken: ReadonlySet<string>): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name))
    return tx("Use at least two letters, digits, '_', '.' or '-', starting with a letter or digit.");
  return taken.has(name) ? tx`A container named '${name}' already exists.` : null;
}

interface Entered {
  name: string;
  options: Record<string, string>;
}

/** `failed`: what was entered for a container that did not start. */
export function openCreateContainerDialog(conn: string, image: DockerImage, failed?: Entered) {
  openServicesDialog((close) => <CreateContainerDialog conn={conn} image={image} failed={failed} onDone={close} />);
}

function CreateContainerDialog({
  conn,
  image,
  failed,
  onDone,
}: {
  conn: string;
  image: DockerImage;
  failed?: Entered;
  onDone: () => void;
}) {
  const containers = useServices((s) => connectionState(conn, s).snapshot?.containers);
  const taken = new Set(containers?.map((c) => c.name));
  const [name, setName] = useState(() => failed?.name ?? freeContainerName(image, taken));
  const [options, setOptions] = useState(failed?.options ?? {});
  const error = containerNameError(name.trim(), taken);
  const submit = () => {
    if (error) return;
    const params = {
      ...dockerImageType.defaults,
      connection: conn,
      // The id for an image without a tag: its repository alone would mean `:latest`.
      image: imageRemovalRef(image),
      containerName: name.trim(),
      // Creating must not delete a container the tree doesn't show yet.
      keepExisting: "true",
      ...options,
    };
    const config = typedConfig(dockerImageType, newId("docker-image-"), name.trim(), params);
    onDone();
    const onExit = (code: number | null, stopped: boolean) => {
      if (code !== 0 && !stopped) openCreateContainerDialog(conn, image, { name: name.trim(), options });
    };
    // Runs once, without becoming a configuration: running that again would mean another container.
    // Not on the default run target, whose daemon may be another one than this connection's.
    void executeAction("run.runConfig", { config: { ...config, target: "" }, onExit });
  };
  return (
    <Dialog
      open
      title="Create Container"
      onClose={onDone}
      width={480}
      buttons={[
        { label: "Run", role: "default", disabled: !!error, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        {failed && (
          <span className={styles.stderr}>
            <T>The container did not start: see the Run tool window. Docker may have kept it under its name.</T>
          </span>
        )}
        <span className={styles.fieldLabel}>
          <T>Image</T>
        </span>
        <span className={styles.mono}>{imageRef(image)}</span>
        <label className={styles.fieldLabel} htmlFor="docker-create-name">
          <T>Container name</T>
        </label>
        <Input
          id="docker-create-name"
          data-autofocus
          mono
          value={name}
          invalid={!!error}
          aria-describedby={error ? "docker-create-error" : undefined}
          onChange={(e) => setName(e.target.value)}
        />
        {error && (
          <span id="docker-create-error" className={styles.stderr} role="alert">
            {error}
          </span>
        )}
        {OPTIONS.map((o) => (
          <Fragment key={o.key}>
            <label className={styles.fieldLabel} htmlFor={`docker-create-${o.key}`}>
              <T>{o.label}</T>
            </label>
            <Input
              id={`docker-create-${o.key}`}
              mono
              value={options[o.key] ?? ""}
              placeholder={o.placeholder}
              onChange={(e) => setOptions({ ...options, [o.key]: e.target.value })}
            />
          </Fragment>
        ))}
      </div>
    </Dialog>
  );
}
