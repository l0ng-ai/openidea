/**
 * Built-in inspection for duplicate `<dependency>` declarations in Maven POM files (#10820).
 *
 * Follows Maven's `Dependency.getManagementKey()` (`groupId:artifactId:type[:classifier]`,
 * with `type` defaulting to `jar`) and scopes checks to each `<dependencies>` block at valid
 * Maven POM schema paths so `<dependencyManagement>`, separate `<profile>` blocks, and
 * `<plugin>` blocks never false-positive against each other.
 */
import { Compartment, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { Diagnostic } from "@/bindings";
import {
  intentionProviders,
  intentionsChanged,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { isMavenPom } from "@/platform/buildFiles";
import { tx } from "@/platform/i18n";
import {
  inspectionProfile,
  MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
  MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { mavenPomAtPath } from "./model";
import { useBuild } from "./store";

/** Large files are not scanned on each edit. */
const MAX_LENGTH = 2_000_000;
const DELAY_MS = 200;
const MAX_PROP_DEPTH = 8;
const MAX_PROP_STEPS = 64;
const MAX_RESOLVED_LENGTH = 1024;
const MAX_OTHER_LINES = 5;
/** Deepest tracked POM element path (`project/profiles/profile/build/pluginManagement/plugins/plugin/dependencies/dependency/groupId`). */
const MAX_TRACKED_DEPTH = 10;

const DEPENDENCY_CONTAINER_PATHS = new Set([
  "project/dependencies",
  "project/dependencyManagement/dependencies",
  "project/profiles/profile/dependencies",
  "project/profiles/profile/dependencyManagement/dependencies",
  "project/build/plugins/plugin/dependencies",
  "project/build/pluginManagement/plugins/plugin/dependencies",
  "project/profiles/profile/build/plugins/plugin/dependencies",
  "project/profiles/profile/build/pluginManagement/plugins/plugin/dependencies",
]);

const ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g;
const PROP_REF_RE = /\$\{([^{}\s]+)\}/g;
const ALTERNATE_POM_RE = /(?:^|[\\/])pom-[^\\/]+\.xml$/i;

export interface DuplicateDependency {
  /** Opening `<dependency>` tag range (underlined by the diagnostic). */
  openFrom: number;
  openTo: number;
  /** Full `<dependency>...</dependency>` element range (deleted by the quick fix). */
  from: number;
  to: number;
  /** False if `<dependency>` was not closed by `</dependency>` (quick fix stays disabled). */
  closed: boolean;
  /** Human-readable coordinate (`groupId:artifactId[:type][:classifier]`). */
  coordinate: string;
  /** Up to {@link MAX_OTHER_LINES} 1-based line numbers of other duplicate declarations in the same block. */
  otherLines: number[];
  /** Number of additional distinct line numbers omitted beyond {@link otherLines}. */
  extraOtherLines: number;
}

interface RawDependency {
  scopeId: number;
  profileId: number | null;
  openFrom: number;
  openTo: number;
  from: number;
  to: number;
  closed: boolean;
  groupId: string | null;
  artifactId: string | null;
  type: string | null;
  classifier: string | null;
}

interface StackEntry {
  rawName: string;
  localName: string;
  prefix: string;
  openFrom: number;
  openTo: number;
  path: string;
  /** True when the element belongs to the Maven POM namespace (same prefix as `<project>`, or unprefixed). */
  inPomNs: boolean;
  /** Assigned when this element is a tracked `<dependencies>` container. */
  scopeId: number | null;
  /** Assigned when this element is a `/project/profiles/profile` element. */
  profileId: number | null;
  /** Populated when this element is a direct `<dependency>` child of a tracked `<dependencies>` container. */
  dep: RawDependency | null;
  /** Accumulated leaf text for coordinate / property elements we care about. */
  collectText: boolean;
  text: string;
}

function isXmlWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isXmlNameStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x3a || code >= 0x80
  );
}

function isXmlNameChar(code: number): boolean {
  return isXmlNameStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2e || code === 0xb7;
}

function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY_RE, (match) => {
    switch (match) {
      case "&amp;":
        return "&";
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      case "&quot;":
        return '"';
      case "&apos;":
        return "'";
      default: {
        const hex = match.charCodeAt(2) === 0x78; // 'x'
        const cp = Number.parseInt(match.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
        if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return match;
        return String.fromCodePoint(cp);
      }
    }
  });
}

