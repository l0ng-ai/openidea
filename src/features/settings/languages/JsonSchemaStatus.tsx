import { useEffect, useRef } from "react";
import { create } from "zustand";
import { onEditorEvent, useEditorRegistry, whenSynced } from "@/editor/api";
import { onServerSettled } from "@/editor/lsp/availability";
import { executeAction, registerActions } from "@/platform/actions";
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { call, commands, isErrorKind } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { basename, relativePath, useProject } from "@/platform/project";
import { BarButton, Menu, type MenuItem } from "@/ui";
import { notifications, registerStatusItem } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import { validateJsonSchemas, type JsonSchemaMappingValid } from "../model/schema";
import {
  assigned,
  excludesByGlob,
  filePattern,
  isAssigned,
  isUnnamedSchema,
  mappingsInEffect,
  ownSchema,
  schemaLabel,
  unassigned,
} from "./jsonSchemaChoice";

const PAGE = "languages.jsonSchemas";

/** The schemas the language server last reported for a document. */
interface Status {
  doc: number;
  schemas: string[];
}

const usePopup = create<{ open: boolean; status: Status | null }>(() => ({ open: false, status: null }));
const close = () => usePopup.setState({ open: false });
const reset = () => usePopup.setState({ open: false, status: null });

const hasSchemas = (language: string) => ["json", "jsonc", "yaml"].includes(language);

/** Whether the widget is on screen, read straight from the stores (the action runs outside a render). */
function popupShown(): boolean {
  const active = useEditorRegistry.getState().active;
  return !!active && hasSchemas(active.ctx.language) && usePopup.getState().status?.doc === active.ctx.doc;
}

/** The YAML server loads its schemas after it has started or been configured, without a word when it is done. */
const ASK_AGAIN_MS = [300, 2000, 5000];

/** Writes the mappings `change` makes of the current ones, unless another project was opened meanwhile. */
async function save(root: string, change: (mappings: JsonSchemaMappingValid[]) => JsonSchemaMappingValid[]) {
  const { project, settings: current } = useProject.getState();
  if (project?.root !== root) return;
  try {
    const next = change(validateJsonSchemas(current?.jsonSchemas));
    const settings = await call(commands.settingsSet("project", "jsonSchemas", JSON.stringify(next)));
    if (useProject.getState().project === project) useProject.setState({ settings });
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot change the JSON schema mappings", body: String(e) });
  }
}

