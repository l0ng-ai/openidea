import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import type { ActionItem } from "./model";

const MAX_QUERY = 200;
const MAX_POWER_BITS = 4096;
const PLAIN_NUMBER = /^[+-]?[\d.]+$/;
/** `2026-12-23`, `23/12/2026` and `2026-12` name a file more often than a calculation. */
const DATE = /^(?:\d{4}([-/])\d{1,2}\1\d{1,2}|\d{1,2}([-/])\d{1,2}\2\d{4}|(?:19|20)\d\d-(?:0[1-9]|1[0-2]))$/;
const NUMBER = /0x[\da-f]+|0b[01]+|(?:\d+\.?\d*|\.\d+)/iy;
const FUNCTION = /[a-z]+/y;
const SPACES = /\s*/y;

/** An exact fraction in lowest terms, `d` > 0: decimals add up without rounding noise, and 64-bit integers keep every digit. */
interface Fraction {
  n: bigint;
  d: bigint;
}

function fraction(n: bigint, d: bigint): Fraction {
  if (!d) throw new RangeError("Division by zero");
  let [a, b] = [n, d];
  while (b) [a, b] = [b, a % b];
  // The divisor takes the sign of `d`, which makes the denominator positive.
  if (a < 0n !== d < 0n) a = -a;
  return { n: n / a, d: d / a };
}

const add = (a: Fraction, b: Fraction) => fraction(a.n * b.d + b.n * a.d, a.d * b.d);
const multiply = (a: Fraction, b: Fraction) => fraction(a.n * b.n, a.d * b.d);
const divide = (a: Fraction, b: Fraction) => fraction(a.n * b.d, a.d * b.n);
const negate = (a: Fraction): Fraction => ({ n: -a.n, d: a.d });
const toNumber = (a: Fraction) => Number(a.n) / Number(a.d);

/** `12.5`, `1.25e+1` or `0x1F`. */
function parse(text: string): Fraction {
  if (/^0[xb]/i.test(text)) return { n: BigInt(text), d: 1n };
  const [digits, exponent = "0"] = text.split("e") as [string, string?];
  const [whole, decimals = ""] = digits.split(".") as [string, string?];
  const shift = Number(exponent) - decimals.length;
  const n = BigInt(whole + decimals);
  return shift < 0 ? fraction(n, 10n ** BigInt(-shift)) : { n: n * 10n ** BigInt(shift), d: 1n };
}

/** A rounded value (a root, a sine) to the 15 digits a double holds. */
function approximate(x: number): Fraction {
  if (!Number.isFinite(x)) throw new RangeError("Not a number");
  const size = parse(Math.abs(x).toExponential(14));
  return x < 0 ? negate(size) : size;
}

function power(a: Fraction, b: Fraction): Fraction {
  const exponent = b.n < 0n ? -b.n : b.n;
  const bits = BigInt(Math.max(a.n.toString(2).length, a.d.toString(2).length));
  if (b.d !== 1n || exponent * bits > MAX_POWER_BITS) return approximate(toNumber(a) ** toNumber(b));
  return b.n < 0n ? fraction(a.d ** exponent, a.n ** exponent) : { n: a.n ** exponent, d: a.d ** exponent };
}

/** Sine of an angle in degrees, exact at the multiples of 90 that radians only approximate. */
const sin = (degrees: number) =>
  degrees % 90 ? Math.sin((degrees * Math.PI) / 180) : [0, 1, 0, -1][(((degrees / 90) % 4) + 4) % 4]!;
const cos = (degrees: number) => sin(degrees + 90);
const FUNCTIONS = new Map<string, (x: number) => number>([
  ["sqrt", Math.sqrt],
  ["sin", sin],
  ["cos", cos],
  ["tan", (x) => sin(x) / cos(x)],
]);

/** The value of an arithmetic expression; throws when `text` is not one or has no finite value. */
function evaluate(text: string): Fraction {
  let pos = 0;
  const read = (token: RegExp) => {
    token.lastIndex = pos;
    const found = token.exec(text)?.[0] ?? "";
    pos += found.length;
    return found;
  };
  const eat = (char: string) => {
    read(SPACES);
    if (text[pos] !== char) return false;
    pos++;
    return true;
  };
  const sum = (): Fraction => {
    let x = product();
    for (;;) {
      if (eat("+")) x = add(x, product());
      else if (eat("-")) x = add(x, negate(product()));
      else return x;
    }
  };
  const product = (): Fraction => {
    let x = factor();
    for (;;) {
      if (eat("*")) x = multiply(x, factor());
      else if (eat("/")) x = divide(x, factor());
      else return x;
    }
  };
  const factor = (): Fraction => {
    if (eat("+")) return factor();
    if (eat("-")) return negate(factor());
    const x = primary();
    return eat("^") ? power(x, factor()) : x;
  };
  const primary = (): Fraction => {
    if (eat("(")) {
      const x = sum();
      if (!eat(")")) throw new SyntaxError("Unclosed parenthesis");
      return x;
    }
    const number = read(NUMBER);
    if (number) return parse(number);
    const fn = FUNCTIONS.get(read(FUNCTION));
    const spaced = read(SPACES);
    // `sin(30) ^ 2` squares the sine; `sqrt2` is a name.
    if (!fn || (!spaced && text[pos] !== "(")) throw new SyntaxError("Not an expression");
    return approximate(fn(toNumber(text[pos] === "(" ? primary() : factor())));
  };
  const value = sum();
  read(SPACES);
  if (pos < text.length) throw new SyntaxError("Not an expression");
  return value;
}

/** At most nine decimals; ten significant digits when the value is too large or too small for that. */
function format(value: Fraction): string {
  const size = Math.abs(toNumber(value));
  if (value.n && !(size >= 1e-6 && size < 1e21)) {
    if (!size || !Number.isFinite(size)) throw new RangeError("Out of range");
    return Number(toNumber(value).toPrecision(10)).toExponential();
  }
  const n = value.n < 0n ? -value.n : value.n;
  // Nine decimals, rounded half up.
  const digits = ((n * 2_000_000_000n + value.d) / (2n * value.d)).toString().padStart(10, "0");
  return (value.n < 0n ? "-" : "") + `${digits.slice(0, -9)}.${digits.slice(-9)}`.replace(/\.?0+$/, "");
}

/** The result of an arithmetic query such as `2 + 2 * 2`, or null for a plain number, a date and any other text. */
export function calculate(query: string): string | null {
  const text = query.trim();
  if (!text || text.length > MAX_QUERY || PLAIN_NUMBER.test(text) || DATE.test(text)) return null;
  try {
    return format(evaluate(text));
  } catch {
    return null;
  }
}

/** The result of an arithmetic query as a row above every match; choosing it copies the value. */
export function calculatorItem(query: string): ActionItem | null {
  const value = calculate(query);
  if (value === null) return null;
  return {
    kind: "action",
    key: "calculator",
    id: "calculator",
    title: tx`Result: ${value}`,
    category: tx("Copy to Clipboard"),
    description: `${query.trim()} = ${value}`,
    icon: "evaluate-expression",
    enabled: true,
    run: () => writeClipboardText(value).catch(() => {}),
    indices: [],
    score: Infinity,
  };
}
