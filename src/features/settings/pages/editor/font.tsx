/**
 * Editor › Font: family (installed fonts, monospaced filter), size, line height,
 * ligatures, Typography Settings (main / bold weight, fallback font), editable preview.
 */

import { FontPicker } from "../../components/FontPicker";
import { useSettingFocus } from "../../components/settingFocus";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Checkbox, type SelectOption, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { measuredFontHeight, monoFontFamily, wholePixelLetterSpacing } from "@/platform/fonts";
import { NumberInput, Row, SearchLabel, Select } from "../../components/Form";
import { useLabelMatch, usePageContext, useSetting } from "../../components/context";
import { FONT_WEIGHTS, LINE_SPACING_LIMITS, fontWeightOf, fontWeightVars } from "@/platform/editorSettings";
import { DEFAULT_SETTINGS, LIMITS } from "../../model/schema";
import type { PageSpec } from "../spec";
import { EditorSections, type EditorSection, sectionLabels } from "./kit";
import styles from "./Editor.module.css";
import { tx, txPart } from "@/platform/i18n";

function FontRow() {
  const [family, setFamily] = useSetting<string>("editor.fontFamily");
  const [monoSetting, setMonoOnly] = useSetting<boolean>("editor.onlyMonospacedFonts");
  const monoOnly = monoSetting !== false;
  const matched = useLabelMatch("Show only monospaced fonts");
  const id = useId();
  return (
    <Row label="Font" htmlFor={id} className={styles.fontRow}>
      <span className={styles.fontFamily}>
        <span className={styles.fontSelect}>
          <FontPicker
            id={id}
            value={family}
            onChange={setFamily}
            label="Font"
            monoOnly={monoOnly}
            defaultFamily={DEFAULT_SETTINGS.editor.fontFamily}
          />
        </span>
        <span className={matched ? styles.matched : undefined}>
          <Checkbox
            checked={monoOnly}
            onChange={setMonoOnly}
            label={<SearchLabel text="Show only monospaced fonts" />}
          />
        </span>
      </span>
    </Row>
  );
}

const LINE_HEIGHT_UNITS: SelectOption[] = [
  { value: "px", label: "px" },
  { value: "font", label: "× font" },
];

function SizeRow() {
  const rowRef = useRef<HTMLDivElement>(null);
  const [family] = useSetting<string>("editor.fontFamily");
  const [size, setSize] = useSetting<number>("editor.fontSize");
  const [line, setLine] = useSetting<number>("editor.lineHeight");
  const [spacing, setSpacing] = useSetting<number>("editor.lineSpacing");
  const [measured, setMeasured] = useState<{ family: string; size: number; height: number | null } | null>(null);
  const sizeId = useId();
  const lineId = useId();

  useSettingFocus("fontSize", rowRef, () => document.getElementById(sizeId));

  // The font's own height, measured as IDEA takes it, follows the family and size.
  useEffect(() => {
    let live = true;
    void measuredFontHeight(family, size).then((height) => {
      if (live) setMeasured({ family, size, height: height ?? null });
    });
    return () => {
      live = false;
    };
  }, [family, size]);

  const known = measured?.family === family && measured.size === size;
  const naturalHeight = (known ? measured.height : null) ?? size * 1.2;

  // With a multiplier, the pixel line height follows the font and size.
  useEffect(() => {
    if (spacing <= 0 || !known) return;
    const next = Math.ceil(naturalHeight * spacing);
    if (next !== line) setLine(next);
  }, [spacing, known, naturalHeight, line, setLine]);

  const changeUnit = async (unit: string) => {
    if (unit === "px") {
      setSpacing(0);
      return;
    }
    const measuredHeight = (await measuredFontHeight(family, size)) ?? size * 1.2;
    const exact = line / measuredHeight;
    const clamp = (value: number) => Math.min(LINE_SPACING_LIMITS.max, Math.max(LINE_SPACING_LIMITS.min, value));
    let value = clamp(Math.round(exact * 100) / 100);
    if (Math.ceil(measuredHeight * value) !== line) value = clamp(Math.round(exact * 1000) / 1000);
    if (Math.ceil(measuredHeight * value) !== line) value = clamp(exact);
    setSpacing(value);
  };

  const changeSpacing = (value: number) => {
    setSpacing(value);
    if (known) setLine(Math.ceil(naturalHeight * value));
  };

  return (
    <>
      <div ref={rowRef}>
        <Row label="Size" htmlFor={sizeId} className={styles.fontRow}>
          <NumberInput id={sizeId} value={size} onChange={setSize} {...LIMITS.fontSize} aria-label="Size" unit="px" />
        </Row>
      </div>
      <Row label="Line height" htmlFor={lineId} className={styles.fontRow}>
        {spacing > 0 ? (
          <NumberInput
            key="font-height"
            id={lineId}
            value={spacing}
            onChange={changeSpacing}
            {...LINE_SPACING_LIMITS}
            aria-label="Line height"
          />
        ) : (
          <NumberInput
            key="pixels"
            id={lineId}
            value={line}
            onChange={setLine}
            {...LIMITS.lineHeight}
            aria-label="Line height"
          />
        )}
        <Select
          className={styles.lineUnit}
          value={spacing > 0 ? "font" : "px"}
          options={LINE_HEIGHT_UNITS}
          onChange={(unit) => void changeUnit(unit)}
          aria-label="Line height unit"
        />
      </Row>
    </>
  );
}

