import type { CSSProperties, ReactNode } from "react";
import type { FileIconThemeOptions as Options } from "@/bindings";
import { Checkbox, Icon, RadioGroup, SegmentedControl, Select } from "@/ui";
import { useGivenTx, VerbatimTextContext } from "@/platform/i18n";
import { ICON_THEME_LIMITS, validateIconThemeOptions } from "@/platform/iconThemeOptions";
import type { IconThemeDetails, IconThemeSettingItem } from "@/platform/themes";
import { ColorSwatches, NumberInput, Row, Section, Toggle } from "../components/Form";
import { useSetting } from "../components/context";
import styles from "./Behavior.module.css";

type Flag = "hideFiles" | "hideFolders" | "hideUiIcons" | "hidePsiIcons" | "hollowFolders" | "fileIconsForCode";
type Colour = "accent" | "monochrome";
type Amount = keyof typeof ICON_THEME_LIMITS;

const UNITS: Partial<Record<Amount, string>> = { opacity: "%", iconSize: "px", rowHeight: "px" };

interface ItemProps {
  item: IconThemeSettingItem;
  details: IconThemeDetails;
  options: Options;
  set: (patch: Partial<Options>) => void;
  /** The `Icon` name for an icon of the theme (a group's or option's `icon`); the theme need not be selected. */
  iconName?: (icon: string) => string | undefined;
}

function Hint({ text }: { text?: string | null }) {
  return text ? <div className={styles.iconHint}>{text}</div> : null;
}

function Line({ children }: { children: ReactNode }) {
  return <div className={styles.fontRow}>{children}</div>;
}

function FlagItem({ item, options, set, flag }: ItemProps & { flag: Flag }) {
  const value = !!options[flag];
  return (
    <Toggle
      label={item.label ?? ""}
      hint={item.hint ? <span>{item.hint}</span> : undefined}
      checked={item.invert ? !value : value}
      onChange={(on) => set({ [flag]: item.invert ? !on : on })}
    />
  );
}

function GroupsItem({ item, details, options, set, iconName }: ItemProps) {
  const tx = useGivenTx();
  // Groups a choice turns on are not listed: the choice owns them.
  if (details.groups.length === 0) return null;
  const style = { "--icon-pack-columns": item.columns ?? 1 } as CSSProperties;
  const icons = details.groups.map((g) => (g.icon ? iconName?.(g.icon) : undefined));
  // With some previews, the packs without one keep an empty slot so the labels stay aligned.
  const previewed = icons.some(Boolean);
  return (
    <>
      {item.label && <div className={styles.iconLabel}>{item.label}</div>}
      <div className={styles.iconPacks} style={style}>
        {details.groups.map((g, i) => (
          <Checkbox
            key={g.id}
            label={
              previewed ? (
                <span className={styles.iconPackLabel}>
                  {icons[i] ? <Icon name={icons[i]} size={16} /> : <span className={styles.iconPackSlot} />}
                  {tx(g.name)}
                </span>
              ) : (
                g.name
              )
            }
            checked={options.groups?.[g.id] ?? g.enabled}
            onChange={(on) => set({ groups: { ...options.groups, [g.id]: on } })}
          />
        ))}
      </div>
      <Hint text={item.hint} />
    </>
  );
}

function ChoiceItem({ item, details, options, set, iconName }: ItemProps) {
  const choice = details.choices.find((c) => c.id === item.choice);
  if (!choice) return null;
  const label = item.label ?? choice.name;
  const value = options.choices?.[choice.id] ?? choice.default;
  const pick = (picked: string) => set({ choices: { ...options.choices, [choice.id]: picked } });
  const choices = choice.options.map((o) => ({
    value: o.id,
    label: o.name,
    icon: (o.icon && iconName?.(o.icon)) || undefined,
  }));
  const hint = item.hint ? <span>{item.hint}</span> : undefined;
  if (item.presentation === "radio" || item.presentation === "segmented") {
    return (
      <Row label={label} hint={hint}>
        <VerbatimTextContext.Provider value={true}>
          {item.presentation === "radio" ? (
            <RadioGroup aria-label={label} value={value} options={choices} onChange={pick} inline />
          ) : (
            <SegmentedControl aria-label={label} value={value} options={choices} onChange={pick} />
          )}
        </VerbatimTextContext.Provider>
      </Row>
    );
  }
  return (
    <Row label={label} hint={hint}>
      <Select
        aria-label={label}
        value={value}
        options={choices.map((o) => ({ ...o, verbatim: true }))}
        onChange={pick}
      />
    </Row>
  );
}

function ColourItem({ item, options, set, colour }: ItemProps & { colour: Colour }) {
  const label = item.label ?? "";
  const value = options[colour];
  const fallback = String(item.default ?? "");
  return (
    <>
      <Line>
        <Checkbox label={label} checked={!!value} onChange={(on) => set({ [colour]: on ? fallback : null })} />
        {value && (
          <ColorSwatches
            value={value}
            presets={[{ value: fallback, label: "Default" }]}
            onChange={(v) => set({ [colour]: v })}
            aria-label={label}
          />
        )}
      </Line>
      <Hint text={item.hint} />
    </>
  );
}

function AmountItem({ item, options, set, amount }: ItemProps & { amount: Amount }) {
  const label = item.label ?? "";
  const value = options[amount];
  const fallback = Number(item.default ?? ICON_THEME_LIMITS[amount].min);
  return (
    <>
      <Line>
        <Checkbox label={label} checked={value != null} onChange={(on) => set({ [amount]: on ? fallback : null })} />
        {value != null && (
          <NumberInput
            aria-label={label}
            value={value}
            {...ICON_THEME_LIMITS[amount]}
            integer
            unit={UNITS[amount]}
            onChange={(v) => set({ [amount]: v })}
          />
        )}
      </Line>
      <Hint text={item.hint} />
    </>
  );
}

function Item(props: ItemProps) {
  const { option } = props.item;
  switch (option) {
    case "hideFiles":
    case "hideFolders":
    case "hideUiIcons":
    case "hidePsiIcons":
    case "hollowFolders":
    case "fileIconsForCode":
      return <FlagItem {...props} flag={option} />;
    case "groups":
      return <GroupsItem {...props} />;
    case "choice":
      return <ChoiceItem {...props} />;
    case "accent":
    case "monochrome":
      return <ColourItem {...props} colour={option} />;
    case "saturation":
    case "opacity":
    case "iconSize":
    case "rowHeight":
      return <AmountItem {...props} amount={option} />;
  }
}

export function IconThemeSettings({
  themeKey,
  details,
  iconName,
}: {
  themeKey: string;
  details: IconThemeDetails;
  iconName?: ItemProps["iconName"];
}) {
  const [all, setAll] = useSetting<Record<string, Options> | undefined>("appearance.fileIconThemeOptions");
  const options = validateIconThemeOptions(all?.[themeKey]);
  const set = (patch: Partial<Options>) => setAll({ ...all, [themeKey]: { ...options, ...patch } });
  return details.settings.map((section) => (
    <Section key={section.title} title={section.title}>
      {section.items.map((item, j) => (
        // oxlint-disable-next-line react/no-array-index-key -- items can repeat; position is the identity
        <Item key={j} item={item} details={details} options={options} set={set} iconName={iconName} />
      ))}
    </Section>
  ));
}
