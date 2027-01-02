/** The thumbnail below the documentation of a hover whose plugin named a picture of the project. */
import { call, commands, type HoverImage } from "@/platform/ipc";
import { basename } from "@/platform/project";
import styles from "./Popups.module.css";

/** Largest thumbnail, in CSS pixels. Smaller pictures keep their size. */
const MAX_WIDTH = 320;
const MAX_HEIGHT = 200;

/**
 * The frame has the picture's size from the start, so the popup is placed once. A picture that
 * can't be read after all takes its frame with it, and `onRemoved` runs.
 */
export function hoverImage({ path, width, height }: HoverImage, onRemoved?: () => void): HTMLElement {
  const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
  const frame = document.createElement("div");
  frame.className = styles.docImage!;
  frame.style.width = `${Math.max(1, Math.round(width * scale))}px`;
  frame.style.aspectRatio = `${width} / ${height}`;
  const img = document.createElement("img");
  img.alt = basename(path);
  img.draggable = false;
  const remove = () => {
    if (!frame.isConnected) return;
    frame.remove();
    onRemoved?.();
  };
  img.addEventListener("error", remove, { once: true });
  call(commands.fsReadImage(path)).then((url) => {
    img.src = url;
    frame.append(img);
  }, remove);
  return frame;
}
