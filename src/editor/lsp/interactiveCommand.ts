import type { CodeAction, CommandForm, FormAnswer, FormField, FormFieldType, IdeError } from "@/bindings";
import { call, commands, IpcError, isErrorKind, nextRequestId } from "@/platform/ipc";
import { editorService } from "@/workbench/contributions";
import { pickItems, promptInput } from "@/workbench/inputDialogs";
import { ask } from "@/workbench/messages";
import { tx } from "@/platform/i18n";
import { choosePath, chooseSavePath } from "@/platform/choosePath";
import { basename, dirname, useProject } from "@/platform/project";
import { ipcPath, pathToFileUri } from "@/platform/paths";
import { lspRequest } from "./lsp";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: IdeError };

async function request<T>(title: string, run: (id: number) => Promise<Result<T>>, signal?: AbortSignal): Promise<T> {
  const id = nextRequestId();
  const dismiss = new AbortController();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void commands.cancelRequest(id).catch(() => {});
  };
  if (signal?.aborted) throw new IpcError({ kind: "cancelled", message: "cancelled" });
  signal?.addEventListener("abort", cancel, { once: true });
  // The input dialog already provides Cancel while validating an answer.
  const timer = signal
    ? undefined
    : setTimeout(() => {
        void ask({ title, body: tx("Waiting for language server…"), buttons: [], signal: dismiss.signal }).then((r) => {
          if (r.button === "cancel") cancel();
        });
      }, 400);
  try {
    const result = await lspRequest(
      () => run(id),
      () => !cancelled,
    );
    if (cancelled) throw new IpcError({ kind: "cancelled", message: "cancelled" });
    return result;
  } finally {
    clearTimeout(timer);
    dismiss.abort();
    signal?.removeEventListener("abort", cancel);
  }
}

/** The field's `default`/`formAnswers` value as the picker's initial item, or null. */
function initialOf(form: CommandForm, field: FormField): string | null {
  return form.formAnswers.find((a) => a.id === field.id)?.value ?? field.default ?? null;
}

async function fetchEnumEntries(
  title: string,
  doc: number,
  server: number,
  type: Extract<FormFieldType, { kind: "lazyEnum" }>,
  query: string,
  signal: AbortSignal,
): Promise<{ key: string; label: string; description?: string | null }[]> {
  const entries = await request(
    title,
    (r) => commands.lspResolveEnum(r, doc, server, { source: type.source, config: type.config ?? null, query }),
    signal,
  );
  return entries.map((e) => ({ key: e.value, label: e.description || e.value }));
}

type FileInput = Extract<FormFieldType, { kind: "file" }>;
const NEW = 1;
const EXISTING = 2;
const FILE = 1;
const DIRECTORY = 2;

async function pickFileUri(field: FormField, type: FileInput): Promise<string | null> {
  const directory = !(type.type & FILE) && !!(type.type & DIRECTORY);
  const options = {
    title: field.description,
    defaultPath: useProject.getState().project?.root,
    filters: !directory && type.filters?.length ? [{ name: field.description, extensions: type.filters }] : undefined,
  };
  // gopls Move Declaration leaves existence at zero, allowing either an existing or a new file.
  const picked =
    directory || type.existence === EXISTING
      ? await choosePath({ ...options, directory })
      : await chooseSavePath(options);
  return picked ? pathToFileUri(ipcPath(picked)) : null;
}

/** Check the host's project roots for picker answers and for edited URIs after a rejection. */
async function fileError(uri: string, type: FileInput): Promise<string | null> {
  let path: string;
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:" || url.search || url.hash) return tx("Invalid file name");
    path = decodeURIComponent(url.pathname);
    if (url.host) path = "//" + url.host + path;
    else if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  } catch {
    return tx("Invalid file name");
  }
  if (type.filters?.length && !type.filters.some((ext) => path.endsWith("." + ext))) return tx("Invalid file name");
  try {
    const result = await commands.fsCanonicalize(path);
    if (result.status === "error") {
      if (type.existence === EXISTING || !isErrorKind(result.error, "notFound")) return result.error.message;
      // The leaf does not exist yet. Its parent must resolve inside the project.
      await call(commands.fsCanonicalize(dirname(path)));
    } else if (type.existence === NEW) {
      const effectiveName = basename(path);
      return tx`${effectiveName} already exists.`;
    }
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * One answer for `field` of `form`: the input kind's own control (text field, picker, file
 * chooser) with the server's validation. Re-asks while the server rejects the answer; null
 * when the user cancels.
 */
