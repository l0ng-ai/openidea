/** IDE-rendered plugin settings; every control edits the dialog's staged form. */
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { tx, VerbatimTextContext } from "@/platform/i18n";
import { choosePath } from "@/platform/choosePath";
import { executeAction } from "@/platform/actions";
import { ask } from "@/workbench/messages";
import {
  Button,
  Checkbox,
  CheckboxGroup,
  IconButton,
  Input,
  RadioGroup,
  SegmentedControl,
  Select,
  Slider,
  T,
  type ChoiceOption,
} from "@/ui";
import { ColorInput } from "@/ui/ColorInput";
import { registerSettingsPages, useSettingsForm, useSettingsPageFocus } from "@/workbench/contributions";
import { pluginsBackend } from "./backend";
import { pluginIconName } from "./pluginIcon";
import { localizeContributions, usePluginCatalogs } from "./pluginText";
import { itemsOf } from "./projection";
import { SecretsDetails, type SecretDecl } from "./secrets";
import { PERMISSIONS_FOCUS, SETTINGS_PAGE_ID, usePlugins } from "./store";
import styles from "./PluginSettings.module.css";

/** API 1.21: a label, hint and package icon for one `enum` value. */
interface SettingOption {
  value: string;
  label: string;
  description?: string | null;
  icon?: string | null;
  iconDark?: string | null;
}

export interface SettingSchema {
  key: string;
  type: "boolean" | "string" | "number" | "integer" | "array" | "object";
  title: string;
  description?: string | null;
  default: unknown;
  options?: string[] | null;
  multiline?: boolean;
  group?: string | null;
  /** A sample drawn in the setting's own style, e.g. the message a severity produces. */
  example?: { text: string; style: string } | null;
  items?: SettingSchema | null;
  properties?: SettingSchema[];
  /** API 1.21: `select` (an enum's default), `radio`, `segmented`, `slider`, `color` or `checkbox-list`. */
  presentation?: string | null;
  /** API 1.21: one per `options` value, in the same order. */
  enumOptions?: SettingOption[];
  minimum?: number | null;
  maximum?: number | null;
  step?: number | null;
  /** API 1.21: shown only while the page's setting `key` equals `equals` or one of `in`. */
  when?: { key: string; equals?: unknown; in?: unknown[] } | null;
  /** API 1.28: `"uri"` marks a string column as a `net:setting:` host source. */
  format?: string | null;
}

/** The icon of option `index` of a page setting's (or its list items') `enumOptions`. */
type IconOf = (index: number) => string | undefined;
const NO_ICONS: IconOf = () => undefined;

/** The registered option icons of each plugin's settings, by `<setting key>/<option index>`. */
const useSettingIcons = create<Record<string, ReadonlyMap<string, string>>>(() => ({}));

/** `settingIcon/<key>/<index>/<light|dark>` assets as registered icon names. */
function loadSettingIcons(pluginId: string): { dispose(): void } {
  let disposed = false;
  let loaded: ReadonlyMap<string, string> | null = null;
  void pluginsBackend()
    .assets(pluginId, "settingIcon/")
    .then((assets) => {
      if (disposed) return;
      const svg = new Map(assets);
      const icons = new Map<string, string>();
      for (const [id, light] of assets) {
        const m = /^settingIcon\/(.+)\/(\d+)\/light$/.exec(id);
        if (!m) continue;
        const dark = svg.get(`settingIcon/${m[1]}/${m[2]}/dark`) ?? null;
        icons.set(`${m[1]}/${m[2]}`, pluginIconName(pluginId, { light, dark }));
      }
      loaded = icons;
      useSettingIcons.setState({ [pluginId]: icons });
    })
    .catch((e: unknown) => console.warn(`plugin ${pluginId}: settings icons`, e));
  return {
    dispose() {
      disposed = true;
      if (loaded && useSettingIcons.getState()[pluginId] === loaded)
        useSettingIcons.setState((s) => {
          const next = { ...s };
          delete next[pluginId];
          return next;
        }, true);
    },
  };
}

/** The options of an enum setting, labelled by its `enumOptions` when it has them. */
function choicesOf(s: SettingSchema, iconOf: IconOf): ChoiceOption[] {
  return (s.options ?? []).map((value, i) => {
    const o = s.enumOptions?.[i];
    return o?.value === value
      ? { value, label: o.label, detail: o.description ?? undefined, icon: iconOf(i) }
      : { value, label: value };
  });
}

/** A slider's step: as declared, else 1 for integers and a hundredth of the range. */
function sliderStep(s: SettingSchema, min: number, max: number): number {
  return s.step ?? (s.type === "integer" ? 1 : (max - min) / 100);
}

