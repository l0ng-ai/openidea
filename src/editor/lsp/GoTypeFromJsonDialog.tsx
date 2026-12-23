import { useState } from "react";
import { Dialog, Input, T } from "@/ui";
import { useTx } from "@/platform/i18n";
import { insertTypeFromJson, useTypeFromJson } from "./semantic/go/generateFromJson";
import { isGoTypeName } from "./semantic/go/jsonType";
import styles from "./GoTypeFromJsonDialog.module.css";

export function GoTypeFromJsonDialog() {
  const tx = useTx();
  const request = useTypeFromJson((s) => s.request);
  const [name, setName] = useState("GeneratedType");
  const [edited, setEdited] = useState<string | null>(null);
  const [error, setError] = useState<{ title: string; detail?: string } | null>(null);
  if (!request) return null;

  const json = edited ?? request.json;
  const typeName = name.trim();
  const badName = !isGoTypeName(typeName);
  const close = () => {
    useTypeFromJson.setState({ request: null });
    setName("GeneratedType");
    setEdited(null);
    setError(null);
    request.view.focus();
  };
  const generate = () => {
    try {
      if (insertTypeFromJson(request.view, json, typeName)) close();
      else setError({ title: "Enter a JSON object or array" });
    } catch (e) {
      // Not only syntax: JSON nested thousands of levels deep overflows the stack.
      setError({
        title: e instanceof SyntaxError ? "Invalid JSON" : "Couldn't generate the type",
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  };

  return (
    <Dialog
      open
      onClose={close}
      title="Generate Go Type from JSON"
      className={styles.dialog}
      width={560}
      minWidth={350}
      minHeight={280}
      resizable="both"
      primaryEnter
      buttons={[
        { label: "Generate", role: "default", disabled: badName || !json.trim(), onClick: generate },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <T>Type name:</T>
          <Input mono autoSelect invalid={badName} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className={styles.json}>
          <T>JSON:</T>
          <textarea
            data-autofocus=""
            spellCheck={false}
            value={json}
            onChange={(e) => {
              setEdited(e.target.value);
              setError(null);
            }}
          />
        </label>
        {(badName || error) && (
          <span className={styles.error} role="alert">
            {badName ? tx("Enter a valid Go type name") : tx(error!.title)}
            {!badName && error!.detail && `: ${error!.detail}`}
          </span>
        )}
      </div>
    </Dialog>
  );
}