function resolveProperties(value: string, props: ReadonlyMap<string, string>): string {
  if (!value.includes("${")) return value;
  const visiting = new Set<string>();
  const expand = (input: string, depth: number, budget: { remaining: number; steps: number }): string | null => {
    if (--budget.steps < 0) return null;
    if (!input.includes("${") || depth >= MAX_PROP_DEPTH) {
      budget.remaining -= input.length;
      return budget.remaining < 0 ? null : input;
    }
    let out = "";
    let last = 0;
    const re = new RegExp(PROP_REF_RE.source, "g");
    for (let m = re.exec(input); m; m = re.exec(input)) {
      if (--budget.steps < 0) return null;
      const literal = input.slice(last, m.index);
      budget.remaining -= literal.length;
      if (budget.remaining < 0) return null;
      out += literal;
      const name = m[1]!;
      const raw = m[0];
      const replacement = props.get(name);
      if (replacement === undefined || visiting.has(name)) {
        budget.remaining -= raw.length;
        if (budget.remaining < 0) return null;
        out += raw;
      } else {
        visiting.add(name);
        const expanded = expand(replacement, depth + 1, budget);
        visiting.delete(name);
        if (expanded === null) return null;
        out += expanded;
      }
      last = m.index + raw.length;
    }
    const tail = input.slice(last);
    budget.remaining -= tail.length;
    if (budget.remaining < 0) return null;
    return out + tail;
  };
  return expand(value, 0, { remaining: MAX_RESOLVED_LENGTH, steps: MAX_PROP_STEPS }) ?? value;
}

function splitTagName(raw: string): { prefix: string; localName: string } {
  const colon = raw.indexOf(":");
  if (colon <= 0) return { prefix: "", localName: raw };
  return { prefix: raw.slice(0, colon), localName: raw.slice(colon + 1) };
}

/** Skips a `<!DOCTYPE ...>` or similar declaration, including `[...]` internal subsets. */
function skipDeclaration(text: string, start: number): number {
  const len = text.length;
  let i = start + 2;
  let bracketDepth = 0;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22 || ch === 0x27) {
      const quote = ch;
      i++;
      while (i < len && text.charCodeAt(i) !== quote) i++;
      if (i < len) i++;
      continue;
    }
    if (bracketDepth > 0 && text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (ch === 0x5b) bracketDepth++;
    else if (ch === 0x5d && bracketDepth > 0) bracketDepth--;
    else if (ch === 0x3e && bracketDepth === 0) return i + 1;
    i++;
  }
  return len;
}

/** Parses attributes of an opening tag starting after the tag name. */
function scanOpenTagEnd(
  text: string,
  start: number,
  captureAttrs: boolean,
): { end: number; selfClosing: boolean; aborted: boolean; attrs: Map<string, string> | null } {
  const len = text.length;
  let i = start;
  const attrs = captureAttrs ? new Map<string, string>() : null;
  while (i < len) {
    while (i < len && isXmlWs(text.charCodeAt(i))) i++;
    if (i >= len) return { end: len, selfClosing: false, aborted: true, attrs };
    const ch = text.charCodeAt(i);
    if (ch === 0x3e) return { end: i + 1, selfClosing: false, aborted: false, attrs };
    if (ch === 0x2f && text.charCodeAt(i + 1) === 0x3e) {
      return { end: i + 2, selfClosing: true, aborted: false, attrs };
    }
    // Stray `<` before closing `>` means an incomplete tag being typed; abort and let outer loop parse from `<`.
    if (ch === 0x3c) return { end: i, selfClosing: false, aborted: true, attrs };

    if (!isXmlNameStart(ch)) {
      i++;
      continue;
    }
    const nameStart = i;
    i++;
    while (i < len && isXmlNameChar(text.charCodeAt(i))) i++;
    const attrName = text.slice(nameStart, i);
    while (i < len && isXmlWs(text.charCodeAt(i))) i++;
    if (text.charCodeAt(i) !== 0x3d) continue; // '='
    i++;
    while (i < len && isXmlWs(text.charCodeAt(i))) i++;
    const quote = text.charCodeAt(i);
    if (quote === 0x22 || quote === 0x27) {
      i++;
      const valStart = i;
      while (i < len && text.charCodeAt(i) !== quote) i++;
      if (attrs) attrs.set(attrName, decodeXmlEntities(text.slice(valStart, i)));
      if (i < len) i++;
    } else {
      const valStart = i;
      while (i < len && !isXmlWs(text.charCodeAt(i)) && text.charCodeAt(i) !== 0x3e && text.charCodeAt(i) !== 0x3c) {
        i++;
      }
      if (attrs) attrs.set(attrName, decodeXmlEntities(text.slice(valStart, i)));
    }
  }
  return { end: len, selfClosing: false, aborted: true, attrs };
}

