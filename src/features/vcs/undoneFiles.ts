/**
 * Files that Undo Commit brought back whole. Git keeps them staged, and an edit made after that
 * leaves them half staged like a file with picked hunks. Only the undo knows the difference, so it
 * is remembered, for as long as the staged copy is the one the undo left (pure).
 */
import type { FileStatus } from "@/bindings";
import { stripSlash } from "./model";

/** Absolute path → the undone commit's version, still staged (`FileStatus.stagedVersion`). */
export type UndoneFiles = ReadonlyMap<string, string>;

export const isUndone = (undone: UndoneFiles, fs: FileStatus) =>
  !!fs.stagedVersion && undone.get(stripSlash(fs.path)) === fs.stagedVersion;

/** `undone` without the files whose staged copy is gone or another one now. */
export function stillUndone(undone: UndoneFiles, status: readonly FileStatus[]): UndoneFiles {
  if (!undone.size) return undone;
  const left = new Map(status.filter((f) => isUndone(undone, f)).map((f) => [stripSlash(f.path), f.stagedVersion!]));
  return left.size === undone.size ? undone : left;
}

/**
 * Adds the files of an undone commit (`versions`, as it had them) that are staged just like that
 * and have no other change open, which the commit may have left out on purpose.
 */
export function withUndone(undone: UndoneFiles, versions: UndoneFiles, status: readonly FileStatus[]): UndoneFiles {
  const whole = status.filter((f) => !f.unstaged && isUndone(versions, f));
  return new Map([
    ...stillUndone(undone, status),
    ...whole.map((f) => [stripSlash(f.path), f.stagedVersion!] as const),
  ]);
}
