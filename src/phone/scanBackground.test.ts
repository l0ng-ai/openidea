import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";

const splash = readFileSync("public/splash.css", "utf8");
const gate = readFileSync("src/phone/PhoneGate.module.css", "utf8").replace(/:global\(([^)]*)\)/g, "$1");
const root = document.documentElement;
let sheet: HTMLStyleElement;

beforeEach(() => {
  sheet = document.createElement("style");
  // jsdom does not resolve custom properties in shorthands.
  sheet.textContent = `${splash}\n${gate}`.replace(/var\(--bg-frame.*;/g, "rgb(38, 40, 44);");
  document.head.append(sheet);
});

afterEach(() => {
  sheet.remove();
  root.removeAttribute("data-theme");
  root.removeAttribute("data-phone-scanning");
});

it.each(["light", "dark", "dark-hc"])("the page lets the camera through while scanning in %s", (theme) => {
  root.dataset.theme = theme;
  expect(getComputedStyle(document.body).backgroundColor).toBe("rgb(38, 40, 44)");
  root.toggleAttribute("data-phone-scanning", true);
  expect(getComputedStyle(document.body).backgroundColor).toBe("rgba(0, 0, 0, 0)");
});
