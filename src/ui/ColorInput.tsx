import { useState } from "react";
import clsx from "clsx";
import { useGivenTx, useTx } from "@/platform/i18n";
import { ColorPicker, rememberColor } from "./ColorPicker";
import { fromOpaqueHex, toHex6 } from "./colorPickerValues";
import { Input } from "./Input";
import { tooltipAttrs } from "./Tooltip";
import styles from "./ColorInput.module.css";

const HEX6 = /^#[0-9a-f]{6}$/i;

export interface ColorInputProps {
  /** `#rrggbb`. */
  value: string;
  /** Gets lower-case `#rrggbb`. */
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  /** Names the hex field. */
  "aria-label"?: string;
}

/** An opaque colour: a swatch that opens the colour picker, and its `#rrggbb` field. */
export function ColorInput({ value, onChange, disabled, className, ...aria }: ColorInputProps) {
  const tx = useGivenTx();
  const t = useTx();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const valid = HEX6.test(value);
  const text = draft ?? value;
  return (
    <span className={clsx(styles.color, className)}>
      <button
        type="button"
        className={styles.swatch}
        disabled={disabled}
        aria-label={t("Color picker")}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        {...tooltipAttrs(t("Color picker"), undefined, true)}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        {/* The user's colour, not a theme colour. */}
        <span className={styles.fill} style={valid ? { background: value } : undefined} />
      </button>
      {anchor && (
        <ColorPicker
          anchor={anchor}
          initial={fromOpaqueHex(value) ?? [128, 128, 128, 1]}
          opaque
          onFinish={(commit, color) => {
            setAnchor(null);
            anchor.focus();
            if (!commit) return;
            rememberColor(color);
            setDraft(null);
            onChange(toHex6(color));
          }}
        />
      )}
      <Input
        mono
        className={styles.hex}
        aria-label={tx(aria["aria-label"])}
        value={text}
        maxLength={7}
        invalid={draft !== null && !HEX6.test(draft)}
        disabled={disabled}
        onChange={(e) => {
          setDraft(e.target.value);
          if (HEX6.test(e.target.value)) onChange(e.target.value.toLowerCase());
        }}
        onBlur={() => setDraft(null)}
      />
    </span>
  );
}
