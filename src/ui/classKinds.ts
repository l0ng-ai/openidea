/**
 * Declared types of JVM class files under External Libraries: one bounded IPC
 * batch, a shared cache, and a hook for Project view rows. The backend reads
 * `access_flags` from the class bytes, so no document or language server is
 * needed and the icon is correct as soon as the folder is listed.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { call, commands, isTauri, type ClassKind } from "@/platform/ipc";

const CLASS = /\.class$/i;
const BATCH = 64;
const MAX_CACHE = 4096;

const pending = new Set<string>();
const visible = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let epoch = 0;

type State = { kinds: ReadonlyMap<string, ClassKind | null> };
const cache = create<State>(() => ({ kinds: new Map() }));

function enqueue(path: string) {
  if (!CLASS.test(path) || !isTauri() || cache.getState().kinds.has(path)) return;
  pending.add(path);
  if (!running && !timer)
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, 0);
}

async function flush() {
  if (running) return;
  const batch = [...pending].filter((p) => visible.has(p)).slice(0, BATCH);
  pending.clear();
  if (!batch.length) return;
  running = true;
  const gen = epoch;
  let ok = false;
  try {
    const kinds = await call(commands.jvmClassKinds(batch));
    if (gen !== epoch) return;
    const next = new Map(cache.getState().kinds);
    for (let i = 0; i < batch.length; i++) next.set(batch[i]!, kinds[i] ?? null);
    while (next.size > MAX_CACHE) next.delete(next.keys().next().value!);
    cache.setState({ kinds: next });
    ok = true;
  } catch {
    // Keep the default icon for files whose bytes can't be read.
  } finally {
    running = false;
    if (ok) for (const path of visible.keys()) if (!cache.getState().kinds.has(path)) enqueue(path);
  }
}

/** React hook returning the cached type of `path` (null until loaded). */
export function useClassKind(path: string): ClassKind | null {
  useEffect(() => {
    if (!path) return;
    visible.set(path, (visible.get(path) ?? 0) + 1);
    enqueue(path);
    return () => {
      const n = (visible.get(path) ?? 1) - 1;
      if (n) visible.set(path, n);
      else visible.delete(path);
    };
  }, [path]);
  return cache((s) => s.kinds.get(path) ?? null);
}

/** Tests: force a result for `path` without IPC. */
export function seedClassKinds(entries: ReadonlyArray<readonly [string, ClassKind]>): () => void {
  const next = new Map(cache.getState().kinds);
  for (const [path, kind] of entries) next.set(path, kind);
  cache.setState({ kinds: next });
  return () => {
    const revert = new Map(cache.getState().kinds);
    for (const [path] of entries) revert.delete(path);
    cache.setState({ kinds: revert });
  };
}

export function resetClassKinds() {
  epoch++;
  pending.clear();
  cache.setState({ kinds: new Map() });
}
