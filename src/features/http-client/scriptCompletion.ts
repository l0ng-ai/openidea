/** Completion of the script API inside `< {% … %}` and `> {% … %}` blocks. */
import {
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { INLINE_SCRIPT, scriptEnd } from "./scriptScan";

/** A supported name: its members, and for a method its parameters and the members of its result. */
interface Api {
  params?: string;
  members?: Members;
}
type Members = { [name: string]: Api };

const property = (members?: Members): Api => ({ members });
const method = (params = "", members?: Members): Api => ({ params, members });

// These mirror the objects defined by ide-http: `prelude_js` in script.rs (response handlers)
// and `PRELUDE` in pre_request.rs, without the names that only report "not supported".
const GLOBALS: Members = {
  set: method("name, value"),
  get: method("name"),
  isEmpty: method(),
  clear: method("name"),
  clearAll: method(),
};
const CONSOLE = property({ log: method("text") });

const HANDLER: Members = {
  client: property({
    global: property(GLOBALS),
    test: method("name, function"),
    assert: method("condition, message"),
    log: method("text"),
    exit: method(),
  }),
  response: property({
    status: property(),
    statusText: property(),
    body: property(),
    headers: property({ valueOf: method("name"), valuesOf: method("name") }),
    contentType: property({ mimeType: property(), charset: property() }),
    cookies: method(),
    cookiesByName: method("name"),
  }),
  console: CONSOLE,
};

const DIGEST: Members = { toHex: method(), toBase64: method("urlSafe") };
const HASH: Members = {};
Object.assign(HASH, {
  updateWithText: method("text, encoding", HASH),
  updateWithHex: method("data", HASH),
  updateWithBase64: method("data, urlSafe", HASH),
  digest: method("", DIGEST),
});
const HMAC: Members = {};
Object.assign(HMAC, {
  withTextSecret: method("secret, encoding", HMAC),
  withHexSecret: method("data", HMAC),
  withBase64Secret: method("data, urlSafe", HMAC),
  updateWithText: method("text, encoding", HMAC),
  updateWithHex: method("data", HMAC),
  updateWithBase64: method("data, urlSafe", HMAC),
  digest: method("", DIGEST),
});
const algorithms = (members: Members): Members =>
  Object.fromEntries(["sha1", "sha256", "sha384", "sha512", "md5"].map((name) => [name, method("", members)]));

const PRE_REQUEST: Members = {
  client: property({ global: property(GLOBALS), log: method("text"), exit: method() }),
  request: property({
    method: property(),
    url: property({ getRaw: method(), tryGetSubstituted: method() }),
    headers: property({
      all: method(),
      findByName: method("name", {
        name: property(),
        getRawValue: method(),
        tryGetSubstitutedValue: method(),
      }),
    }),
    body: property({ getRaw: method(), tryGetSubstituted: method() }),
    cookiesByName: method("name"),
    environment: property({ get: method("name") }),
    variables: property(GLOBALS),
  }),
  crypto: property({ ...algorithms(HASH), hmac: property(algorithms(HMAC)) }),
  console: CONSOLE,
};

/** The kind of the inline script around `pos`: `<` runs before the request, `>` handles the response. */
export function scriptAt(text: string, pos: number): "<" | ">" | null {
  let kind: "<" | ">" | null = null;
  const lines = text.slice(0, pos).split("\n");
  for (const line of lines) {
    if (/^\s*###/.test(line)) {
      kind = null;
      continue;
    }
    const open: RegExpExecArray | null = kind ? null : INLINE_SCRIPT.exec(line);
    if (open) kind = open[0].trimStart()[0] as "<" | ">";
    if (kind && scriptEnd(open ? line.slice(open[0].length) : line) >= 0) kind = null;
  }
  return kind;
}

// Names joined by dots, each optionally called with arguments that hold no parentheses.
const PATH = /(?:[\w$]+(?:\([^()]*\))?\s*\.\s*)*[\w$]*$/;

function membersOf(root: Members, path: string[]): Members | null {
  let members: Members | undefined = root;
  for (const step of path) {
    const [, name, call] = /^([\w$]+)(\()?/.exec(step.trim()) ?? [];
    const api: Api | undefined = name && members && Object.hasOwn(members, name) ? members[name] : undefined;
    // A method's result is reached by calling it, a property's members by its name alone.
    if (!api || (api.params !== undefined) !== !!call) return null;
    members = api.members;
  }
  return members ?? null;
}

function option(name: string, { params }: Api): Completion {
  if (params === undefined) return { label: name, type: "property" };
  return {
    label: name,
    type: "method",
    detail: `(${params})`,
    apply: (view: EditorView, completion: Completion, from: number, to: number) => {
      const called = view.state.sliceDoc(to, to + 1) === "(";
      const insert = called ? name : `${name}()`;
      const caret = from + name.length + (called || params ? 1 : 2);
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: caret },
        userEvent: "input.complete",
        annotations: pickedCompletion.of(completion),
      });
    },
  };
}

export function scriptCompletion(context: CompletionContext): CompletionResult | null {
  const { state, pos } = context;
  const line = state.doc.lineAt(pos);
  const path = PATH.exec(line.text.slice(0, pos - line.from))![0];
  if (!path && !context.explicit) return null;
  const kind = scriptAt(state.sliceDoc(0, pos), pos);
  if (!kind) return null;
  if (/string|comment/.test(syntaxTree(state).resolveInner(pos, -1).name)) return null;
  const start = pos - path.length;
  const steps = path.split(/\.(?![^()]*\))/);
  const prefix = steps.pop()!.trimStart();
  // `value.client` or `"text".client` is a member of something else.
  if (state.sliceDoc(Math.max(line.from, start - 1), start) === ".") return null;
  const members = membersOf(kind === "<" ? PRE_REQUEST : HANDLER, steps);
  if (!members) return null;
  return {
    from: pos - prefix.length,
    options: Object.entries(members).map(([name, api]) => option(name, api)),
    validFor: /^[\w$]*$/,
  };
}