const HEX6 = /^#[0-9a-f]{6}$/i;
interface SettingsAction {
  title: string;
  command: string;
  key?: string;
}
interface SettingsContent {
  properties: SettingSchema[];
  actions?: SettingsAction[];
}
interface SettingsPage extends SettingsContent {
  id: string;
  title: string;
}
export type SettingsGroup = "plugins" | "languages" | "tools";

export interface SettingsDecl extends SettingsContent {
  title: string;
  group?: SettingsGroup | null;
  pages?: SettingsPage[];
  /** Set when options have icons (`settingIcon/…` assets); changes with their SVGs. */
  iconRevision?: string;
}
type PluginSettings = Record<string, Record<string, unknown>>;

/** `null` removes an override, restoring its default. */
export function withPluginSetting(
  settings: PluginSettings | undefined,
  pluginId: string,
  key: string,
  value: unknown,
): PluginSettings {
  const own = { ...(settings?.[pluginId] ?? {}) };
  if (value === null) delete own[key];
  else own[key] = value;
  const next = { ...(settings ?? {}) };
  if (Object.keys(own).length) next[pluginId] = own;
  else delete next[pluginId];
  return next;
}

/**
 * Placement for non-default `[contributes.settings].group` values.
 * `order` sits after built-in pages in the same group (`Languages & Frameworks`: 388–406,
 * `Tools`: 590–607) so `buildPageTree`'s `Math.min` never hoists the group above earlier sections.
 */
const GROUP_PLACEMENT: Record<Exclude<SettingsGroup, "plugins">, { group: string; order: number; prefix: string }> = {
  languages: { group: "Languages & Frameworks", order: 410, prefix: "languages.plugin-" },
  tools: { group: "Tools", order: 610, prefix: "tools.plugin-" },
};

function settingsGroupOf(raw: unknown): SettingsGroup {
  return raw === "languages" || raw === "tools" ? raw : "plugins";
}

const projectedGroups = new Map<string, { group: SettingsGroup }>();

function currentSettingsGroup(pluginId: string): SettingsGroup {
  const projected = projectedGroups.get(pluginId);
  if (projected) return projected.group;
  const item = usePlugins.getState().ui.find((u) => u.point === "settings" && u.pluginId === pluginId);
  return settingsGroupOf((item?.decl as { group?: unknown } | undefined)?.group);
}

export const pluginSettingsPageId = (pluginId: string, group?: SettingsGroup) => {
  const slug = pluginId.replace(/\./g, "-");
  const placement = group && group !== "plugins" ? GROUP_PLACEMENT[group] : undefined;
  return placement ? `${placement.prefix}${slug}` : `plugins.${slug}`;
};
const pluginSettingsSubPageId = (pluginId: string, page: string, group?: SettingsGroup) =>
  `${pluginSettingsPageId(pluginId, group)}.settings:${page}`;

/**
 * `settings.open` / `settings.open-permissions`: Settings at the plugin's own node, one of its
 * declared sub-pages (optionally `#<settingKey>` to scroll to and focus a specific field), or
 * the Plugins page with its permissions in view.
 */
export function openPluginSettings(pluginId: string, page: string | null, permissions: boolean): void {
  // Settings may open in its own window: the target travels as `page#focus`.
  let target: string;
  if (permissions) {
    target = `${SETTINGS_PAGE_ID}#${PERMISSIONS_FOCUS}${pluginId}`;
  } else {
    const group = currentSettingsGroup(pluginId);
    if (page) {
      const hash = page.indexOf("#");
      const subPage = hash >= 0 ? page.slice(0, hash) : page;
      const focus = hash >= 0 ? page.slice(hash + 1) : "";
      const base = subPage ? pluginSettingsSubPageId(pluginId, subPage, group) : pluginSettingsPageId(pluginId, group);
      target = focus ? `${base}#${focus}` : base;
    } else {
      target = pluginSettingsPageId(pluginId, group);
    }
  }
  void executeAction("file.settings", target);
}