function isMavenNamespace(ns: string | undefined): boolean {
  if (!ns || !ns.trim()) return true;
  const trimmed = ns.trim().toLowerCase();
  return trimmed.startsWith("http://maven.apache.org/pom/") || trimmed.startsWith("https://maven.apache.org/pom/");
}

function shouldCollectText(parent: StackEntry | undefined, localName: string, inPomNs: boolean): boolean {
  if (!parent || !parent.inPomNs || !inPomNs) return false;
  if (parent.dep) {
    return localName === "groupId" || localName === "artifactId" || localName === "type" || localName === "classifier";
  }
  if (parent.path === "project") {
    return localName === "groupId" || localName === "artifactId" || localName === "version";
  }
  if (parent.path === "project/parent") {
    return localName === "groupId" || localName === "artifactId" || localName === "version";
  }
  if (parent.path === "project/properties" || parent.path === "project/profiles/profile/properties") {
    return true;
  }
  return false;
}

function isStaticPomPath(path: string): boolean {
  return isMavenPom(path) || ALTERNATE_POM_RE.test(path);
}

function isLinkedPomPath(path: string): boolean {
  const { model, root } = useBuild.getState();
  const projectRoot = useProject.getState().project?.root ?? null;
  if (!model?.maven?.projects?.length || !root || root !== projectRoot) return false;
  return mavenPomAtPath(model.maven.projects, root, path) !== null;
}

/** Whether `path` names a Maven POM file (`pom.xml`, `pom-*.xml`, `*.pom`, or a linked project POM). */
export function isPomTarget(path: string): boolean {
  return isStaticPomPath(path) || isLinkedPomPath(path);
}

