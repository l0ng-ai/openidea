import { describe, expect, it } from "vitest";
import { isRequirementsFile } from "./pythonManifests";

describe("isRequirementsFile", () => {
  it.each([
    "/p/requirements.txt",
    "/p/requirements-dev.txt",
    "/p/dev-requirements.txt",
    "/p/test_requirements.txt",
    "/p/requirements/base.txt",
    "/p/requirements/dev-requirements.txt",
    "requirements/base.txt",
  ])("takes %s", (path) => expect(isRequirementsFile(path, "/p")).toBe(true));

  it.each([
    "/p/constraints.txt",
    "/p/myrequirements.txt",
    "/p/dev-requirements.in",
    "/p/requirements/constraints.txt",
    "/p/requirements/base.in",
    "/p/requirements/old/base.txt",
    "/p/dev-requirements/base.txt",
  ])("leaves %s", (path) => expect(isRequirementsFile(path, "/p")).toBe(false));

  it("doesn't take every text file of a project folder called requirements", () => {
    expect(isRequirementsFile("/w/requirements/notes.txt", "/w/requirements")).toBe(false);
    expect(isRequirementsFile("/w/requirements/requirements.txt", "/w/requirements")).toBe(true);
    expect(isRequirementsFile("/w/requirements/requirements/base.txt", "/w/requirements")).toBe(true);
  });
});
