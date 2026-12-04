import clsx from "clsx";
import { useGivenTx } from "@/platform/i18n";
import styles from "./Slider.module.css";

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  /** Default: 1. The shown value has as many decimals as `step` and `min`. */
  step?: number;
  onChange: (value: number) => void;
  /** Written after the shown value, e.g. `%`. */
  unit?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

function decimals(n: number): number {
  const [digits = "", exponent] = String(n).split("e-");
  return exponent ? Number(exponent) + (digits.split(".")[1]?.length ?? 0) : (digits.split(".")[1]?.length ?? 0);
}

/** A range slider with its value beside it; the arrow keys, Page Up/Down, Home and End move it. */
export function Slider({ value, min, max, step = 1, onChange, unit, disabled, className, ...aria }: SliderProps) {
  const tx = useGivenTx();
  const places = Math.min(10, Math.max(decimals(step), decimals(min)));
  const shown = `${value.toFixed(places)}${unit ?? ""}`;
  return (
    <span className={clsx(styles.slider, disabled && styles.disabled, className)}>
      <input
        type="range"
        className={styles.range}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={tx(aria["aria-label"])}
        aria-valuetext={shown}
        // Round off float noise (0.30000000000000004) to the step's precision.
        onChange={(e) => onChange(Number(Number(e.target.value).toFixed(places)))}
      />
      <output className={styles.value} aria-hidden>
        {shown}
      </output>
    </span>
  );
}