/** Finds every duplicate `<dependency>` declaration in a Maven POM document. */
export function findDuplicateDependencies(doc: Text): DuplicateDependency[] {
  if (doc.length > MAX_LENGTH) return [];
  const text = doc.toString();
  // Fast exit for empty/small POMs without any `<dependency>` tag (including prefixed `<m:dependency>`).
  if (!text.includes("dependency")) return [];

  const len = text.length;
  const stack: StackEntry[] = [];
  const openCounts = new Map<string, number>();
  const deps: RawDependency[] = [];
  const baseProps = new Map<string, string>();
  const profileProps = new Map<number, Map<string, string>>();
  let projectGroupId: string | null = null;
  let parentGroupId: string | null = null;
  let projectArtifactId: string | null = null;
  let parentArtifactId: string | null = null;
  let projectVersion: string | null = null;
  let parentVersion: string | null = null;

  let sawRoot = false;
  let rootPrefix = "";
  let nextScopeId = 1;
  let nextProfileId = 1;

  const tagKey = (prefix: string, localName: string) => `${prefix}\0${localName}`;
  const pushStack = (entry: StackEntry) => {
    stack.push(entry);
    const key = tagKey(entry.prefix, entry.localName);
    openCounts.set(key, (openCounts.get(key) ?? 0) + 1);
  };
  const popStack = (): StackEntry => {
    const entry = stack.pop()!;
    const key = tagKey(entry.prefix, entry.localName);
    const next = (openCounts.get(key) ?? 1) - 1;
    if (next > 0) openCounts.set(key, next);
    else openCounts.delete(key);
    return entry;
  };

  const finalize = (entry: StackEntry, endOffset: number, closed: boolean) => {
    if (entry.dep) {
      entry.dep.to = endOffset;
      entry.dep.closed = closed;
      deps.push(entry.dep);
      return;
    }
    const parent = stack[stack.length - 1];
    if (!parent || !entry.collectText) return;
    const value = entry.text.trim();
    if (parent.dep) {
      if (entry.localName === "groupId") parent.dep.groupId = value;
      else if (entry.localName === "artifactId") parent.dep.artifactId = value;
      else if (entry.localName === "type") parent.dep.type = value;
      else if (entry.localName === "classifier") parent.dep.classifier = value;
    } else if (parent.path === "project") {
      if (entry.localName === "groupId") projectGroupId = value;
      else if (entry.localName === "artifactId") projectArtifactId = value;
      else if (entry.localName === "version") projectVersion = value;
    } else if (parent.path === "project/parent") {
      if (entry.localName === "groupId") parentGroupId = value;
      else if (entry.localName === "artifactId") parentArtifactId = value;
      else if (entry.localName === "version") parentVersion = value;
    } else if (parent.path === "project/properties") {
      baseProps.set(entry.localName, value);
    } else if (parent.path === "project/profiles/profile/properties" && parent.profileId !== null) {
      let map = profileProps.get(parent.profileId);
      if (!map) {
        map = new Map<string, string>();
        profileProps.set(parent.profileId, map);
      }
      map.set(entry.localName, value);
    }
  };

  let i = 0;
  while (i < len) {
    const lt = text.indexOf("<", i);
    const chunkEnd = lt < 0 ? len : lt;
    if (chunkEnd > i) {
      const top = stack[stack.length - 1];
      if (top?.collectText) top.text += decodeXmlEntities(text.slice(i, chunkEnd));
    }
    if (lt < 0) break;
    i = lt;

    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      const top = stack[stack.length - 1];
      // XML 1.0: character/entity references inside CDATA are literal text, not decoded.
      if (top?.collectText) top.text += text.slice(i + 9, end < 0 ? len : end);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (text.startsWith("<!", i)) {
      i = skipDeclaration(text, i);
      continue;
    }
    if (text.charCodeAt(i + 1) === 0x2f) {
      // Closing tag `</name>`
      let j = i + 2;
      while (j < len && isXmlWs(text.charCodeAt(j))) j++;
      const nameStart = j;
      while (j < len && isXmlNameChar(text.charCodeAt(j))) j++;
      const closeRaw = text.slice(nameStart, j);
      const { localName: closeLocal, prefix: closePrefix } = splitTagName(closeRaw);
      while (j < len && text.charCodeAt(j) !== 0x3e && text.charCodeAt(j) !== 0x3c) j++;
      const hasGt = text.charCodeAt(j) === 0x3e;
      const closeEnd = hasGt ? j + 1 : j;

      if ((openCounts.get(tagKey(closePrefix, closeLocal)) ?? 0) > 0) {
        let matchIdx = -1;
        for (let k = stack.length - 1; k >= 0; k--) {
          if (
            stack[k]!.rawName === closeRaw ||
            (stack[k]!.localName === closeLocal && stack[k]!.prefix === closePrefix)
          ) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx >= 0) {
          while (stack.length - 1 > matchIdx) {
            const unclosed = popStack();
            finalize(unclosed, i, false);
          }
          const matched = popStack();
          finalize(matched, closeEnd, hasGt);
        }
      }
      i = closeEnd;
      continue;
    }

    const nextCode = text.charCodeAt(i + 1);
    if (!isXmlNameStart(nextCode)) {
      const top = stack[stack.length - 1];
      if (top?.collectText) top.text += "<";
      i++;
      continue;
    }

    let j = i + 1;
    while (j < len && isXmlNameChar(text.charCodeAt(j))) j++;
    const rawName = text.slice(i + 1, j);
    const { prefix, localName } = splitTagName(rawName);
    const isRootTag = stack.length === 0 && !sawRoot;
    const tag = scanOpenTagEnd(text, j, isRootTag);
    if (tag.aborted) {
      i = tag.end;
      continue;
    }

    if (isRootTag) {
      sawRoot = true;
      if (localName !== "project") return [];
      const nsAttr = prefix ? `xmlns:${prefix}` : "xmlns";
      if (!isMavenNamespace(tag.attrs?.get(nsAttr))) return [];
      rootPrefix = prefix;
    }

    const parent = stack[stack.length - 1];
    const withinDepth = stack.length < MAX_TRACKED_DEPTH;
    const inPomNs =
      stack.length === 0 ? true : withinDepth && parent!.inPomNs && (prefix === rootPrefix || prefix === "");
    const path = inPomNs ? (parent ? `${parent.path}/${localName}` : localName) : "";
    const profileId = inPomNs && path === "project/profiles/profile" ? nextProfileId++ : (parent?.profileId ?? null);
    const scopeId = inPomNs && DEPENDENCY_CONTAINER_PATHS.has(path) ? nextScopeId++ : null;
    const dep: RawDependency | null =
      inPomNs && localName === "dependency" && parent?.scopeId !== null && parent?.scopeId !== undefined
        ? {
            scopeId: parent.scopeId,
            profileId: parent.profileId,
            openFrom: i,
            openTo: tag.end,
            from: i,
            to: tag.end,
            closed: tag.selfClosing,
            groupId: null,
            artifactId: null,
            type: null,
            classifier: null,
          }
        : null;

    const entry: StackEntry = {
      rawName,
      localName,
      prefix,
      openFrom: i,
      openTo: tag.end,
      path,
      inPomNs,
      scopeId,
      profileId,
      dep,
      collectText: shouldCollectText(parent, localName, inPomNs),
      text: "",
    };

    if (tag.selfClosing) {
      finalize(entry, tag.end, true);
    } else {
      pushStack(entry);
    }
    i = tag.end;
  }

  while (stack.length > 0) {
    const unclosed = popStack();
    finalize(unclosed, len, false);
  }

  if (deps.length < 2) return [];

  if (parentGroupId) {
    baseProps.set("project.parent.groupId", parentGroupId);
    baseProps.set("pom.parent.groupId", parentGroupId);
    baseProps.set("parent.groupId", parentGroupId);
  }
  if (parentArtifactId) {
    baseProps.set("project.parent.artifactId", parentArtifactId);
    baseProps.set("pom.parent.artifactId", parentArtifactId);
  }
  if (parentVersion) {
    baseProps.set("project.parent.version", parentVersion);
    baseProps.set("pom.parent.version", parentVersion);
    baseProps.set("parent.version", parentVersion);
  }
  const effectiveGroupId = projectGroupId || parentGroupId;
  const effectiveVersion = projectVersion || parentVersion;
  if (effectiveGroupId) {
    baseProps.set("project.groupId", effectiveGroupId);
    baseProps.set("pom.groupId", effectiveGroupId);
  }
  if (projectArtifactId) {
    baseProps.set("project.artifactId", projectArtifactId);
    baseProps.set("pom.artifactId", projectArtifactId);
  }
  if (effectiveVersion) {
    baseProps.set("project.version", effectiveVersion);
    baseProps.set("pom.version", effectiveVersion);
  }

  const resolvedProfileProps = new Map<number, Map<string, string>>();
  const propsFor = (profileId: number | null): ReadonlyMap<string, string> => {
    if (profileId === null) return baseProps;
    const extra = profileProps.get(profileId);
    if (!extra?.size) return baseProps;
    let merged = resolvedProfileProps.get(profileId);
    if (!merged) {
      merged = new Map(baseProps);
      for (const [k, v] of extra) merged.set(k, v);
      resolvedProfileProps.set(profileId, merged);
    }
    return merged;
  };

  interface ResolvedEntry {
    dep: RawDependency;
    coordinate: string;
    line: number;
  }

  const buckets = new Map<string, ResolvedEntry[]>();
  for (const dep of deps) {
    if (!dep.groupId || !dep.artifactId) continue;
    const props = propsFor(dep.profileId);
    const groupId = resolveProperties(dep.groupId, props).trim();
    const artifactId = resolveProperties(dep.artifactId, props).trim();
    if (!groupId || !artifactId) continue;
    const type = (dep.type ? resolveProperties(dep.type, props).trim() : "") || "jar";
    const classifier = dep.classifier ? resolveProperties(dep.classifier, props).trim() : "";
    const key = `${dep.scopeId}\0${groupId}\0${artifactId}\0${type}\0${classifier}`;
    const coordinate =
      type === "jar" && !classifier
        ? `${groupId}:${artifactId}`
        : classifier
          ? `${groupId}:${artifactId}:${type}:${classifier}`
          : `${groupId}:${artifactId}:${type}`;
    const line = doc.lineAt(dep.openFrom).number;
    const list = buckets.get(key);
    const item: ResolvedEntry = { dep, coordinate, line };
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }

  const duplicates: DuplicateDependency[] = [];
  for (const entries of buckets.values()) {
    if (entries.length < 2) continue;
    // Entries are in document order, so lines are monotonically non-decreasing; aggregate once in O(K).
    const lineCounts: Array<{ line: number; count: number }> = [];
    const countByLine = new Map<number, number>();
    for (const entry of entries) {
      const prev = lineCounts[lineCounts.length - 1];
      if (prev && prev.line === entry.line) {
        prev.count++;
        countByLine.set(entry.line, prev.count);
      } else {
        lineCounts.push({ line: entry.line, count: 1 });
        countByLine.set(entry.line, 1);
      }
    }
    const totalDistinct = lineCounts.length;
    for (const current of entries) {
      const otherLines: number[] = [];
      for (const lc of lineCounts) {
        if (lc.line === current.line && lc.count === 1) continue;
        otherLines.push(lc.line);
        if (otherLines.length >= MAX_OTHER_LINES) break;
      }
      const exactTotalOther = countByLine.get(current.line) === 1 ? totalDistinct - 1 : totalDistinct;
      duplicates.push({
        openFrom: current.dep.openFrom,
        openTo: current.dep.openTo,
        from: current.dep.from,
        to: current.dep.to,
        closed: current.dep.closed,
        coordinate: current.coordinate,
        otherLines,
        extraOtherLines: Math.max(0, exactTotalOther - otherLines.length),
      });
    }
  }

  duplicates.sort((a, b) => a.openFrom - b.openFrom);
  return duplicates;
}

