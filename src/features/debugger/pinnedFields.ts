/** Fields pinned to the top of their object in the Variables view, by the object's type (as IDEA's Pin to Top). */
import { create } from "zustand";
import { typeSourceName } from "./memory/jumpToClass";

const PREFIX = "openidea.debugger.pinnedFields:";

/** `root`: the project the pins belong to; without one they aren't stored. */
export const usePinnedFields = create<{ root: string | null; pins: ReadonlySet<string> }>(() => ({
  root: null,
  pins: new Set(),
}));

/** Types unrelated objects share: PHP's `object`, JavaScript's `Object`, Python's `dict`. */
const SHARED_TYPE = /^(?:object|dict|array|stdClass)$/i;

/** The field's key, the same for `Order`, `*Order` and `const Order &`; `null` without a type of its own to pin it to. */
function pinKey({ ownerType, name }: FieldNode): string | null {
  const type = ownerType ? typeSourceName(ownerType) : null;
  if (!type || (!type.qualifier && SHARED_TYPE.test(type.simple))) return null;
  return JSON.stringify([type.qualifier ? `${type.qualifier}.${type.simple}` : type.simple, name]);
}

export interface FieldNode {
  name: string;
  typeName: string | null;
  /** Type of the object that holds the field; `null` for locals, watches and results. */
  ownerType: string | null;
}

/** A field of a typed object. Elements (`[0]`, `0`, `[0..99]`, `'key'`) and untyped group rows can't be pinned. */
export const canPinField = (n: FieldNode) =>
  !!n.typeName && !!n.name && !/^(?:["'[]|\d+$)/.test(n.name) && pinKey(n) != null;

export function isPinnedField(pins: ReadonlySet<string>, n: FieldNode): boolean {
  if (!pins.size) return false;
  const key = pinKey(n);
  return key != null && pins.has(key);
}

/** `list` with its pinned fields first, otherwise in its own order; the same array when none is pinned. */
export function pinnedFirst<T extends FieldNode>(list: T[], pins: ReadonlySet<string>): T[] {
  const pinned = list.filter((n) => isPinnedField(pins, n));
  return pinned.length ? [...pinned, ...list.filter((n) => !isPinnedField(pins, n))] : list;
}

export function togglePinnedField(n: FieldNode) {
  const key = pinKey(n);
  if (key == null || !canPinField(n)) return;
  const { root, pins } = usePinnedFields.getState();
  const next = new Set(pins);
  if (!next.delete(key)) next.add(key);
  usePinnedFields.setState({ pins: next });
  if (root == null) return;
  try {
    localStorage.setItem(PREFIX + root, JSON.stringify([...next]));
  } catch {
    // Storage unavailable: the pins last for this session only.
  }
}

/** The pinned fields of the project at `root`. */
export function loadPinnedFields(root: string | null) {
  let stored: unknown = null;
  try {
    stored = root == null ? null : JSON.parse(localStorage.getItem(PREFIX + root) ?? "null");
  } catch {
    // Unreadable: start without pins.
  }
  const pins = Array.isArray(stored) ? stored.filter((k): k is string => typeof k === "string") : [];
  usePinnedFields.setState({ root, pins: new Set(pins) });
}
