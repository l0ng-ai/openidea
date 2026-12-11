import { afterEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useBuildModel, withMavenProfiles, withMavenRunnerToggles } from "./buildModel";

const config = (over: Partial<RunConfig> & { id: string }): RunConfig =>
  ({
    name: over.id,
    kind: "maven",
    command: "mvn",
    args: ["install", "-DskipTests"],
    cwd: "shop-server",
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
    ...over,
  }) as RunConfig;

afterEach(() => {
  useBuildModel.setState({ mavenOffline: false, mavenSkipTests: false, mavenProfiles: {} });
});

// #9567: a reused run configuration keeps the `-P` its args were saved with, so a profile checked
// in the Maven tool window is ignored — Maven falls back to `activeByDefault` and builds the
// wrong artifact. Like the tool window's Offline / Skip Tests toggles, the checked profiles are
// current state, so they are composed onto the command line at launch instead of living in args.
describe("withMavenProfiles", () => {
  it("appends the checked profiles to a reused configuration that has none", () => {
    // The issue's shape: profiles of the module's own POM, a reused saved configuration, no -P.
    useBuildModel.setState({ mavenProfiles: { [JSON.stringify(["shop-server", "prod"])]: true } });
    const reused = config({ id: "maven:goal:shop-server/pom.xml:install", args: ["install", "-DskipTests"] });
    expect(withMavenProfiles(reused).args).toEqual(["install", "-DskipTests", "-Pprod"]);
  });

  it("replaces the -P the configuration was saved with, and re-enables defaults turned off", () => {
    useBuildModel.setState({
      mavenProfiles: {
        [JSON.stringify([null, "dev"])]: false,
        [JSON.stringify([null, "prod"])]: true,
      },
    });
    const saved = config({ id: "maven:goal:pom.xml:install", cwd: null, args: ["install", "-Pdev"] });
    expect(withMavenProfiles(saved).args).toEqual(["install", "-Pprod,!dev"]);
  });

  it("filters profile choices of other workspace members by the configuration's cwd", () => {
    useBuildModel.setState({ mavenProfiles: { [JSON.stringify(["shop-api", "prod"])]: true } });
    const saved = config({ id: "maven:goal:shop-server/pom.xml:install", args: ["install"] });
    expect(withMavenProfiles(saved).args).toEqual(["install"]);
    const api = config({ id: "maven:goal:shop-api/pom.xml:install", cwd: "shop-api", args: ["install"] });
    expect(withMavenProfiles(api).args).toEqual(["install", "-Pprod"]);
  });

  it("keeps the saved configuration as is while nothing is explicitly chosen", () => {
    const saved = config({ id: "maven:goal:pom.xml:install", args: ["install", "-Pprod"] });
    expect(withMavenProfiles(saved)).toBe(saved);
  });

  it("lets an explicit --activate-profiles decide and composes after the runner toggles", () => {
    const saved = config({ id: "maven:goal:pom.xml:install", args: ["install", "--activate-profiles=prod"] });
    expect(withMavenProfiles(saved).args).toEqual(["install", "--activate-profiles=prod"]);
    useBuildModel.setState({
      mavenSkipTests: true,
      mavenProfiles: { [JSON.stringify(["shop-server", "prod"])]: true },
    });
    const toggles = withMavenRunnerToggles(config({ id: "c", args: ["install"] }));
    expect(toggles.args).toEqual(["install", "-DskipTests"]);
    expect(withMavenProfiles(toggles).args).toEqual(["install", "-DskipTests", "-Pprod"]);
  });

  it("leaves non-Maven configurations alone", () => {
    useBuildModel.setState({ mavenProfiles: { [JSON.stringify(["shop-server", "prod"])]: true } });
    const gradle = config({ id: "g", kind: "gradle", command: "./gradlew" });
    expect(withMavenProfiles(gradle)).toBe(gradle);
  });
});