/** Formats duplicate dependency findings as editor diagnostics. */
export function pomDuplicateDiagnostics(doc: Text, duplicates = findDuplicateDependencies(doc)): Diagnostic[] {
  return duplicates.map((dup) => {
    const coord = dup.coordinate;
    let message: string;
    if (dup.extraOtherLines > 0) {
      const lines = dup.otherLines.join(", ");
      const count = dup.extraOtherLines;
      message = tx`Duplicate dependency '${coord}' (also declared on lines ${lines}, and ${count} more)`;
    } else if (dup.otherLines.length === 1) {
      const line = dup.otherLines[0]!;
      message = tx`Duplicate dependency '${coord}' (also declared on line ${line})`;
    } else {
      const lines = dup.otherLines.join(", ");
      message = tx`Duplicate dependency '${coord}' (also declared on lines ${lines})`;
    }
    return {
      range: offsetsToRange(doc, dup.openFrom, dup.openTo),
      severity: "warning" as const,
      message,
      source: "Maven",
      code: null,
    };
  });
}

/** Computes a clean deletion range for removing a `<dependency>...</dependency>` block. */
export function dependencyRemovalRange(doc: Text, from: number, to: number): { from: number; to: number } {
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  const before = doc.sliceString(startLine.from, from);
  const after = doc.sliceString(to, endLine.to);
  if (/^[ \t]*$/.test(before) && /^[ \t]*$/.test(after)) {
    if (endLine.number < doc.lines) return { from: startLine.from, to: endLine.to + 1 };
    if (startLine.number > 1) return { from: startLine.from - 1, to: endLine.to };
    return { from: startLine.from, to: endLine.to };
  }
  return { from, to };
}