function FallbackRow() {
  const [fallback, setFallback] = useSetting<string>("editor.fallbackFont");
  const id = useId();
  return (
    <Row
      label="Fallback font"
      htmlFor={id}
      hint="For symbols not supported by the main font"
      className={styles.fontRow}
    >
      <span className={styles.fontSelect}>
        <FontPicker id={id} value={fallback} onChange={setFallback} label="Fallback font" allowEmpty />
      </span>
    </Row>
  );
}

const WEIGHT_OPTIONS: SelectOption[] = [
  ...FONT_WEIGHTS.map(([w, name]) => ({ value: String(w), label: name, detail: String(w) })),
  { value: "custom", label: "Custom" },
];

function WeightRow({
  label,
  value,
  onChange,
  defaultWeight,
  hint,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  defaultWeight: number;
  hint?: string;
}) {
  const [customSelected, setCustomSelected] = useState(false);
  const weight = fontWeightOf(value, defaultWeight);
  const custom = customSelected || !FONT_WEIGHTS.some(([w]) => w === weight);
  return (
    <Row label={label} hint={hint} className={styles.fontRow}>
      <Select
        className={styles.fontWeight}
        value={custom ? "custom" : String(weight)}
        options={WEIGHT_OPTIONS}
        onChange={(v) => {
          setCustomSelected(v === "custom");
          if (v !== "custom") onChange(Number(v));
        }}
        aria-label={label}
      />
      {custom && (
        <NumberInput
          value={weight}
          onChange={(n) => onChange(fontWeightOf(n, defaultWeight))}
          min={100}
          max={900}
          step={50}
          integer
          aria-label={tx`${txPart(label)} custom value`}
        />
      )}
    </Row>
  );
}

/**
 * IDEA's Main / Bold font weight. IDEA lists the weights the family ships; the
 * bundled JetBrains Mono is variable (100–900), and other families get the
 * standard names (the WebView picks the nearest face or synthesises bold).
 */
function WeightRows() {
  const { scope } = usePageContext();
  const [main, setMain] = useSetting<number>("editor.fontWeight");
  const [bold, setBold] = useSetting<number>("editor.boldFontWeight");
  return (
    <>
      <WeightRow key={`${scope}-main`} label="Main font weight" value={main} onChange={setMain} defaultWeight={400} />
      <WeightRow
        key={`${scope}-bold`}
        label="Bold font weight"
        value={bold}
        onChange={setBold}
        defaultWeight={700}
        hint="Used wherever the color scheme shows text in bold"
      />
    </>
  );
}

