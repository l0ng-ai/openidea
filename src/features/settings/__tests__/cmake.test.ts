import { describe, expect, it } from "vitest";
import { validateSettings } from "../model/schema";
import { DEFAULT_CMAKE_PROFILE } from "@/platform/cmakeSettings";

describe("CMake settings", () => {
  it("preserves absent and explicitly empty profiles", () => {
    expect(validateSettings({}).cmake).toEqual({});
    expect(validateSettings({ cmake: { profiles: [] } }).cmake.profiles).toEqual([]);
  });
  it("keeps the preset choices and drops malformed ones", () => {
    expect(
      validateSettings({ cmake: { ignorePresets: true, enabledPresets: ["dev", 3], activeProfile: "dev" } }).cmake,
    ).toEqual({ ignorePresets: true, enabledPresets: ["dev"], activeProfile: "dev" });
    expect(validateSettings({ cmake: { ignorePresets: "yes" } }).cmake).toEqual({});
  });
  it("keeps a Visual Studio toolchain's installation and architecture", () => {
    const [vs, malformed] = validateSettings({
      toolchains: [
        { name: "VS", kind: "visualStudio", path: "C:/VS/2022", arch: "x64_arm64" },
        { name: "Bad", kind: "visualStudio", path: 4, arch: null },
      ],
    }).toolchains;
    expect(vs).toMatchObject({ kind: "visualStudio", path: "C:/VS/2022", arch: "x64_arm64" });
    expect(malformed).toMatchObject({ path: "", arch: "" });
  });
  it("keeps a Docker toolchain's image, connection and run options", () => {
    const [docker, partial] = validateSettings({
      toolchains: [
        {
          name: "Ubuntu",
          kind: "docker",
          image: "ubuntu:24.04",
          dockerConnection: "remote",
          runOptions: "--network host",
          imageUser: true,
        },
        // A toolchain saved before Docker existed, or one whose fields were cleared.
        { name: "Old", kind: "system", image: 4, imageUser: "yes" },
      ],
    }).toolchains;
    expect(docker).toMatchObject({
      kind: "docker",
      image: "ubuntu:24.04",
      dockerConnection: "remote",
      runOptions: "--network host",
      imageUser: true,
    });
    expect(partial).toMatchObject({ image: "", dockerConnection: "", runOptions: "", imageUser: false });
  });
  it("preserves argument arrays and drops malformed argument values", () => {
    const cmakeArgs = ["-DMESSAGE=two words", '-DQUOTE="hello"', ""];
    const buildArgs = ["-j", "8", "--", "LABEL=it's a build"];
    const profiles = validateSettings({ cmake: { profiles: [{ cmakeArgs, buildArgs }] } }).cmake.profiles;
    expect(profiles?.[0]).toMatchObject({ cmakeArgs, buildArgs });
    expect(
      validateSettings({ cmake: { profiles: [{ cmakeArgs: ["-DFOO=bar", 42, null] }] } }).cmake.profiles?.[0]
        ?.cmakeArgs,
    ).toEqual(["-DFOO=bar"]);
  });
  it("retains custom types and generators while normalizing malformed fields", () => {
    expect(
      validateSettings({
        cmake: {
          profiles: [
            {
              name: "Custom",
              buildType: "Coverage",
              generator: "Custom generator",
              buildArgs: 5,
              env: { KEEP: "yes", DROP: 5 },
            },
            null,
          ],
        },
      }).cmake.profiles,
    ).toEqual([
      {
        ...DEFAULT_CMAKE_PROFILE,
        name: "Custom",
        buildType: "Coverage",
        generator: "Custom generator",
        env: { KEEP: "yes" },
      },
    ]);
  });
});
