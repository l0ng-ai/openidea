import { expect, it } from "vitest";
import type { RunConfig } from "@/bindings";
import { composePortOverlaps } from "./composePortOverlaps";

const config = (id: string, ports: string[]): RunConfig => ({
  id,
  name: id,
  target: "stack",
  kind: "shell",
  command: "echo",
  env: {},
  args: [],
  cwd: null,
  isTest: false,
  detected: false,
  debugAdapter: null,
  composeOverride: { ports, runOptions: "" },
});
function overlap(a: string, b: string) {
  return [
    ...composePortOverlaps(config("Green", [a]), [config("Blue", [b])], {
      id: "stack",
      ports: [],
      runOptions: "",
    }).keys(),
  ];
}

it.each([
  [":8080:80", "127.0.0.1:8080:8080", "8080/TCP"],
  ["127.0.0.1:8080:80/tcp", "8080:81", "8080/TCP"],
  ["0.0.0.0:53:55/udp", "127.0.0.1:53:53/udp", "53/UDP"],
  ["[::]:8080:80", "[::1]:8080:8000", "8080/TCP"],
  ["[::ffff:127.0.0.1]:80:80", "127.0.0.1:80:80", "80/TCP"],
  ["[::ffff:c000:201]:80:80", "192.0.2.1:80:80", "80/TCP"],
  ["[127.0.0.1]:80:80", "127.0.0.1:80:80", "80/TCP"],
  ["80:80/", "80:80/tcp", "80/TCP"],
  ["[2001:0db8::1]:9:80/sctp", "2001:db8::1:9:90/sctp", "9/SCTP"],
  ["1-65535:1-65535", "65534-65535:11-12", "65534-65535/TCP"],
  ["127.0.0.1:8090-8099:80-89", "8090:1", "8090/TCP"],
])("finds the fixed host interval shared by %s and %s", (a, b, label) => {
  expect.soft(overlap(a, b)).toEqual([label]);
  expect.soft(overlap(b, a)).toEqual([label]);
});

it.each([
  ["127.0.0.1:80:80", "127.0.0.2:80:80"],
  ["[::1]:80:80", "0.0.0.0:80:80"],
  ["[::ffff:127.0.0.1]:80:80", "[::]:80:80"],
  ["80:80", "81:80"],
  ["80:80", "80:80/udp"],
  ["81-83:11-13", "80:80"],
])("keeps distinct bindings apart: %s vs %s", (a, b) => {
  expect.soft(overlap(a, b)).toEqual([]);
  expect.soft(overlap(b, a)).toEqual([]);
});

it.each([
  "80",
  "80/tcp",
  "80-81",
  ":80",
  "127.0.0.1::80",
  "0:80",
  "80-90:80",
  "80-81:1-3",
  "81-80:2-1",
  "80:0",
  "80:65536",
  "65536:1",
  "80:1/http",
  "999.0.0.1:80:80",
  "[:::]:80:80",
  "[::1:80:80",
  "foo:80:80",
  "80:1/tcp/junk",
  "-1:80",
])("ignores malformed or dynamically assigned publications: %s", (value) => {
  expect(overlap(value, "1-65535:1-65535")).toEqual([]);
});
