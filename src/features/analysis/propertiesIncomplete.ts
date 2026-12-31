/**
 * IDEA's "Property is incomplete" inspection (`IncompleteProperty`): a key of a `.properties`
 * file that other files of its resource bundle (`messages.properties`, `messages_fr.properties`)
 * do not have, and "Add missing translation" for it.
 */
import { Text, type Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  onEditorEvent,
  quickFixProviders,
  revealRange,
  whenAllSynced,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { continues, propertiesEntryAt, type Lines } from "@/editor/core/copyReference";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PROPERTIES_INCOMPLETE_INSPECTION,
  PROPERTIES_INCOMPLETE_PRODUCER,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { call, commands, onIdeEvent, type Diagnostic, type Range } from "@/platform/ipc";
import { isLocaleSuffix } from "@/platform/localeSuffix";
import { basename, dirname, samePath } from "@/platform/project";
import { chooseItem } from "@/workbench/inputDialogs";

const DEBOUNCE_MS = 300;
/** Another file's edits reach the backend, which its text is read from, after a moment. */
const OTHER_FILE_MS = 500;
const EXTENSION = ".properties";

/** An entry of a `.properties` file; `first` and `last` are its 1-based lines. */
export interface Entry {
  key: string;
  first: number;
  last: number;
}

/** The entries of `doc` that have a key, as `java.util.Properties` reads them. */
export function propertiesEntries(doc: Lines): Entry[] {
  const entries: Entry[] = [];
  for (let n = 1; n <= doc.lines; n++) {
    const first = n;
    const text = doc.line(n).text;
    if (/^[ \t\f]*(?:[#!]|$)/.test(text)) continue;
    while (n < doc.lines && continues(doc.line(n).text)) n++;
    const entry = propertiesEntryAt(doc, first);
    if (entry?.key) entries.push({ key: entry.key, first, last: n });
  }
  return entries;
}

/** The names of `stem` without each locale it can end in, shortest first: `m_zh_CN` is `m` in `zh_CN`. */
function possibleBases(stem: string): string[] {
  const bases: string[] = [];
  for (let at = stem.indexOf("_", 1); at !== -1; at = stem.indexOf("_", at + 1))
    if (isLocaleSuffix(stem.slice(at + 1))) bases.push(stem.slice(0, at));
  return bases;
}

export interface BundleFile {
  name: string;
  /** Empty for the default file. */
  locale: string;
}

/** The locale of `file` and the other files among `names` in its resource bundle, the default one first. */
export function resourceBundle(file: string, names: readonly string[]): { locale: string; others: BundleFile[] } {
  const stems = new Map(
    names
      .filter((name) => name.endsWith(EXTENSION))
      .map((name) => name.slice(0, -EXTENSION.length))
      .map((stem) => [stem, possibleBases(stem)]),
  );
  const shared = new Set([...stems.values()].map((bases) => bases[0]));
  const baseOf = (stem: string, bases: readonly string[]) =>
    // `sign_in` next to `sign_in_fr` is a default file, not `sign` in the language `in`.
    shared.has(stem) ? stem : (bases.find((base) => stems.has(base)) ?? bases[0] ?? stem);
  const own = file.slice(0, -EXTENSION.length);
  const base = baseOf(own, possibleBases(own));
  const localeOf = (stem: string) => stem.slice(base.length + 1);
  const others = [...stems]
    .filter(([stem, bases]) => stem !== own && baseOf(stem, bases) === base)
    .map(([stem]) => ({ name: stem + EXTENSION, locale: localeOf(stem) }))
    .sort((a, b) => (a.locale < b.locale ? -1 : 1));
  return { locale: localeOf(own), others };
}

/** The text of `entry` in `doc` from its key on. */
function entryText(doc: Lines, { first, last }: Entry): string {
  const lines: string[] = [];
  for (let n = first; n <= last; n++) lines.push(doc.line(n).text);
  lines[0] = lines[0]!.replace(/^[ \t\f]+/, "");
  // A backslash that ends the file continues nothing here, but would where the text is inserted.
  if (continues(lines.at(-1)!)) lines.push(lines.pop()!.slice(0, -1));
  return lines.join("\n");
}

const compareKeys = (a: string, b: string): number => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * Where `text`, an entry with `key`, goes in `doc`: in order when the keys are sorted, otherwise
 * after the last entry. `value` is the range of the entry's value once it is inserted.
 */
export function insertEntry(doc: Text, key: string, entry: string): { at: number; insert: string; value: Range } {
  const [head, name, separator] = /^((?:\\\n[ \t\f]*|\\[^]|[^\\=: \t\f])*)[ \t\f]*([=:]?)[ \t\f]*/.exec(entry)!;
  // A lone key needs a separator before its value can be typed.
  const text = head === entry && !separator ? `${name}=` : entry;
  const valueAt = text === entry ? head.length : text.length;
  const entries = propertiesEntries(doc);
  const sorted = entries.every((entry, i) => i === 0 || compareKeys(entries[i - 1]!.key, entry.key) <= 0);
  const previous = sorted ? entries.findLast((entry) => compareKeys(entry.key, key) <= 0) : entries.at(-1);
  // A backslash at the end of the file would continue its last entry with this one.
  const lineAfter = (line: string) => (continues(line) ? "\n\n" : "\n");
  let at: number;
  let before = "";
  let after = "\n";
  if (previous) {
    const line = doc.line(previous.last);
    at = line.to;
    before = lineAfter(line.text);
    if (line.number < doc.lines) after = "";
  } else if (entries.length) {
    at = doc.line(entries[0]!.first).from;
  } else {
    const line = doc.line(doc.lines);
    at = line.to;
    if (line.length || (line.number > 1 && continues(doc.line(line.number - 1).text))) before = lineAfter(line.text);
  }
  const insert = before + text + after;
  const start = at + before.length;
  const inserted = doc.replace(at, at, Text.of(insert.split("\n")));
  return { at, insert, value: offsetsToRange(inserted, start + valueAt, start + text.length) };
}

type KeyedFile = BundleFile & { keys: ReadonlySet<string> };

interface Finding {
  entry: Entry;
  from: number;
  to: number;
  missing: BundleFile[];
}

/**
 * The keys of `doc`, the file of `locale`, that some of the other files of its bundle, `others`, lack.
 * `pt_BR` does not lack a key that `pt` has: Java reads it from there.
 */
function incompleteEntries(doc: Text, locale: string, others: readonly KeyedFile[]): Finding[] {
  if (!others.length) return [];
  const inherits = (file: BundleFile, from: string) => from !== "" && file.locale.startsWith(`${from}_`);
  const findings: Finding[] = [];
  for (const entry of propertiesEntries(doc)) {
    const missing = others.filter(
      (file) =>
        !file.keys.has(entry.key) &&
        !inherits(file, locale) &&
        !others.some((other) => inherits(file, other.locale) && other.keys.has(entry.key)),
    );
    if (!missing.length) continue;
    const line = doc.line(entry.first);
    const [, indent, key] = /^([ \t\f]*)((?:\\.|[^\\=: \t\f])*)/.exec(line.text)!;
    const from = line.from + indent!.length;
    findings.push({ entry, from, to: from + key!.length, missing });
  }
  return findings;
}

const isOn = () =>
  inspectionProfile()[PROPERTIES_INCOMPLETE_INSPECTION]?.enabled ?? enabledByDefault(PROPERTIES_INCOMPLETE_INSPECTION);

/** The bundle of `path`, with the keys of its other files; a file that can't be read is left out. */
async function readBundle(path: string): Promise<{ locale: string; others: KeyedFile[] }> {
  const directory = dirname(path);
  const listed = await call(commands.fsReadDir(directory));
  const { locale, others } = resourceBundle(
    basename(path),
    listed.filter((entry) => entry.kind !== "dir").map((entry) => entry.name),
  );
  if (!others.length) return { locale, others: [] };
  const texts = await call(commands.fsReadTexts(others.map((file) => `${directory}/${file.name}`)));
  const read = others.flatMap((file, i) => {
    const text = texts[i];
    if (text == null) return [];
    const keys = new Set(propertiesEntries(Text.of(text.split(/\r\n?|\n/))).map((entry) => entry.key));
    return [{ ...file, keys }];
  });
  return { locale, others: read };
}

/** Copies `entry` of `source` to the bundle file `path` and selects its value there. */
async function addTranslation(path: string, source: Text, entry: Entry): Promise<void> {
  await whenAllSynced();
  const target = await call(commands.docOpen(path));
  let value: Range | null = null;
  try {
    if (target.readOnly) throw new Error(tx`${basename(path)} is read-only`);
    if (target.large || target.tooLarge) throw new Error(tx("File too large"));
    const doc = Text.of(target.text.split("\n"));
    if (!propertiesEntries(doc).some(({ key }) => key === entry.key)) {
      const plan = insertEntry(doc, entry.key, entryText(source, entry));
      const edits = [{ range: offsetsToRange(doc, plan.at, plan.at), new_text: plan.insert }];
      const files = [{ kind: "edit" as const, path, version: target.version, edits }];
      await call(commands.applyWorkspaceEdit({ files }));
      value = plan.value;
    }
  } finally {
    void commands.docClose(target.id);
  }
  if (value) await revealRange(path, value, { focus: true });
}

/** Reports the keys of a resource bundle's file that its other files lack. */
export function propertiesIncompleteExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "properties" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  if (!ctx.path.endsWith(EXTENSION)) return [];
  const directory = dirname(ctx.path);
  const latest = new WeakMap<EditorView, { doc: Text; findings: Finding[] }>();

  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, PROPERTIES_INCOMPLETE_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    /** The bundle, until another of its files changes. */
    let bundle: ReturnType<typeof readBundle> | null = null;

    const publish = (doc: Text, findings: Finding[]) => {
      latest.set(view, { doc, findings });
      const diagnostics = findings.map(({ entry, from, to, missing }): Diagnostic => {
        const locales = missing.map((file) => file.locale || tx`default locale`).join(", ");
        return {
          range: offsetsToRange(doc, from, to),
          severity: "warning",
          message: tx`Property '${entry.key}' is missing translations in: ${locales}`,
          source: "Properties",
          code: PROPERTIES_INCOMPLETE_INSPECTION,
        };
      });
      setFileDiagnostics(ctx.path, PROPERTIES_INCOMPLETE_PRODUCER, [
        ...applyProfile(inspectionProfile(), PROPERTIES_INCOMPLETE_PRODUCER, diagnostics),
      ]);
    };

    const run = async () => {
      if (!isOn()) {
        bundle = null;
        publish(view.state.doc, []);
        return;
      }
      const reading = (bundle ??= readBundle(ctx.path));
      try {
        const { locale, others } = await reading;
        // A file that changed meanwhile has scheduled another run.
        if (destroyed || bundle !== reading) return;
        publish(view.state.doc, incompleteEntries(view.state.doc, locale, others));
      } catch (e) {
        console.debug("[incomplete properties]", e);
        // The next edit tries again.
        if (bundle === reading) bundle = null;
      }
    };

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), delay);
    };
    const inBundle = (path: string) =>
      path.endsWith(EXTENSION) && samePath(dirname(path), directory) && !samePath(path, ctx.path);
    const reread = () => {
      bundle = null;
      schedule(OTHER_FILE_MS);
    };

    const stops = [
      subscribeInspectionProfile(() => schedule(0)),
      onIdeEvent("fsChanged", (event) => {
        if ([...event.created, ...event.modified, ...event.removed].some(inBundle)) reread();
      }),
      onIdeEvent("workspaceEditApplied", ({ paths }) => {
        if (paths.some(inBundle)) reread();
      }),
      // The backend's edits of an unsaved document, such as undoing a fix there.
      onIdeEvent("docPatched", ({ doc }) => {
        if (doc !== ctx.doc) reread();
      }),
      onEditorEvent((event) => {
        if ((event.type === "docChanged" || event.type === "docClosed") && inBundle(event.path)) reread();
      }),
    ];
    schedule(0);
    return {
      update: (update) => {
        if (update.docChanged) schedule(DEBOUNCE_MS);
      },
      destroy: () => {
        destroyed = true;
        clearTimeout(timer);
        for (const stop of stops) stop();
        release();
      },
    };
  });

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    const current = latest.get(view);
    if (view.state.readOnly || current?.doc !== view.state.doc || !isOn()) return [];
    const { doc, findings } = current;
    return findings
      .filter((finding) => from <= finding.to && to >= finding.from)
      .filter((finding) =>
        inspectionsAt(ctx.path, doc, finding.from).some((i) => i.id === PROPERTIES_INCOMPLETE_INSPECTION),
      )
      .map(({ entry, from: at, missing }) => ({
        id: `properties.addTranslation:${at}`,
        label: tx`Add missing translation`,
        quickFix: true,
        run: async () => {
          const names = missing.map((file) => file.name);
          const name =
            names.length > 1 ? await chooseItem({ title: "Add Missing Translation", items: names }) : names[0];
          if (!name) return;
          try {
            await addTranslation(`${directory}/${name}`, doc, entry);
          } catch (e) {
            showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
          }
        },
      }));
  };

  return [
    plugin,
    quickFixProviders.of(fixes),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