const setDuplicates = StateEffect.define<readonly DuplicateDependency[]>();

const duplicatesField = StateField.define<readonly DuplicateDependency[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setDuplicates)) return e.value;
    if (tr.docChanged) return [];
    return value;
  },
});

const inspectionEnabled = () => inspectionProfile()[MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]?.enabled !== false;

function fixesForRange(view: EditorView, from: number, to: number, fullBlock: boolean): ContributedIntention[] {
  if (view.state.readOnly || !inspectionEnabled()) return [];
  const entries = view.state.field(duplicatesField, false);
  if (!entries?.length) return [];
  const doc = view.state.doc;
  const out: ContributedIntention[] = [];
  for (const dup of entries) {
    if (!dup.closed) continue;
    const hitFrom = fullBlock ? dup.from : dup.openFrom;
    const hitTo = fullBlock ? dup.to : dup.openTo;
    const overlaps = from === to ? from >= hitFrom && from <= hitTo : from < hitTo && to > hitFrom;
    if (!overlaps) continue;
    const remove = dependencyRemovalRange(doc, dup.from, dup.to);
    out.push({
      id: `maven.removeDuplicateDependency:${dup.from}`,
      label: tx("Remove duplicate dependency"),
      quickFix: true,
      emphasis: true,
      run: () => {
        if (view.state.doc !== doc) return;
        view.dispatch({
          changes: { from: remove.from, to: remove.to, insert: "" },
          userEvent: "delete.quickFix",
        });
      },
    });
  }
  return out;
}

