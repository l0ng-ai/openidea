import type { AgentEntry, AgentImage, MobileImageRef } from "@/bindings";
import { usePhoneRecovery } from "@/phone/session";
import { call, commands, isErrorKind } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useRemote } from "@/platform/remote";
import { withHistoryTimeout } from "./historyPage";

type Attachment = MobileImageRef & { task: string; subagent: string | null };
const attachments = new WeakMap<AgentImage, Attachment>();

export type ThumbnailResult =
  | { status: "loaded"; src: string }
  | { status: "error"; retryable: boolean; error: string };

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
const THUMBNAIL_RETRY_DELAYS_MS = [1_000, 3_000] as const;
const cache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
let used = 0;

// Limit background decodes. Scrolling past a queued image cancels its turn.
const queued = new Set<() => void>();
const backoffWakers = new Set<() => void>();
const retryListeners = new Set<() => void>();
let stopRecoveryWatch: (() => void) | null = null;
let active = 0;
let epoch = 0;

function isPermanentThumbnailError(error: unknown): boolean {
  return isErrorKind(error, "notFound") || isErrorKind(error, "invalidInput") || isErrorKind(error, "permissionDenied");
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim() || tx("Unknown error");
}

function isDisconnected(): boolean {
  return (
    usePhoneRecovery.getState().current !== null ||
    useRemote.getState().lost !== null ||
    (typeof navigator !== "undefined" && navigator.onLine === false)
  );
}

function notifyRetry() {
  for (const wake of [...backoffWakers]) wake();
  for (const listener of [...retryListeners]) listener();
}

function ensureRecoveryWatch() {
  if (stopRecoveryWatch) return;
  const onOnline = () => notifyRetry();
  const onVisibility = () => {
    if (document.visibilityState === "visible" && !isDisconnected()) notifyRetry();
  };
  const offPhone = usePhoneRecovery.subscribe((state, prev) => {
    if (prev.current !== null && state.current === null) notifyRetry();
  });
  const offRemote = useRemote.subscribe((state, prev) => {
    if (prev.lost !== null && state.lost === null) notifyRetry();
  });
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  stopRecoveryWatch = () => {
    offPhone();
    offRemote();
    if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    stopRecoveryWatch = null;
  };
}

/** Subscribes to connectivity/session recovery so visible failed thumbnails can retry automatically. */
export function onThumbnailRetry(listener: () => void): () => void {
  retryListeners.add(listener);
  ensureRecoveryWatch();
  return () => {
    retryListeners.delete(listener);
    if (retryListeners.size === 0) stopRecoveryWatch?.();
  };
}

export function clearMobileImages() {
  epoch++;
  active = 0;
  queued.clear();
  backoffWakers.clear();
  pending.clear();
  cache.clear();
  used = 0;
}

export function evictThumbnail(ref: Attachment) {
  const key = "thumb:" + ref.hash;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    used = Math.max(0, used - hit.length);
  }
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

export function loadThumbnail(ref: Attachment, onResult: (result: ThumbnailResult) => void) {
  let cancelled = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;

  const clearBackoff = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (wake) {
      backoffWakers.delete(wake);
      wake = undefined;
    }
  };

  const schedule = () => {
    if (cancelled) return;
    if (active < 2) start();
    else queued.add(start);
  };

  const start = () => {
    queued.delete(start);
    if (cancelled) return;
    const runEpoch = epoch;
    active++;
    void read(ref, true)
      .then(
        (data) => {
          if (!cancelled) onResult({ status: "loaded", src: `data:image/png;base64,${data}` });
        },
        (error: unknown) => {
          if (cancelled) return;
          const retryable = !isPermanentThumbnailError(error);
          const delay = retryable ? THUMBNAIL_RETRY_DELAYS_MS[attempt] : undefined;
          if (delay !== undefined) {
            attempt++;
            const run = () => {
              clearBackoff();
              schedule();
            };
            wake = run;
            backoffWakers.add(run);
            timer = setTimeout(run, delay);
            return;
          }
          onResult({ status: "error", retryable, error: errorMessage(error) });
        },
      )
      .finally(() => {
        if (runEpoch !== epoch) return;
        active--;
        queued.values().next().value?.();
      });
  };

  schedule();
  return () => {
    cancelled = true;
    clearBackoff();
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