function ValueControl({
  s,
  value,
  set,
  label = s.title,
  cell = false,
  iconOf = NO_ICONS,
}: {
  s: SettingSchema;
  value: unknown;
  set(value: unknown): void;
  label?: string;
  cell?: boolean;
  iconOf?: IconOf;
}) {
  if (s.type === "array" && s.presentation === "checkbox-list")
    return (
      <VerbatimTextContext.Provider value={true}>
        <CheckboxGroup
          aria-label={label}
          values={Array.isArray(value) ? (value as string[]) : []}
          options={choicesOf(s.items!, iconOf)}
          onChange={set}
        />
      </VerbatimTextContext.Provider>
    );
  if (s.type === "array") return <ArrayControl s={s} value={value as unknown[]} set={set} />;
  // Titles and options come from the plugin, already in its own translation.
  return (
    <VerbatimTextContext.Provider value={true}>
      <ScalarControl s={s} value={value} set={set} label={label} cell={cell} iconOf={iconOf} />
    </VerbatimTextContext.Provider>
  );
}

function ScalarControl({
  s,
  value,
  set,
  label,
  cell,
  iconOf,
}: {
  s: SettingSchema;
  value: unknown;
  set(value: unknown): void;
  label: string;
  cell: boolean;
  iconOf: IconOf;
}) {
  if (s.type === "boolean")
    return <Checkbox checked={value === true} label={cell ? undefined : s.title} aria-label={label} onChange={set} />;
  if (s.options) {
    const choices = choicesOf(s, iconOf);
    if (s.presentation === "radio")
      return <RadioGroup aria-label={label} value={String(value)} options={choices} onChange={set} />;
    if (s.presentation === "segmented")
      return <SegmentedControl aria-label={label} value={String(value)} options={choices} onChange={set} />;
    return (
      <Select
        aria-label={label}
        value={String(value)}
        options={choices.map((c) => ({ ...c, verbatim: true, verbatimDetail: true }))}
        onChange={set}
      />
    );
  }
  if (s.presentation === "slider" && s.minimum != null && s.maximum != null)
    return (
      <Slider
        aria-label={label}
        value={typeof value === "number" ? value : s.minimum}
        min={s.minimum}
        max={s.maximum}
        step={sliderStep(s, s.minimum, s.maximum)}
        onChange={set}
      />
    );
  if (s.presentation === "color") return <ColorInput aria-label={label} value={String(value ?? "")} onChange={set} />;
  if (s.multiline && s.type === "string")
    return (
      <textarea
        className={styles.multiline}
        aria-label={label}
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value)}
      />
    );
  return (
    <Input
      aria-label={label}
      type={s.type === "string" ? "text" : "number"}
      step={s.step ?? (s.type === "integer" ? 1 : "any")}
      min={s.minimum ?? undefined}
      max={s.maximum ?? undefined}
      value={String(value ?? "")}
      onChange={(e) => {
        const raw = e.target.value;
        if (s.type === "string") set(raw);
        else if (raw.trim() && Number.isFinite(Number(raw)))
          set(s.type === "integer" ? Math.trunc(Number(raw)) : Number(raw));
      }}
    />
  );
}

function ArrayControl({ s, value, set }: { s: SettingSchema; value: unknown[]; set(value: unknown): void }) {
  const item = s.items!;
  const columns = item.type === "object" ? item.properties! : [item];
  const rows = Array.isArray(value) ? value : [];
  const update = (index: number, field: SettingSchema, next: unknown) =>
    set(
      rows.map((row, i) =>
        i !== index ? row : item.type === "object" ? { ...(row as Record<string, unknown>), [field.key]: next } : next,
      ),
    );
  const move = (index: number, delta: number) => {
    const next = [...rows];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    set(next);
  };
  return (
    <div className={styles.array}>
      <div className={styles.scroll}>
        <table aria-label={s.title}>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key}>{item.type === "object" ? c.title : s.title}</th>
              ))}
              <th>
                <T>Actions</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key}>
                    <ValueControl
                      s={c}
                      cell
                      label={`${s.title}: ${c.title} ${i + 1}`}
                      value={item.type === "object" ? (row as Record<string, unknown>)[c.key] : row}
                      set={(v) => update(i, c, v)}
                    />
                  </td>
                ))}
                <td>
                  <div className={styles.buttons}>
                    <IconButton
                      size="small"
                      icon="arrow-up"
                      title="Move Up"
                      disabled={i === 0}
                      onClick={() => move(i, -1)}
                    />
                    <IconButton
                      size="small"
                      icon="arrow-down"
                      title="Move Down"
                      disabled={i === rows.length - 1}
                      onClick={() => move(i, 1)}
                    />
                    <IconButton
                      size="small"
                      icon="trash"
                      title="Remove"
                      onClick={() => set(rows.filter((_, index) => index !== i))}
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Button
        className={styles.add}
        disabled={rows.length >= 1000}
        onClick={() => set([...rows, structuredClone(item.default)])}
      >
        <T>Add</T>
      </Button>
    </div>
  );
}

