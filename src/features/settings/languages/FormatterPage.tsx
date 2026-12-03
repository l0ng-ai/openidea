import { useId, type ReactNode } from "react";
import type { ExternalFormatter } from "@/bindings";
import { IconButton, Input, T } from "@/ui";
import { Row, Section, Select, Toggle } from "../components/Form";
import { useSetting } from "../components/context";
import { DEFAULT_LANGUAGES } from "@/platform/languageSettings";
import { choosePath } from "@/platform/choosePath";
import styles from "./Sdk.module.css";

const names: Record<string, string> = {
  markdown: "Markdown, MDX",
  yaml: "YAML",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  html: "HTML",
  graphql: "GraphQL",
  javascript: "JavaScript",
  javascriptreact: "JavaScript JSX",
  typescript: "TypeScript",
  typescriptreact: "TypeScript JSX",
  json: "JSON",
  jsonc: "JSON with Comments",
  vue: "Vue",
  python: "Python",
};

interface FormatterPageProps {
  tool: ExternalFormatter;
  name: string;
  pathLabel: string;
  pathHint?: string;
  configurationDirectory?: boolean;
  autoLabel?: string;
  providerHint?: string;
  saveLabel?: string;
  saveHint: string;
  children?: ReactNode;
}

function FormatterPage({
  tool,
  name,
  pathLabel,
  pathHint = "Auto: nearest project node_modules, managed installation, then PATH. An explicit path overrides auto detection.",
  configurationDirectory = false,
  autoLabel = "Automatic (language server first)",
  providerHint,
  saveLabel = "Run on save",
  saveHint,
  children,
}: FormatterPageProps) {
  const id = useId();
  const [path, setPath] = useSetting<string>(`languages.${tool}.path`);
  const [languages, setLanguages] = useSetting<string[]>(`languages.${tool}.languages`);
  const [prefer, setPrefer] = useSetting<boolean>(`languages.${tool}.prefer`);
  const [save, setSave] = useSetting<boolean>(`languages.${tool}.runOnSave`);
  // Ruff and Black format the same language: when both are selected, Black wins
  // (external_tool's explicit-selection order). Only these two pages have a peer
  // that can shadow them, and only the losing page needs to say so.
  const blackPrefer = useSetting<boolean>("languages.black.prefer")[0];
  const ruffPrefer = useSetting<boolean>("languages.ruff.prefer")[0];
  const otherSelected = tool === "ruff" ? blackPrefer : tool === "black" ? ruffPrefer : false;
  const bothSelected = prefer && otherSelected;
  return (
    <>
      <Section title={name}>
        <Row label={pathLabel} htmlFor={id} hint={pathHint}>
          <Input id={id} mono value={path} placeholder="Auto" onChange={(e) => setPath(e.target.value)} />
        </Row>
        {configurationDirectory && <ConfigurationDirectory settingKey={`languages.${tool}.configurationDirectory`} />}
        <Row label="Formatting provider" hint={providerHint}>
          <Select
            value={prefer ? tool : "auto"}
            onChange={(v) => setPrefer(v === tool)}
            aria-label="Formatting provider"
            options={[
              { value: "auto", label: autoLabel },
              { value: tool, label: name },
            ]}
          />
        </Row>
        {bothSelected && (
          <div className={styles.note} role="note">
            {tool === "black" ? (
              <T>
                Black is selected here and Ruff is selected on its page too. When both are selected, Black formats
                Python.
              </T>
            ) : (
              <T>
                Ruff is selected here and Black is selected on its page too. When both are selected, Black formats
                Python; switch this page's formatting provider back to Automatic to format with Ruff.
              </T>
            )}
          </div>
        )}
        <Toggle label={saveLabel} checked={save} onChange={setSave} hint={saveHint} />
        {children}
      </Section>
      {DEFAULT_LANGUAGES[tool].languages.length > 0 && (
        <Section title="Enabled languages">
          {DEFAULT_LANGUAGES[tool].languages.map((language) => (
            <Toggle
              key={language}
              label={names[language]!}
              checked={languages.includes(language)}
              onChange={(checked) =>
                setLanguages(checked ? [...languages, language] : languages.filter((l) => l !== language))
              }
            />
          ))}
        </Section>
      )}
    </>
  );
}

