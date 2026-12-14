import type { AgentEntry, AgentImage, MobileImageRef } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { withHistoryTimeout } from "./historyPage";

type Attachment = MobileImageRef & { task: string; subagent: string | null };
const attachments = new WeakMap<AgentImage, Attachment>();

/** Keep the wire reference out of prompts, drafts and the desktop image format. */
export function bindMobileImages(
  task: string,
  subagent: string | null,
  entries: AgentEntry[],
  refs: MobileImageRef[],
  start: number,
) {
  for (const ref of refs) {
    const entry = entries[ref.entry - start];
    const image = entry && (entry.type === "user" || entry.type === "tool") && entry.images?.[ref.index];
    if (image) attachments.set(image, { ...ref, task, subagent });
  }
}

export const mobileImage = (image: AgentImage) => attachments.get(image);

// Budget in base64 characters. A single large original must not evict all the thumbnails.
const BUDGET = 12 * 1024 * 1024;
const cache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
let used = 0;

export function clearMobileImages() {
  queued.clear();
  pending.clear();
  cache.clear();
  used = 0;
}

function read(ref: Attachment, thumbnail: boolean): Promise<string> {
  const key = (thumbnail ? "thumb:" : "full:") + ref.hash;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return Promise.resolve(hit);
  }
  const flight = pending.get(key);
  if (flight) return flight;
  const { task, subagent, ...image } = ref;
  const request = withHistoryTimeout(call(commands.agentEntryImage(task, subagent, image, thumbnail)))
    .then((data) => {
      if (pending.get(key) !== request) throw new Error(tx("Server disconnected"));
      if (data.length <= BUDGET / 2) {
        cache.set(key, data);
        used += data.length;
        for (const [oldest, bytes] of cache) {
          if (used <= BUDGET && cache.size <= 128) break;
          cache.delete(oldest);
          used -= bytes.length;
        }
      }
      return data;
    })
    .finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });
  pending.set(key, request);
  return request;
}

// Limit background decodes. Scrolling past a queued image cancels its turn.
const queued = new Set<() => void>();
let active = 0;

export function loadThumbnail(ref: Attachment, done: (src: string | null) => void) {
  let cancelled = false;
  const start = () => {
    queued.delete(start);
    active++;
    void read(ref, true)
      .then(
        (data) => !cancelled && done(`data:image/png;base64,${data}`),
        () => !cancelled && done(null),
      )
      .finally(() => {
        active--;
        queued.values().next().value?.();
      });
  };
  if (active < 2) start();
  else queued.add(start);
  return () => {
    cancelled = true;
    queued.delete(start);
  };
}

export async function originalImage(image: AgentImage): Promise<AgentImage> {
  const ref = mobileImage(image);
  if (!ref) return image;
  return { ...image, data: await read(ref, false) };
}

export function originalImages(images: AgentImage[]) {
  return Promise.all(images.map(originalImage));
}
