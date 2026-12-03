import { describe, expect, it } from "vitest";
import {
  deriveDefaultMavenSettings,
  parseLocalRepository,
  repositoryAfterSettingsRead,
  settingsAfterHomeChange,
} from "../languages/mavenPaths";

describe("deriveDefaultMavenSettings", () => {
  it("puts settings.xml under the home's conf folder", () => {
    expect(deriveDefaultMavenSettings("/opt/maven-3.9")).toBe("/opt/maven-3.9/conf/settings.xml");
    expect(deriveDefaultMavenSettings("  /opt/maven-3.9/  ")).toBe("/opt/maven-3.9/conf/settings.xml");
  });

  it("keeps Windows separators and reduces a bin or mvn path to the home", () => {
    expect(deriveDefaultMavenSettings("C:\\tools\\maven")).toBe("C:\\tools\\maven\\conf\\settings.xml");
    expect(deriveDefaultMavenSettings("C:\\tools\\maven\\bin")).toBe("C:\\tools\\maven\\conf\\settings.xml");
    expect(deriveDefaultMavenSettings("C:\\tools\\maven\\bin\\mvn.cmd")).toBe("C:\\tools\\maven\\conf\\settings.xml");
    expect(deriveDefaultMavenSettings("/opt/maven-3.9/bin/mvn")).toBe("/opt/maven-3.9/conf/settings.xml");
  });

  it("derives nothing for the Auto (empty) home", () => {
    expect(deriveDefaultMavenSettings("")).toBeNull();
    expect(deriveDefaultMavenSettings("   ")).toBeNull();
  });
});

describe("parseLocalRepository", () => {
  it("reads localRepository from a settings file", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <settings>
        <localRepository>/data/m2/repository</localRepository>
      </settings>`;
    expect(parseLocalRepository(xml)).toBe("/data/m2/repository");
  });

  it("ignores comments and tolerates a namespace prefix and attributes", () => {
    const xml = `<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
      <!-- <localRepository>/old</localRepository> -->
      <mvn:localRepository scope="user">
        /new/repository
      </mvn:localRepository>
    </settings>`;
    expect(parseLocalRepository(xml)).toBe("/new/repository");
  });

  it("returns null when the file sets no localRepository or the value is blank", () => {
    expect(parseLocalRepository("<settings><mirrors /></settings>")).toBeNull();
    expect(parseLocalRepository("<settings><localRepository>  </localRepository></settings>")).toBeNull();
    expect(parseLocalRepository("")).toBeNull();
  });

  it("decodes XML entities in the path", () => {
    expect(parseLocalRepository("<settings><localRepository>/a&amp;b/repo</localRepository></settings>")).toBe(
      "/a&b/repo",
    );
  });
});

describe("settingsAfterHomeChange", () => {
  it("fills an empty field from the new home", () => {
    expect(settingsAfterHomeChange("", "", "/opt/maven-3.9")).toBe("/opt/maven-3.9/conf/settings.xml");
  });

  it("follows the new home while the field still holds the previous home's path", () => {
    expect(settingsAfterHomeChange("/opt/maven-3.8/conf/settings.xml", "/opt/maven-3.8", "/opt/maven-3.9")).toBe(
      "/opt/maven-3.9/conf/settings.xml",
    );
  });

  it("keeps a path the user set", () => {
    expect(settingsAfterHomeChange("/custom/settings.xml", "/opt/maven-3.8", "/opt/maven-3.9")).toBeNull();
  });

  it("does nothing when the home is cleared", () => {
    expect(settingsAfterHomeChange("/opt/maven-3.9/conf/settings.xml", "/opt/maven-3.9", "")).toBeNull();
  });
});

describe("repositoryAfterSettingsRead", () => {
  it("fills an empty repository", () => {
    expect(repositoryAfterSettingsRead("", null, "/data/m2/repository")).toBe("/data/m2/repository");
  });

  it("updates a value it filled before", () => {
    expect(repositoryAfterSettingsRead("/old", "/old", "/new")).toBe("/new");
  });

  it("keeps a repository the user set", () => {
    expect(repositoryAfterSettingsRead("/mine", null, "/from/settings")).toBeNull();
  });

  it("does nothing when the settings file sets no repository", () => {
    expect(repositoryAfterSettingsRead("", null, null)).toBeNull();
  });
});