function ConfigurationDirectory({ settingKey }: { settingKey: string }) {
  const id = useId();
  const [path, setPath] = useSetting<string>(settingKey);
  return (
    <Row
      label="Configuration directory"
      htmlFor={id}
      hint="Empty uses the nearest project pyproject.toml ([tool.ruff]), ruff.toml, or .ruff.toml. A configured directory must contain one of them."
    >
      <span className={styles.pathRow}>
        <Input
          id={id}
          mono
          className={styles.pathInput}
          value={path}
          placeholder="Project configuration"
          onChange={(e) => setPath(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          aria-label="Select Ruff Configuration Directory"
          onClick={async () => {
            const picked = await choosePath({
              directory: true,
              title: "Select Ruff Configuration Directory",
              defaultPath: path || undefined,
            });
            if (picked) setPath(picked);
          }}
        />
      </span>
    </Row>
  );
}

export function PrettierPage() {
  return (
    <FormatterPage
      tool="prettier"
      name="Prettier"
      pathLabel="Prettier path"
      saveHint="Run Prettier on save for enabled languages when it is the selected formatting provider."
    />
  );
}

export function OxfmtPage() {
  return (
    <FormatterPage
      tool="oxfmt"
      name="oxfmt"
      pathLabel="oxfmt path"
      providerHint="oxfmt formats an enabled language instead of Prettier below an oxfmt configuration file (.oxfmtrc.json, oxfmt.config.ts) or when it is the selected provider."
      saveHint="Run oxfmt on save for enabled languages when it is the selected formatting provider."
    />
  );
}

export function BiomePage() {
  return (
    <FormatterPage
      tool="biome"
      name="Biome"
      pathLabel="Biome path"
      providerHint="Biome formats an enabled language instead of Prettier and oxfmt below a Biome configuration file (biome.json, biome.jsonc) or installation, or when it is the selected provider."
      saveHint="Run Biome on save for enabled languages when it is the selected formatting provider."
    />
  );
}

export function DprintPage() {
  return (
    <FormatterPage
      tool="dprint"
      name="dprint"
      pathLabel="dprint path"
      autoLabel="Automatic (projects with dprint)"
      providerHint="dprint formats every file its plugins cover, before the other formatters, below a dprint configuration file (dprint.json, .dprint.json, dprint.jsonc) or installation, or when it is the selected provider. Other files keep their usual formatter."
      saveHint="Run dprint on save for the files it formats. Format on save also runs it."
    />
  );
}

function RuffFixOnSave() {
  const [fix, setFix] = useSetting<boolean>("languages.ruff.fixOnSave");
  return (
    <Toggle
      label="Fix safe lint issues on save"
      checked={fix}
      onChange={setFix}
      hint="Runs ruff check --fix-only on Python files when saving. This is separate from formatting and from Format on save."
    />
  );
}

export function RuffPage() {
  return (
    <FormatterPage
      tool="ruff"
      name="Ruff"
      pathLabel="Ruff path"
      pathHint="Auto: managed installation, then PATH. An explicit path overrides auto detection."
      configurationDirectory
      providerHint="Ruff reads the nearest pyproject.toml ([tool.ruff]), ruff.toml, or .ruff.toml. When selected, Ruff formats Python before the language server, even below a pyproject.toml with [tool.black]."
      saveLabel="Format on save"
      saveHint="Run Ruff formatting on save for enabled languages when it is the selected formatting provider."
    >
      <RuffFixOnSave />
    </FormatterPage>
  );
}

export function BlackPage() {
  return (
    <FormatterPage
      tool="black"
      name="Black formatter"
      pathLabel="Black path"
      pathHint="Auto: the project interpreter's environment, managed installation, then PATH. An explicit path overrides auto detection."
      autoLabel="Automatic (projects with [tool.black])"
      providerHint="Black formats Python instead of Ruff below a pyproject.toml with [tool.black]. When selected, Black formats Python without [tool.black] too, and before a selected Ruff."
      saveHint="Run Black on save for enabled languages when it is the selected formatting provider. Reformat code in Actions on Save also runs it."
    />
  );
}