export function acceptsSettingValue(s: SettingSchema, value: unknown): boolean {
  if (s.type === "array")
    return (
      Array.isArray(value) &&
      value.length <= 1000 &&
      !!s.items &&
      value.every((v) => acceptsSettingValue(s.items!, v)) &&
      (s.presentation !== "checkbox-list" || new Set(value).size === value.length)
    );
  if (s.type === "object")
    return (
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === s.properties?.length &&
      s.properties.every((p) => acceptsSettingValue(p, (value as Record<string, unknown>)[p.key]))
    );
  if (s.type === "boolean") return typeof value === "boolean";
  if (s.type === "number" || s.type === "integer")
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (s.type !== "integer" || Number.isInteger(value)) &&
      (s.minimum == null || value >= s.minimum) &&
      (s.maximum == null || value <= s.maximum)
    );
  return (
    typeof value === "string" &&
    new TextEncoder().encode(value).length <= 65536 &&
    (!s.options || s.options.includes(value)) &&
    (s.presentation !== "color" || HEX6.test(value))
  );
}

/**
 * Whether a setting's `when` holds for the page's current values (and the setting it names is
 * shown itself); the host refuses conditions that name no setting of the page or form a cycle.
 */
function shownSettings(properties: SettingSchema[], values: Record<string, unknown> | undefined): Set<string> {
  const byKey = new Map(properties.map((s) => [s.key, s]));
  const shown = (s: SettingSchema, depth: number): boolean => {
    const target = s.when ? byKey.get(s.when.key) : undefined;
    if (!s.when || !target || depth > properties.length) return true;
    const stored = values?.[target.key];
    const value = acceptsSettingValue(target, stored) ? stored : target.default;
    const expected = s.when.in ?? [s.when.equals];
    return expected.some((v) => v === value) && shown(target, depth + 1);
  };
  return new Set(properties.filter((s) => shown(s, 0)).map((s) => s.key));
}

/** How long a host field waits after the last keystroke before it says the text is not a host. */
const HOST_ERROR_DELAY_MS = 500;

