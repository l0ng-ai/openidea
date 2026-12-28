// @vitest-environment node
/** Every registry message built in Rust has a source-catalog translation with the same placeholders. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { _resetI18nForTests, setLocale, txTemplate } from "@/platform/i18n";

const catalogs = fileURLToPath(new URL("../../platform/locales/text/", import.meta.url));
// en is the source text; zh is the complete locale (other locales fall back to English).
const locales = ["en", "zh"];

const messages = [
  "Connected anonymously",
  "Connected with Docker CLI credentials",
  "Authentication required: {host} is reachable but refused an anonymous sign-in. Public images may still be pulled. Run docker login {host} or enter a username and password.",
  "Authentication error: token service for {host} returned HTTP {status}",
  "Authentication error: token service for {host} returned an invalid response",
  "Authentication error: token service for {host} returned no token",
  "Invalid registry: {host} does not expose the Docker Registry API (/v2/ returned HTTP {status})",
  "Invalid registry: {host} returned an HTML page instead of the Docker Registry API. Check the address.",
  "Registry error: {host} returned HTTP {status} for /v2/",
  "Registry error: {host} returned an incomplete or invalid HTTP response",
  "Registry error: {host} returned a response that is too large",
  "Registry error: {host} has an invalid request path",
  "Network error: timed out contacting {host}",
  "Network error: timed out contacting the registry",
  "Network error: cannot reach {host}: {detail}",
  "TLS error: {host}: {detail}",
  "Invalid registry address: enter a registry address",
  "Invalid registry address: it must not contain spaces",
  "Invalid registry address: only http:// and https:// are supported",
  "Invalid registry address: enter only the registry host, without a query or fragment",
  "Invalid registry address: enter a host, not user credentials",
  "Invalid registry address: it is not a valid host name",
  "Invalid registry address: an IPv6 address needs a closing bracket",
  "Invalid registry address: unexpected text after the IPv6 address",
  "Invalid registry address: an IPv6 address needs brackets",
  "Invalid registry address: the port must be a number",
  "Invalid registry address: the port must be between 1 and 65535",
];

const placeholders = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort().join(" ");
const samples: Record<string, string> = {
  host: "registry.test:5000",
  detail: "context failed",
  status: "503",
};
const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, key: string) => samples[key] ?? `param-${key}`);

afterEach(() => _resetI18nForTests());

it.each(locales)("%s translates every registry message template with matching placeholders", (locale) => {
  const catalog = JSON.parse(readFileSync(`${catalogs}${locale}.json`, "utf8")) as Record<string, string>;
  const missing: string[] = [];
  for (const message of messages) {
    const translated = catalog[message];
    if (!translated || placeholders(translated) !== placeholders(message)) missing.push(message);
  }
  expect(missing).toEqual([]);
});

it.each(locales)("%s interpolates every registry message template at runtime", async (locale) => {
  await setLocale(locale);
  const catalog = JSON.parse(readFileSync(`${catalogs}${locale}.json`, "utf8")) as Record<string, string>;
  const failures = messages.filter((message) => txTemplate(fill(message)) !== fill(catalog[message] ?? ""));
  expect(failures).toEqual([]);
});