function JsonSchemaStatus() {
  const root = useProject((s) => s.project?.root);
  const linked = useProject((s) => s.project?.workspace?.projects);
  const configured = useProject((s) => s.settings?.jsonSchemas);
  const active = useEditorRegistry((s) => (s.active && hasSchemas(s.active.ctx.language) ? s.active : null));
  const doc = active?.ctx.doc;
  const language = active?.ctx.language;
  const view = active?.view;
  const status = usePopup((s) => s.status);
  const open = usePopup((s) => s.open);
  const anchor = useRef<HTMLButtonElement>(null);
  const asked = useRef(configured);
  // A widget hidden from the status bar leaves the action nothing to open.
  useEffect(() => reset, [root]);
  // The menu belongs to the focused file.
  useEffect(() => close, [doc]);
  useEffect(() => {
    if (!root || doc === undefined || !language || !view) return;
    // The server answers by the old mappings until it has the new ones.
    const reconfigured = asked.current !== configured;
    asked.current = configured;
    let own = ownSchema(language, view.state.doc.toString());
    let live = true;
    let sequence = 0;
    let timers: ReturnType<typeof setTimeout>[] = [];
    let edited: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const request = ++sequence;
      try {
        await whenSynced(view);
        const schemas = await call(commands.lspDocumentSchemas(doc));
        if (live && sequence === request) usePopup.setState({ status: { doc, schemas } });
      } catch (e) {
        // No server checks this document. After another failure, such as a schema that takes
        // too long to load, the last answer stays: its menu is the way to another schema.
        if (!live || sequence !== request) return;
        if (isErrorKind(e, "unavailable")) usePopup.setState({ status: null });
        else if (usePopup.getState().status?.doc !== doc) usePopup.setState({ status: { doc, schemas: [] } });
      }
    };
    const schedule = () => {
      timers.forEach(clearTimeout);
      timers = ASK_AGAIN_MS.map((ms, i) =>
        setTimeout(() => {
          // The YAML server may download the schema for each answer.
          const found = usePopup.getState().status?.schemas.length;
          if (!i || reconfigured || !found) void refresh();
        }, ms),
      );
    };
    void refresh();
    schedule();
    const off = [
      onServerSettled(schedule),
      // `$schema` may have been typed.
      onEditorEvent((e) => {
        if (e.type !== "docChanged" || e.doc !== doc) return;
        clearTimeout(edited);
        edited = setTimeout(() => {
          const now = ownSchema(language, view.state.doc.toString());
          if (now === own) return;
          own = now;
          void refresh();
        }, 500);
      }),
    ];
    return () => {
      live = false;
      timers.forEach(clearTimeout);
      clearTimeout(edited);
      off.forEach((dispose) => dispose());
    };
  }, [root, doc, language, view, configured]);
  if (!root || !active || !status || status.doc !== doc) return null;

  const { path } = active.ctx;
  const { schemas } = status;
  const inside = isSameOrInside(path, root);
  // A linked project's files follow its own settings.
  const member = linked?.find((dir) => !isSameOrInside(root, dir) && isSameOrInside(path, dir));
  const mappings = inside && !member ? validateJsonSchemas(configured) : [];
  const pattern = filePattern(relativePath(root, path));
  const current = mappingsInEffect(mappings, schemas, pattern, root);
  const nameOf = (schema: string) => (isUnnamedSchema(schema) ? tx("Built-in schema") : schemaLabel(schema));
  const label = current[0]?.name || (schemas[0] ? nameOf(schemas[0]) : tx("No JSON schema"));

  const items = (): MenuItem[] => {
    const locked = member
      ? tx`Set in the settings of the linked project ${basename(member)}`
      : !inside
        ? tx("The file is outside the project")
        : ownSchema(active.ctx.language, active.view.state.doc.toString()) !== null
          ? tx("Set by $schema in the file")
          : null;
    const assign = (schema: string) =>
      void save(root, (all) => assigned(all, schema, pattern, mappingsInEffect(all, schemas, pattern, root), root));
    return [
      { kind: "header", label: "JSON Schema" },
      ...(locked ? [{ kind: "header", label: locked, verbatim: true } satisfies MenuItem] : []),
      ...mappings
        .filter((m) => m.schema.trim())
        .map((m): MenuItem => ({
          label: m.name || schemaLabel(m.schema),
          verbatim: true,
          checked: current.includes(m),
          disabled: !!locked || excludesByGlob(m, pattern),
          run: () => assign(m.schema),
        })),
      {
        label: "Automatic",
        checked: !locked && !isAssigned(mappings, pattern),
        disabled: !!locked,
        run: () => void save(root, (all) => unassigned(all, pattern)),
      },
      { kind: "separator" },
      {
        label: "Select Schema File…",
        disabled: !!locked,
        run: async () => {
          const picked = await choosePath({ directory: false, title: tx("Select Schema File"), defaultPath: root });
          if (picked) assign(relativePath(root.replaceAll("\\", "/"), picked.replaceAll("\\", "/")));
        },
      },
      {
        label: "Enter Schema URL…",
        disabled: !!locked,
        run: async () => {
          const url = await promptInput({
            title: tx("JSON Schema URL"),
            label: tx("URL:"),
            placeholder: "https://example.com/app.schema.json",
            validate: (value) =>
              /^https?:\/\/[^\s/]+\S*$/i.test(value.trim()) ? null : tx("Enter an http or https URL"),
          });
          if (url) assign(url);
        },
      },
      { kind: "separator" },
      { label: "Edit Schema Mappings…", run: () => void executeAction("file.settings", PAGE) },
    ];
  };
  return (
    <>
      <BarButton
        ref={anchor}
        tooltip={
          schemas.length
            ? schemas.map((s) => (isUnnamedSchema(s) ? nameOf(s) : s)).join("\n")
            : tx("No JSON schema applies to this file")
        }
        aria-label={tx`JSON Schema: ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => void executeAction("jsonSchema.popup")}
      >
        {schemas.length > 1 ? `${label} +${schemas.length - 1}` : label}
      </BarButton>
      {open && (
        <Menu open onClose={close} anchor={anchor} placement="top-end" items={items()} aria-label="JSON Schema" />
      )}
    </>
  );
}

export function activateJsonSchemaStatus(): () => void {
  const dispose = [
    registerStatusItem({
      id: "jsonSchema.status",
      title: "JSON Schema",
      align: "right",
      priority: 88,
      component: JsonSchemaStatus,
    }),
    registerActions([
      {
        id: "jsonSchema.popup",
        title: "Select JSON Schema",
        category: "Settings",
        keywords: ["json schema mapping", "yaml schema", "$schema"],
        when: "projectOpen",
        run: () =>
          popupShown() ? usePopup.setState((s) => ({ open: !s.open })) : void executeAction("file.settings", PAGE),
      },
    ]),
  ];
  return () => {
    reset();
    dispose.reverse().forEach((d) => d());
  };
}
