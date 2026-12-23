/** New › Resource Bundle: a base name and the locales to create properties files for. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename, relativePath, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { Checkbox, Chip, Dialog, Input, T } from "@/ui";
import {
  bundleLocales,
  createBundle,
  localeSuffix,
  namesIn,
  parseLocales,
  planBundle,
  splitLocales,
} from "./resourceBundle";
import styles from "./ResourceBundleDialog.module.css";

const useResourceBundle = create<{ directory: string | null; seq: number }>(() => ({ directory: null, seq: 0 }));

export function openResourceBundleDialog(directory: string) {
  useResourceBundle.setState((s) => ({ directory, seq: s.seq + 1 }));
}

const close = () => useResourceBundle.setState({ directory: null });

export function ResourceBundleDialogHost() {
  const { directory, seq } = useResourceBundle();
  return directory === null ? null : <ResourceBundleDialog key={seq} directory={directory} />;
}

function ResourceBundleDialog({ directory }: { directory: string }) {
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const [xml, setXml] = useState(false);
  const [known, setKnown] = useState<string[]>([]);
  const [existing, setExisting] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<{ field: "name" | "locales"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const open = useRef(true);
  const messageId = useId();
  const root = useProject((s) => s.project?.root ?? "");
  const { locales, invalid } = useMemo(() => parseLocales(input), [input]);
  const plan = planBundle(directory, name, locales, xml);
  const target = plan?.directory ?? directory;

  useEffect(() => {
    open.current = true;
    call(commands.findFiles(".properties", 10_000)).then(
      (files) => open.current && setKnown(bundleLocales(files.map((f) => f.path))),
      () => {},
    );
    return () => {
      open.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    namesIn(target).then(
      (names) => live && setExisting(names),
      () => live && setExisting(new Set()),
    );
    return () => {
      live = false;
    };
  }, [target]);

  const submit = async () => {
    if (busy) return;
    if (!plan) return setError({ field: "name", text: tx(name.trim() ? "Invalid name" : "Enter a name") });
    if (invalid.length) {
      const entries = invalid.join(", ");
      return setError({ field: "locales", text: tx`Not a locale: ${entries}` });
    }
    setBusy(true);
    try {
      await createBundle(plan, xml, () => open.current && close());
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (!open.current) return notifications().notify({ level: "error", title: "Create Resource Bundle", body: text });
      setError({ field: "name", text });
      setBusy(false);
    }
  };

  const toggleLocale = (locale: string) => {
    const entries = splitLocales(input);
    const rest = entries.filter((entry) => localeSuffix(entry) !== locale);
    setInput((rest.length < entries.length ? rest : [...entries, locale]).join(", "));
    setError(null);
  };

  return (
    <Dialog
      open
      onClose={close}
      title="Create Resource Bundle"
      aria-label="Create Resource Bundle"
      width={440}
      position="top"
      popup
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "Create", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
    >
      <div className={styles.form}>
        <label className={styles.field}>
          <T>Base name</T>
          <Input
            data-autofocus
            value={name}
            readOnly={busy}
            invalid={error?.field === "name"}
            aria-describedby={messageId}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
        </label>
        <label className={styles.field}>
          <T>Locales, separated by commas</T>
          <Input
            value={input}
            readOnly={busy}
            invalid={error?.field === "locales"}
            placeholder="For example: en, de, pt_BR"
            aria-describedby={messageId}
            onChange={(e) => {
              setInput(e.target.value);
              setError(null);
            }}
          />
        </label>
        {known.length > 0 && (
          <div className={styles.known} role="group" aria-label={tx("Project locales")}>
            <T>Project locales</T>
            {known.map((locale) => (
              <Chip key={locale} selected={locales.includes(locale)} onClick={() => toggleLocale(locale)}>
                {locale}
              </Chip>
            ))}
          </div>
        )}
        <Checkbox label="Use XML-based properties files" checked={xml} disabled={busy} onChange={setXml} />
        <div id={messageId}>
          {error ? (
            <div className={styles.error} role="alert">
              {error.text}
            </div>
          ) : (
            <ul className={styles.files} aria-label={tx("Files to create")}>
              {plan?.paths.map((path) => (
                <li key={path}>
                  {existing.has(basename(path))
                    ? tx`${relativePath(root, path)} (already exists)`
                    : relativePath(root, path)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Dialog>
  );
}