function SettingControl({
  pluginId,
  s,
  iconOf,
  actions,
  highlighted = false,
}: {
  pluginId: string;
  s: SettingSchema;
  iconOf: IconOf;
  actions?: SettingsAction[];
  highlighted?: boolean;
}) {
  const [invalid, setInvalid] = useState(false);
  const [invalidItem, setInvalidItem] = useState("");
  const [hostInvalid, setHostInvalid] = useState(false);
  const [folderInvalid, setFolderInvalid] = useState(false);
  const form = useSettingsForm();
  const all = form.useValue("plugins") as PluginSettings | undefined;
  const stored = all?.[pluginId]?.[s.key];
  const value = acceptsSettingValue(s, stored) ? stored : s.default;
  // A `net:setting:<key>` grant takes its host from this setting: the value is
  // checked when it is staged, and its host is asked about when it is applied
  // (#3809). Only granted transports are asked about.
  const transports = netSettingTransports(pluginId, s.key);
  const hasFsReadGrant = hasFsReadSettingGrant(pluginId, s.key);
  const hasFsReadDeclared = hasFsReadSettingDeclared(pluginId, s.key);
  const hasDerivedGrant = transports.length > 0 || hasFsReadGrant;
  const [initialRaw] = useState(() => netSettingPayload(stored));
  const applied = form.useExternal(`net-setting:${s.key}`, initialRaw, (raw) =>
    applyNetSettingValue(pluginId, s.key, transports, raw),
  );
  const appliedFolder = form.useExternal(`fs-read-setting:${s.key}`, initialRaw, (raw) =>
    applyFsReadSettingValue(pluginId, s.key, hasFsReadGrant, raw),
  );
  // What is typed into a host or folder field until it validates: `https:` on the
  // way to `https://…` is not one, and the field must not fall back to the staged value.
  const [draft, setDraft] = useState<string | null>(null);
  const [arrayDraft, setArrayDraft] = useState<unknown[] | null>(null);
  const [shownValue, setShownValue] = useState(value);
  if (hasDerivedGrant && shownValue !== value) {
    // Staged (the draft became valid) or changed elsewhere, e.g. Reset.
    setShownValue(value);
    setDraft(null);
    setArrayDraft(null);
    setHostInvalid(false);
    setFolderInvalid(false);
  }
  const hostCheck = useRef(0);
  // The check whose validation error is not shown yet, and its timer.
  const hostError = useRef<{ check: number; kind: "host" | "folder"; timer: ReturnType<typeof setTimeout> } | null>(
    null,
  );
  const cancelHostError = () => {
    if (hostError.current) clearTimeout(hostError.current.timer);
    hostError.current = null;
  };
  const showHostError = () => {
    const pending = hostError.current;
    cancelHostError();
    if (pending && pending.check === hostCheck.current) {
      if (pending.kind === "host") setHostInvalid(true);
      else setFolderInvalid(true);
    }
  };
  useEffect(() => cancelHostError, []);
  const handleChange = (v: unknown) => {
    const valid = acceptsSettingValue(s, v);
    setInvalid(!valid);
    // Keep the chosen value even when it equals the default: false and ""
    // are real plugin settings, not "remove the override".
    if (!valid) return;
    const check = ++hostCheck.current;
    cancelHostError();
    if (hasDerivedGrant && transports.length && (Array.isArray(v) || v === null)) {
      const raw = netSettingPayload(v);
      setArrayDraft(Array.isArray(v) ? v : []);
      if (netSettingEmpty(raw)) {
        setHostInvalid(false);
        setFolderInvalid(false);
        form.setMapEntry("plugins", [pluginId, s.key], v);
        applied.set(raw);
        return;
      }
      void pluginsBackend()
        .netSettingHost(pluginId, s.key, raw)
        .then(
          () => {
            if (check !== hostCheck.current) return;
            setHostInvalid(false);
            form.setMapEntry("plugins", [pluginId, s.key], v);
            applied.set(raw);
          },
          (error: unknown) => {
            if (check !== hostCheck.current) return;
            // Empty URI cells are valid: the row is staged and holds no host.
            if (String(error).includes("holds no host")) {
              setHostInvalid(false);
              form.setMapEntry("plugins", [pluginId, s.key], v);
              applied.set(raw);
              return;
            }
            setInvalidItem(/item (\d+)/.exec(String(error))?.[1] ?? "");
            cancelHostError();
            hostError.current = { check, kind: "host", timer: setTimeout(showHostError, HOST_ERROR_DELAY_MS) };
          },
        );
      return;
    }
    if (!hasDerivedGrant || typeof v !== "string") {
      setHostInvalid(false);
      setFolderInvalid(false);
      form.setMapEntry("plugins", [pluginId, s.key], v);
      if (transports.length && v === null) applied.set(""); // cleared: forget on apply
      if (hasFsReadGrant && v === null) appliedFolder.set(""); // cleared: forget on apply
      return;
    }
    setDraft(v);
    if (v.trim() === "") {
      setHostInvalid(false);
      setFolderInvalid(false);
      form.setMapEntry("plugins", [pluginId, s.key], v);
      if (transports.length) applied.set(v); // cleared: forget on apply
      if (hasFsReadGrant) appliedFolder.set(v); // cleared: forget on apply
      return;
    }
    if (transports.length) {
      // A host value is refused before it is staged; only the answer about
      // the latest text counts. The error waits for a pause in typing.
      void pluginsBackend()
        .netSettingHost(pluginId, s.key, v.trim())
        .then(
          () => {
            if (check !== hostCheck.current) return;
            setHostInvalid(false);
            form.setMapEntry("plugins", [pluginId, s.key], v);
            applied.set(v);
          },
          (error: unknown) => {
            if (check !== hostCheck.current) return;
            setInvalidItem(/item (\d+)/.exec(String(error))?.[1] ?? "");
            cancelHostError();
            hostError.current = { check, kind: "host", timer: setTimeout(showHostError, HOST_ERROR_DELAY_MS) };
          },
        );
      return;
    }
    // A folder path value is validated before staging; invalid paths wait for a pause in typing.
    void pluginsBackend()
      .fsReadSettingPath(pluginId, s.key, v.trim())
      .then(
        () => {
          if (check !== hostCheck.current) return;
          setFolderInvalid(false);
          form.setMapEntry("plugins", [pluginId, s.key], v);
          appliedFolder.set(v);
        },
        () => {
          if (check !== hostCheck.current) return;
          cancelHostError();
          hostError.current = { check, kind: "folder", timer: setTimeout(showHostError, HOST_ERROR_DELAY_MS) };
        },
      );
  };
  const control =
    hasFsReadDeclared && s.type === "string" && !s.options?.length && !s.multiline ? (
      <div className={styles.pathRow}>
        <ValueControl s={s} value={draft ?? value} iconOf={iconOf} set={handleChange} />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          onClick={() => {
            const current = typeof (draft ?? value) === "string" ? String(draft ?? value).trim() : "";
            void choosePath({
              directory: true,
              title: s.title,
              defaultPath: current || undefined,
            }).then((picked) => {
              if (picked) handleChange(picked);
            });
          }}
        />
      </div>
    ) : (
      <ValueControl s={s} value={draft ?? arrayDraft ?? value} iconOf={iconOf} set={handleChange} />
    );
  const input = s.example ? (
    <div className={styles.exampleRow}>
      {control}
      <span className={styles.example} data-style={s.example.style}>
        {s.example.text}
      </span>
    </div>
  ) : (
    control
  );
  return (
    <div
      className={highlighted ? `${styles.field} ${styles.fieldFocused}` : styles.field}
      data-setting-key={s.key}
      // Leaving the field shows a pending host error at once.
      onBlur={() => {
        if (hostError.current) showHostError();
      }}
    >
      {s.type !== "boolean" && <span>{s.title}</span>}
      {actions ? (
        <div className={styles.actionRow}>
          <div className={styles.actionInput}>{input}</div>
          <ActionButtons pluginId={pluginId} actions={actions} />
        </div>
      ) : (
        input
      )}
      {s.description && <div className={styles.description}>{s.description}</div>}
      {invalid && (
        <p role="alert" className={styles.error}>
          <T>The value exceeds this setting’s limits.</T>
        </p>
      )}
      {hostInvalid && (
        <p role="alert" className={styles.error}>
          {invalidItem && `#${invalidItem}: `}
          <T>Enter a host (example.com) or a URL (https://example.com/).</T>
        </p>
      )}
      {folderInvalid && (
        <p role="alert" className={styles.error}>
          <T>Enter an absolute folder path (or ~/…).</T>
        </p>
      )}
    </div>
  );
}

/** Whether the plugin declares `fs.read:setting:<key>` for this settings key. */
function hasFsReadSettingDeclared(pluginId: string, key: string): boolean {
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
  return (plugin?.capabilities ?? []).some((cap) => cap.id === `fs.read:setting:${key}`);
}

/** Whether the plugin has a granted `fs.read:setting:<key>` capability for this settings key. */
function hasFsReadSettingGrant(pluginId: string, key: string): boolean {
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
  return (plugin?.capabilities ?? []).some((cap) => cap.id === `fs.read:setting:${key}` && cap.granted);
}

/** The transports (`false`: HTTPS/loopback, `true`: plain HTTP) of the
 * plugin's granted `net:setting:<key>` grants for this settings key. */
function netSettingTransports(pluginId: string, key: string): boolean[] {
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
  const transports: boolean[] = [];
  for (const cap of plugin?.capabilities ?? []) {
    const match = /^(net(?:\.http)?):setting:(.+)$/.exec(cap.id);
    if (match?.[2] === key && cap.granted) transports.push(match[1] === "net.http");
  }
  return transports;
}

/** The staged `net:setting:` payload: a string setting's text, or a JSON array. */
function netSettingPayload(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return JSON.stringify(value);
  return "";
}

function netSettingEmpty(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (!value.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

/**
 * The value was applied in Settings: the host it names is approved here or
 * never — Deny is the default, and a value that arrives any other way stays
 * pending in the plugin's permissions. Clearing the setting forgets the
 * approval (#3809).
 */
async function applyNetSettingValue(
  pluginId: string,
  key: string,
  transports: boolean[],
  raw: unknown,
): Promise<string> {
  const value = typeof raw === "string" ? raw.trim() : netSettingPayload(raw);
  const backend = pluginsBackend();
  if (netSettingEmpty(value) || !transports.length) {
    for (const http of transports) await backend.forgetNetSetting(pluginId, key, http);
    return value;
  }
  let hosts: string[];
  try {
    hosts = (await backend.netSettingHost(pluginId, key, value)).split(" ").filter(Boolean);
  } catch (error) {
    if (!String(error).includes("holds no host")) throw error;
    for (const http of transports) await backend.forgetNetSetting(pluginId, key, http);
    return value;
  }
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
  const name = plugin?.name ?? pluginId;
  for (const http of transports) {
    const approved = new Set(
      plugin?.netSettings.filter((n) => n.setting === key && n.http === http).map((n) => n.host),
    );
    for (const previous of approved) {
      if (previous && !hosts.includes(previous)) await backend.forgetNetSetting(pluginId, key, http, previous);
    }
    const pending = hosts.filter((host) => !approved.has(host));
    if (!pending.length) continue;
    const host = pending.join(", ");
    const answer = await ask({
      title: tx`Allow ${name} to connect to ${host}?`,
      body: [
        tx`This host comes from the plugin's “${key}” setting.`,
        " ",
        http
          ? tx("The connection is unencrypted HTTP: anyone on the network can read it.")
          : tx("This allows this exact host on any port; subdomains need separate permission."),
        " ",
        tx("Deny leaves the host unapproved; you can approve it any time in the plugin's permissions."),
      ],
      buttons: [
        { id: "allow", label: http ? tx("Allow unencrypted HTTP") : tx("Allow") },
        { id: "deny", label: tx("Deny"), primary: true },
      ],
      cancel: false,
      icon: "question",
    });
    if (answer.button === "allow") {
      for (const item of pending) await backend.approveNetSetting(pluginId, key, http, item);
    } else if (!approved.size) {
      // No retained approvals: drop any old host still held by the running actor.
      await backend.forgetNetSetting(pluginId, key, http);
    }
  }
  return value;
}

/**
 * The folder path was applied in Settings: it is approved here or stays pending
 * in the plugin's permissions, with Deny as the default. Clearing the setting
 * forgets the approval (#13621).
 */
async function applyFsReadSettingValue(pluginId: string, key: string, granted: boolean, raw: unknown): Promise<string> {
  const value = typeof raw === "string" ? raw.trim() : "";
  const backend = pluginsBackend();
  if (!granted) return value;
  if (!value) {
    await backend.forgetFsReadSetting(pluginId, key);
    return value;
  }
  const folderPath = await backend.fsReadSettingPath(pluginId, key, value);
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
  const existing = (plugin?.fsReadSettings ?? []).find((entry) => entry.setting === key);
  if (existing?.path === folderPath) return value;
  const name = plugin?.name ?? pluginId;
  const answer = await ask({
    title: tx`Allow ${name} to read files under ${folderPath}?`,
    body: [
      tx`This folder comes from the plugin's “${key}” setting.`,
      " ",
      tx("The plugin will be able to read any file inside this folder, outside the project."),
      " ",
      tx("Deny leaves the folder unapproved; you can approve it any time in the plugin's permissions."),
    ],
    buttons: [
      { id: "allow", label: tx("Allow") },
      { id: "deny", label: tx("Deny"), primary: true },
    ],
    cancel: false,
    icon: "warning",
  });
  if (answer.button === "allow") await backend.approveFsReadSetting(pluginId, key, folderPath);
  // A running plugin keeps the folder approved before until its approval is dropped.
  else await backend.forgetFsReadSetting(pluginId, key);
  return value;
}

function PageAction({ pluginId, action }: { pluginId: string; action: SettingsAction }) {
  const form = useSettingsForm();
  const lock = useRef(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (lock.current) return;
    lock.current = true;
    setRunning(true);
    setError(null);
    try {
      if (!(await form.apply())) throw new Error(tx`Could not apply settings.`);
      await pluginsBackend().runCommand(pluginId, action.command, null, null, [], form.scope);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      lock.current = false;
      setRunning(false);
    }
  };
  return (
    <div className={styles.pageAction}>
      <Button disabled={running} onClick={() => void run()}>
        <span>{action.title}</span>
      </Button>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
    </div>
  );
}

function ActionButtons({ pluginId, actions }: { pluginId: string; actions: SettingsAction[] }) {
  return actions.map((action, index) => <PageAction key={index} pluginId={pluginId} action={action} />);
}

function settingsPage(pluginId: string, page: SettingsContent) {
  const byKey = new Map<string | undefined, SettingsAction[]>();
  for (const action of page.actions ?? []) {
    if (!byKey.has(action.key)) byKey.set(action.key, []);
    byKey.get(action.key)!.push(action);
  }
  const footer = byKey.get(undefined);
  const conditional = page.properties.some((s) => s.when);
  return function PluginSettingsPage() {
    const pageRef = useRef<HTMLDivElement>(null);
    const { focus, consume } = useSettingsPageFocus();
    const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
    const form = useSettingsForm();
    const all = form.useValue("plugins") as PluginSettings | undefined;
    const icons = useSettingIcons((s) => s[pluginId]);
    const shown = conditional ? shownSettings(page.properties, all?.[pluginId]) : null;

    useEffect(() => {
      if (!focus) return;
      const fields = pageRef.current?.querySelectorAll<HTMLElement>("[data-setting-key]");
      const target = fields ? Array.from(fields).find((el) => el.dataset.settingKey === focus) : undefined;
      if (!target) return;
      consume();
      setHighlightedKey(focus);
      target.scrollIntoView({ block: "center", inline: "nearest" });
      const raf = requestAnimationFrame(() => {
        target.querySelector<HTMLElement>("input, select, textarea, button")?.focus({ preventScroll: true });
      });
      const timer = window.setTimeout(() => {
        setHighlightedKey((cur) => (cur === focus ? null : cur));
      }, 2200);
      return () => {
        cancelAnimationFrame(raf);
        window.clearTimeout(timer);
      };
    }, [focus, consume]);

    const groups = new Map<string, SettingSchema[]>();
    for (const s of page.properties) {
      if (shown && !shown.has(s.key)) continue; // hidden, not disabled, while its condition is false
      const key = s.group ?? "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(s);
    }
    const tables = page.properties.some((s) => s.type === "array" && s.presentation !== "checkbox-list");
    return (
      <div ref={pageRef} className={`${styles.page} ${tables ? "" : styles.scalars}`}>
        <p className={styles.description}>
          <T>Settings of the plugin; projects can override them.</T>
        </p>
        {[...groups].map(([title, properties]) => (
          <section key={title} className={styles.group}>
            {title && <h3>{title}</h3>}
            {properties.map((s) => (
              <SettingControl
                key={s.key}
                pluginId={pluginId}
                s={s}
                iconOf={icons ? (i) => icons.get(`${s.key}/${i}`) : NO_ICONS}
                actions={byKey.get(s.key)}
                highlighted={highlightedKey === s.key}
              />
            ))}
          </section>
        ))}
        {page.actions?.some((action) => !shown || action.key === undefined || shown.has(action.key)) && (
          <p className={styles.description}>
            <T>Running an action applies pending settings first.</T>
          </p>
        )}
        {footer && (
          <div className={styles.buttons}>
            <ActionButtons pluginId={pluginId} actions={footer} />
          </div>
        )}
        <PluginSecrets pluginId={pluginId} />
      </div>
    );
  };
}

function keywords(page: SettingsContent): string[] {
  const fieldWords = (s: SettingSchema): string[] => [
    s.key,
    s.title,
    s.description ?? "",
    s.group ?? "",
    ...(s.options ?? []),
    ...(s.enumOptions ?? []).flatMap((o) => [o.label, o.description ?? ""]),
    ...(s.items ? fieldWords(s.items) : []),
    ...(s.properties ?? []).flatMap(fieldWords),
  ];
  return [...page.properties.flatMap(fieldWords), ...(page.actions ?? []).map((a) => a.title)];
}

/**
 * The plugin's `[[contributes.secrets]]` on its Settings page: a password
 * field per secret, which is where users look for an API key. The plugin
 * details page lists the same fields.
 */
function PluginSecrets({ pluginId }: { pluginId: string }) {
  const ui = usePlugins((s) => s.ui);
  const catalogs = usePluginCatalogs((s) => s.catalogs);
  const plugin = usePlugins((s) => s.plugins.find((p) => p.id === pluginId));
  const items = useMemo(
    () => (plugin ? itemsOf<SecretDecl>(localizeContributions(ui, catalogs), "secrets", pluginId) : []),
    [ui, catalogs, pluginId, plugin],
  );
  if (!plugin || !items.length) return null;
  return (
    <section className={styles.group}>
      <h3>
        <T>Secrets</T>
      </h3>
      <SecretsDetails plugin={plugin} items={items} />
    </section>
  );
}

export function projectSettings(pluginId: string, decl: SettingsDecl): () => void {
  const group = settingsGroupOf(decl.group);
  const id = pluginSettingsPageId(pluginId, group);
  const placement = group !== "plugins" ? GROUP_PLACEMENT[group] : undefined;
  const pages = decl.pages ?? [];
  const icons = decl.iconRevision ? loadSettingIcons(pluginId) : null;
  const entry = { group };
  projectedGroups.set(pluginId, entry);
  const unregister = registerSettingsPages([
    {
      id,
      title: decl.title,
      ...(placement ? { group: placement.group, order: placement.order } : {}),
      projectScope: true,
      keywords: ["plugin", pluginId, ...keywords(decl)],
      component: pages.length ? undefined : settingsPage(pluginId, decl),
    },
    // In the manifest's order, not alphabetically by title.
    ...pages.map((p, i) => ({
      id: pluginSettingsSubPageId(pluginId, p.id, group),
      title: p.title,
      order: i,
      projectScope: true,
      keywords: [pluginId, decl.title, ...keywords(p)],
      component: settingsPage(pluginId, p),
    })),
  ]);
  return () => {
    unregister();
    icons?.dispose();
    if (projectedGroups.get(pluginId) === entry) projectedGroups.delete(pluginId);
  };
}
