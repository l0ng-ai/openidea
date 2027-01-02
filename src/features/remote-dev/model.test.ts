import { expect, it } from "vitest";
import { typedDirectory, withoutTrailingSlash } from "./model";

it.each([
  ["/", "/", ""],
  ["/home/robin/de", "/home/robin/", "de"],
  ["  /srv/my shop/a b", "/srv/my shop/", "a b"],
  ['/srv/-rf/it\'s "ok"/資', '/srv/-rf/it\'s "ok"/', "資"],
  ["/srv/a\\b", "/srv/", "a\\b"],
  ["~", "~/", ""],
  ["~/", "~/", ""],
  ["~/.con", "~/", ".con"],
  ["..", "~/../", ""],
  ["../sha", "~/../", "sha"],
  ["/srv/app/..", "/srv/app/../", ""],
  ["/srv/app/../o", "/srv/app/../", "o"],
  ["pro", "~/", "pro"],
  ["C:/work/de", "C:/work/", "de"],
  ["C:\\work\\de", "C:\\work\\", "de"],
  ["\\\\wsl.localhost\\Ubuntu\\home\\pr", "\\\\wsl.localhost\\Ubuntu\\home\\", "pr"],
  ["//wsl.localhost/Ubuntu/ho", "//wsl.localhost/Ubuntu/", "ho"],
])("completes %j from %j", (text, directory, name) => {
  expect(typedDirectory(text)).toEqual({ directory, name });
});

it.each([" ", "C:", "C:work\\de", "\\\\", "\\\\wsl.localhost\\Ub", "//server/sh"])(
  "completes nothing for %j",
  (text) => {
    expect(typedDirectory(text)).toBeNull();
  },
);

it.each([
  ["/srv/app/", "/srv/app"],
  ["/srv/app", "/srv/app"],
  ["/", "/"],
  ["~/", "~"],
  ["/srv/back\\", "/srv/back\\"],
  ["/srv/back\\/", "/srv/back\\"],
  ["/srv/app /", "/srv/app /"],
  ["C:/", "C:/"],
  ["C:\\work\\", "C:\\work"],
])("opens %j as %j", (path, opened) => {
  expect(withoutTrailingSlash(path)).toBe(opened);
});