/** How many open editors show each POM path: diagnostics clear when the last one closes. */
const viewers = new Map<string, number>();

function activePomDuplicateExtension(doc: EditorDocContext): Extension {
  const plugin = ViewPlugin.define((view) => {
    const initialRoot = useProject.getState().project?.root;
    viewers.set(doc.path, (viewers.get(doc.path) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let destroyed = false;

    const publish = () => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      if (!inspectionEnabled()) {
        setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
        queueMicrotask(() => {
          if (!disposed && !destroyed) view.dispatch({ effects: [setDuplicates.of([]), intentionsChanged.of(null)] });
        });
        return;
      }
      const currentDoc = view.state.doc;
      const dups = findDuplicateDependencies(currentDoc);
      setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, pomDuplicateDiagnostics(currentDoc, dups));
      queueMicrotask(() => {
        if (!disposed && !destroyed && view.state.doc === currentDoc) {
          view.dispatch({ effects: [setDuplicates.of(dups), intentionsChanged.of(null)] });
        }
      });
    };

    const stopForProjectSwitch = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      offProfile();
      setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
      queueMicrotask(() => {
        if (!destroyed) view.dispatch({ effects: [setDuplicates.of([]), intentionsChanged.of(null)] });
      });
    };

    // Subscribe to project switches before profile updates so a switch tears down before any
    // profile change from the incoming project can re-publish the outgoing POM's diagnostics.
    const offProject = useProject.subscribe((state) => {
      if (state.project?.root !== initialRoot) stopForProjectSwitch();
    });
    const offProfile = subscribeInspectionProfile(() => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      clearTimeout(timer);
      publish();
    });

    publish();

    return {
      update: (u) => {
        if (!u.docChanged || disposed || destroyed) return;
        clearTimeout(timer);
        timer = setTimeout(publish, DELAY_MS);
      },
      destroy: () => {
        disposed = true;
        destroyed = true;
        clearTimeout(timer);
        offProfile();
        offProject();
        const remaining = (viewers.get(doc.path) ?? 1) - 1;
        if (remaining > 0) viewers.set(doc.path, remaining);
        else {
          viewers.delete(doc.path);
          setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
        }
      },
    };
  });

  return [
    duplicatesField,
    plugin,
    quickFixProviders.of((view, from, to) => fixesForRange(view, from, to, false)),
    intentionProviders.of((view) => {
      const sel = view.state.selection.main;
      return fixesForRange(view, sel.from, sel.to, true);
    }),
  ];
}

export function pomDuplicateDependenciesExtension(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly) return [];
  if (isStaticPomPath(doc.path)) return activePomDuplicateExtension(doc);
  if (!doc.path.toLowerCase().endsWith(".xml")) return [];

  // Custom-named linked POMs (e.g. `<module>custom-build.xml</module>`) may open before the
  // build model finishes loading, or stay detached in a hidden/evicted `EditorSlot` tab.
  const slot = new Compartment();
  const initialActive = isLinkedPomPath(doc.path);
  const gate = ViewPlugin.define((view) => {
    let disposed = false;
    let queued = false;
    const sync = () => {
      if (disposed || queued) return;
      const applied = view.state.field(duplicatesField, false) !== undefined;
      if (isLinkedPomPath(doc.path) === applied) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed) return;
        const desired = isLinkedPomPath(doc.path);
        const currentApplied = view.state.field(duplicatesField, false) !== undefined;
        if (desired === currentApplied) return;
        view.dispatch({ effects: slot.reconfigure(desired ? activePomDuplicateExtension(doc) : []) });
      });
    };
    const offBuild = useBuild.subscribe(sync);
    const offProject = useProject.subscribe(sync);
    // Reconcile immediately on mount in case `useBuild` changed while the tab was backgrounded or evicted.
    sync();
    return {
      destroy: () => {
        disposed = true;
        offBuild();
        offProject();
      },
    };
  });
  return [slot.of(initialActive ? activePomDuplicateExtension(doc) : []), gate];
}
