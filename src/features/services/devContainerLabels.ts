/** What a dev container's Docker labels say. */
import type { DockerContainer } from "@/platform/ipc";

/** Local workspace folder from a dev container's standard Docker labels, if present. */
export function devContainerFolderOf(container: DockerContainer): string | null {
  const labels = container.labels;
  if (!labels) return null;
  const raw = labels["devcontainer.local_folder"] ?? labels["vsch.local.folder"] ?? "";
  return raw.trim() || null;
}

/** Explicit `devcontainer.json` path label, if set on the container. */
export function devContainerConfigOf(container: DockerContainer): string {
  return container.labels?.["devcontainer.config_file"]?.trim() ?? "";
}
