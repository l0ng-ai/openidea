/**
 * Python › Formatting: Ruff and Black in one page, as PyCharm's external
 * formatters live under one Python tools page. A General tab picks which tool
 * formats (the explicit choice wins over a [tool.black] probe, both ways);
 * a tab per tool holds its own configuration. `python.ruff` / `python.black`
 * deep links resolve here (splitPageTarget alias).
 */
import { useId, useState, type ReactNode } from "react";
import type { ExternalFormatter } from "@/bindings";
import { IconButton, Input, Tabs } from "@/ui";
import { Row, Section, Select, Toggle } from "../components/Form";
import { useSetting, useSearchQuery } from "../components/context";
import { DEFAULT_LANGUAGES } from "@/platform/languageSettings";
import { choosePath } from "@/platform/choosePath";
import { labelMatches, queryTerms } from "../model/pages";
import type { CodeStyleTab } from "../pages/editor/codeStyleScheme";
import styles from "./Sdk.module.css";

const names: Record<string, string> = {
  python: "Python",
};

/** Formatting provider choice: what the General tab's select writes. */
type Provider = "auto" | ExternalFormatter;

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

interface ToolTabProps {
  tool: ExternalFormatter;
  name: string;
  pathLabel: string;
  pathHint?: string;
  configurationDirectory?: boolean;
  children?: ReactNode;
}

/** One tool's tab: path, then its enabled languages and save options. */
function ToolTab({ tool, name, pathLabel, pathHint, configurationDirectory, children }: ToolTabProps) {
  const id = useId();
  const [path, setPath] = useSetting<string>(`languages.${tool}.path`);
  const [languages, setLanguages] = useSetting<string[]>(`languages.${tool}.languages`);
  const [save, setSave] = useSetting<boolean>(`languages.${tool}.runOnSave`);
  return (
    <>
      <Section title={name}>
        <Row label={pathLabel} htmlFor={id} hint={pathHint}>
          <Input id={id} mono value={path} placeholder="Auto" onChange={(e) => setPath(e.target.value)} />
        </Row>
        {configurationDirectory && <ConfigurationDirectory settingKey={`languages.${tool}.configurationDirectory`} />}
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
      <Section title="Actions on save">
        <Toggle
          label="Format on save"
          checked={save}
          onChange={setSave}
          hint={
            tool === "ruff"
              ? "Run Ruff formatting on save for enabled languages when it is the selected formatting provider."
              : "Run Black on save for enabled languages when it is the selected formatting provider. Reformat code in Actions on Save also runs it."
          }
        />
        {children}
      </Section>
    </>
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

/** The General tab: which tool formats, at or below a [tool.black] pyproject. */
function GeneralTab() {
  const [ruffPrefer, setRuffPrefer] = useSetting<boolean>("languages.ruff.prefer");
  const [blackPrefer, setBlackPrefer] = useSetting<boolean>("languages.black.prefer");
  const provider: Provider = ruffPrefer && !blackPrefer ? "ruff" : blackPrefer ? "black" : "auto";
  const setProvider = (value: Provider) => {
    setRuffPrefer(value === "ruff");
    setBlackPrefer(value === "black");
  };
  return (
    <Section title="Formatting provider">
      <Row
        label="Formatting provider"
        hint="Automatic: Ruff, replaced by Black in directories with a [tool.black] pyproject. Ruff or Black: always that tool, wherever its configuration allows formatting."
      >
        <Select<Provider>
          value={provider}
          onChange={setProvider}
          aria-label="Formatting provider"
          options={[
            { value: "auto", label: "Automatic ([tool.black] picks Black)" },
            { value: "ruff", label: "Ruff" },
            { value: "black", label: "Black formatter" },
          ]}
        />
      </Row>
    </Section>
  );
}

export function PythonFormattingPage() {
  const query = useSearchQuery();
  const [selection, select] = useState<{ id: string; query: string }>({ id: "general", query: "" });
  const tabs: CodeStyleTab[] = [
    {
      id: "general",
      label: "General",
      keywords: ["formatting provider", "who formats", "[tool.black]"],
      content: <GeneralTab />,
    },
    {
      id: "ruff",
      label: "Ruff",
      keywords: [
        "ruff",
        "formatter",
        "configuration directory",
        "pyproject.toml",
        "ruff.toml",
        "format on save",
        "fix on save",
        "safe lint fixes",
      ],
      content: (
        <ToolTab
          tool="ruff"
          name="Ruff"
          pathLabel="Ruff path"
          pathHint="Auto: managed installation, then PATH. An explicit path overrides auto detection."
          configurationDirectory
        >
          <RuffFixOnSave />
        </ToolTab>
      ),
    },
    {
      id: "black",
      label: "Black",
      keywords: ["black", "formatter", "pyproject.toml", "tool.black", "format on save"],
      content: (
        <ToolTab
          tool="black"
          name="Black formatter"
          pathLabel="Black path"
          pathHint="Auto: the project interpreter's environment, managed installation, then PATH. An explicit path overrides auto detection."
        />
      ),
    },
  ];
  // Like Code Style's tabs: a search hit on a tab's labels selects it.
  let active = tabs.find((t) => t.id === selection.id)?.id ?? "general";
  if (query !== selection.query) {
    const terms = queryTerms(query);
    let best = 0;
    for (const t of tabs) {
      const labels = [t.label, ...t.keywords];
      const score = terms.filter((term) => labels.some((label) => labelMatches(label, term))).length;
      if (score > best) {
        active = t.id;
        best = score;
      }
    }
  }
  return (
    <div>
      <Tabs
        aria-label="Python formatting"
        variant="compact"
        layout="wrap"
        items={tabs.map(({ id, label }) => ({ id, label }))}
        activeId={active}
        panelIdPrefix="python-formatting"
        onSelect={(id) => select({ id, query })}
      />
      {tabs.map(({ id, content }) => (
        <div
          key={id}
          role="tabpanel"
          id={`python-formatting-panel-${id}`}
          aria-labelledby={`python-formatting-tab-${id}`}
          hidden={id !== active}
        >
          {id === active && content}
        </div>
      ))}
    </div>
  );
}

/** Search terms of the merged page (mirrors the old Ruff and Black pages'). */
export const PYTHON_FORMATTING_LABELS = ["Formatting", "General", "Ruff", "Black"];