const SAMPLE = `OpenIDEA is a full-featured IDE
with a high level of usability and outstanding
advanced code editing and refactoring support.

abcdefghijklmnopqrstuvwxyz 0123456789 (){}[]
ABCDEFGHIJKLMNOPQRSTUVWXYZ +-*/= .,;:!? #&$%@|^

<!-- -- != := === >= >- >=> |-> -> <$> </> #[ |||> |= ~@

中文字体回退示例 · 日本語 · 한국어
`;

function Preview() {
  const [family] = useSetting<string>("editor.fontFamily");
  const [fallback] = useSetting<string>("editor.fallbackFont");
  const [size] = useSetting<number>("editor.fontSize");
  const [line] = useSetting<number>("editor.lineHeight");
  const [ligatures] = useSetting<boolean>("editor.ligatures");
  const [weight] = useSetting<number>("editor.fontWeight");
  const [boldWeight] = useSetting<number>("editor.boldFontWeight");
  const [wholePixelWidth] = useSetting<boolean>("editor.wholePixelWidth");
  const [text, setText] = useState(SAMPLE);
  const fam = monoFontFamily(family, fallback, "var(--font-mono)");
  const spacing = wholePixelWidth ? wholePixelLetterSpacing(family, fallback, size) : null;
  return (
    <>
      <div className={styles.previewTitle}>
        <T>Preview</T>
      </div>
      <textarea
        className={styles.previewArea}
        aria-label={tx("Font preview")}
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.target.value)}
        style={{
          ...fontWeightVars(weight, boldWeight),
          fontFamily: fam,
          fontSize: `${size}px`,
          lineHeight: `${line}px`,
          ...(spacing !== null && { letterSpacing: `${spacing}px` }),
          fontVariantLigatures: ligatures ? "normal" : "none",
        }}
      />
    </>
  );
}

const FONT_SECTIONS: EditorSection[] = [
  {
    items: [
      { t: "custom", label: "Font", keywords: ["font family", "Show only monospaced fonts"], component: FontRow },
      { t: "custom", label: "Size", keywords: ["Line height"], component: SizeRow },
      { t: "check", key: "editor.ligatures", label: "Enable ligatures" },
      {
        t: "check",
        key: "editor.wholePixelWidth",
        label: "Round character width to whole pixels",
        hint: "Ligatures are not shown, and full-width characters may not line up with two columns.",
      },
    ],
  },
  {
    title: "Typography Settings",
    items: [
      { t: "custom", label: "Main font weight", keywords: ["Bold font weight"], component: WeightRows },
      { t: "custom", label: "Fallback font", component: FallbackRow },
    ],
  },
];

function FontPage() {
  const page = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(true);
  useLayoutEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => setStacked(el.clientWidth < 620);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <div className={styles.fontPage} ref={page}>
      <SplitGroup orientation={stacked ? "vertical" : "horizontal"} className={styles.fontSplit}>
        <SplitPanel defaultSize={stacked ? "52%" : "45%"} minSize={stacked ? "96px" : "220px"}>
          <section className={styles.fontOptions} aria-label={tx("Font options")}>
            <EditorSections sections={FONT_SECTIONS} />
          </section>
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize font preview")} />
        <SplitPanel defaultSize={stacked ? "48%" : "55%"} minSize={stacked ? "96px" : "200px"}>
          <Preview />
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

export const FONT_PAGE: PageSpec = {
  id: "editor.font",
  title: "Font",
  group: "Editor",
  order: 22,
  projectScope: true,
  keywords: [
    "typeface",
    "monospace",
    "ligatures",
    "font size",
    "line spacing",
    "font weight",
    "bold",
    "letter spacing",
    "character width",
    "whole pixels",
  ],
  component: FontPage,
  dynamicLabels: () => sectionLabels(FONT_SECTIONS),
};