async function collectAnswer(
  title: string,
  doc: number,
  server: number,
  form: CommandForm,
  field: FormField,
): Promise<{ form: CommandForm; value: string } | null> {
  const type = field.type;
  const submit = async (value: string, signal?: AbortSignal): Promise<CommandForm | null> => {
    const answers = form.formAnswers.filter((a) => a.id !== field.id);
    answers.push({ id: field.id, value });
    return request(title, (r) => commands.lspResolveCommand(r, doc, server, form.command, answers), signal);
  };
  if (type.kind === "string") {
    let next: CommandForm | null = form;
    const value = await promptInput({
      title: field.description,
      label: field.description,
      initial: initialOf(form, field) ?? "",
      error: field.error ?? undefined,
      validate: (v) => (field.required && !v.trim() ? tx("Value must not be empty") : null),
      submit: async (value, signal) => {
        next = await submit(value, signal);
        return next?.formFields.find((f) => f.id === field.id)?.error ?? null;
      },
    });
    return value !== null && next ? { form: next, value } : null;
  }
  let error = field.error ?? null;
  // The last answer the server rejected, so the file correction round can pre-fill it.
  let correction: string | null = null;
  for (;;) {
    let value: string | null = null;
    if (type.kind === "enum") {
      const items = type.entries.map((e: { value: string; description: string }) => ({
        key: e.value,
        label: e.description || e.value,
      }));
      const picked =
        // oxlint-disable-next-line no-await-in-loop -- a rejected answer re-asks the same field; the next round only exists after this one is validated
        await pickItems({
          title: field.description,
          items,
          multiple: false,
          filter: true,
          error: error ?? undefined,
          verbatim: true,
        });
      value = picked?.[0] ?? null;
    } else if (type.kind === "lazyEnum") {
      // oxlint-disable-next-line no-await-in-loop -- the correction round re-asks after the server rejects this answer
      const chosen = await pickItems({
        title: field.description,
        items: [],
        multiple: false,
        verbatim: true,
        error: error ?? undefined,
        fetch: (query, signal) => fetchEnumEntries(title, doc, server, type, query, signal),
      });
      value = chosen?.[0] ?? null;
    } else if (type.kind === "file") {
      value = error
        ? // A rejected URI is corrected as text; the picker cannot show the server's error.
          // oxlint-disable-next-line no-await-in-loop -- the correction round re-asks after the server rejects this answer
          await promptInput({
            title: field.description,
            label: field.description,
            initial: correction ?? initialOf(form, field) ?? "",
            error,
            validate: (v) => (field.required && !v.trim() ? tx("Value must not be empty") : null),
          })
        : // oxlint-disable-next-line no-await-in-loop -- the correction round re-asks after the server rejects this answer
          await pickFileUri(field, type);
    }
    if (value === null) return null;
    if (type.kind === "file") {
      // oxlint-disable-next-line no-await-in-loop -- check every corrected URI before submitting it
      error = await fileError(value, type);
      if (error) {
        correction = value;
        continue;
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- the validation answers the round's prompt; the loop only continues on a rejection
    const next = await submit(value);
    if (!next) return null;
    error = next.formFields.find((f) => f.id === field.id)?.error ?? null;
    if (!error) return { form: next, value };
    form = next;
    correction = value;
  }
}

const MAX_FORM_ROUNDS = 32;

/** Interactive resolution starts on invocation only, never while rendering a preview. */
export async function runInteractiveCodeAction(doc: number, selected: CodeAction): Promise<boolean> {
  let action = selected;
  // A lazy action may carry a follow-up command beside its unresolved edit (vtsls' refactorings).
  if (!action.edit && (!action.command || action.data != null))
    action = await lspRequest(() => commands.lspResolveCodeAction(doc, action));
  let answers: FormAnswer[] = [];
  if (action.command) {
    let form = await request(action.title, (r) =>
      commands.lspResolveCommand(r, doc, action.server, action.command!, answers),
    );
    let previous: string | undefined;
    let rounds = 0;
    while (form?.formFields.length) {
      const current: CommandForm = form;
      // gopls returns the entire form until every answer is valid, including accepted fields.
      const field = current.formFields.find((f) => f.error || !current.formAnswers.some((a) => a.id === f.id));
      if (!field) break;
      if ((field.id === previous && !field.error) || ++rounds > MAX_FORM_ROUNDS) throw new Error(tx("Command failed"));
      previous = field.id;
      // oxlint-disable-next-line no-await-in-loop -- each prompt's answers feed the next form request; user prompts must be sequential
      const collected = await collectAnswer(action.title, doc, action.server, current, field);
      if (!collected) return false;
      form = collected.form;
    }
    if (form) {
      answers = form.formAnswers;
      action = { ...action, command: form.command };
    }
  }
  const created = await request(action.title, (r) => commands.lspExecuteCodeAction(r, doc, action, answers));
  if (created[0]) await editorService().openFile(created[0]);
  return true;
}
