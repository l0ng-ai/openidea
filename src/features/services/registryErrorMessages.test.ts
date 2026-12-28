// @vitest-environment node
/** Every registry error built in Rust must have a translation with the same placeholders. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { _resetI18nForTests, setLocale, txTemplate } from "@/platform/i18n";

const catalogs = fileURLToPath(new URL("../../platform/locales/text/", import.meta.url));
const locales = ["en", "es", "fr", "it", "ko", "pl", "pt", "ru", "tr", "zh", "zh-TW"];

const messages = [
  "Refusing to send Docker CLI credentials to {host} over unencrypted HTTP. Use https://.",
  "Cannot determine the selected Docker connection: {detail}. Check the Docker connection or enter a username and password.",
  "Cannot determine the selected Docker connection: the Docker CLI reported no daemon endpoint. Check the Docker connection or enter a username and password.",
  "Cannot determine the selected Docker connection: the Docker daemon endpoint is invalid. Check the Docker connection or enter a username and password.",
  "Authentication error: refusing to send Docker CLI credentials to the token service at {receiver} advertised by {host} over unencrypted HTTP.",
  "Authentication error: refusing to send Docker CLI credentials to the token service at {receiver} advertised by {host}; it is not the same origin as the registry and is not a trusted authentication service.",
  "Network error: timed out contacting the registry",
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
  receiver: "auth.test:443",
  detail: "context failed",
};
const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, key: string) => samples[key] ?? `param-${key}`);

afterEach(() => _resetI18nForTests());

it.each(locales)("%s translates every registry error template with matching placeholders", (locale) => {
  const catalog = JSON.parse(readFileSync(`${catalogs}${locale}.json`, "utf8")) as Record<string, string>;
  const missing: string[] = [];
  for (const message of messages) {
    const translated = catalog[message];
    if (!translated || placeholders(translated) !== placeholders(message)) missing.push(message);
  }
  expect(missing).toEqual([]);
});

it.each(locales)("%s interpolates every registry error template at runtime", async (locale) => {
  await setLocale(locale);
  const catalog = JSON.parse(readFileSync(`${catalogs}${locale}.json`, "utf8")) as Record<string, string>;
  const failures = messages.filter((message) => txTemplate(fill(message)) !== fill(catalog[message] ?? ""));
  expect(failures).toEqual([]);
});
