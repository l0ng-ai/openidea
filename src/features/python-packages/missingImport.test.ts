import { describe, expect, it } from "vitest";
import { missingModule, packageFor } from "./missingImport";

describe("missingModule", () => {
  it("reads the module of each type checker's unresolved-import diagnostic", () => {
    expect(missingModule("reportMissingImports", "requests", 'Import "requests" could not be resolved')).toBe(
      "requests",
    );
    expect(
      missingModule(
        "reportMissingModuleSource",
        "yaml.parser",
        'Import "yaml.parser" could not be resolved from source',
      ),
    ).toBe("yaml.parser");
    expect(
      missingModule(
        "missing-source-for-stubs",
        "requests",
        "Stubs for `requests` are bundled with Pyrefly but the source files for the package are not found.",
      ),
    ).toBe("requests");
    expect(missingModule("unresolved-import", "numpy", "Cannot resolve imported module `numpy`")).toBe("numpy");
    expect(missingModule("missing-import", "cv2", "Cannot find module `cv2`")).toBe("cv2");
  });

  it("falls back to the name the message quotes when the range covers more", () => {
    expect(missingModule("unresolved-import", "import torch as t", "Cannot resolve imported module `torch.nn`")).toBe(
      "torch.nn",
    );
  });

  it("leaves out other diagnostics and relative imports", () => {
    expect(missingModule("reportAttributeAccessIssue", "requests", 'Cannot access "x"')).toBeNull();
    expect(missingModule(null, "requests", 'Import "requests" could not be resolved')).toBeNull();
    expect(missingModule("reportMissingImports", ".sibling", 'Import ".sibling" could not be resolved')).toBeNull();
    expect(missingModule("unresolved-import", "..", "Cannot resolve imported module `..utils`")).toBeNull();
  });
});

describe("packageFor", () => {
  it("maps import names to the distributions that provide them", () => {
    expect(packageFor("cv2")).toBe("opencv-python");
    expect(packageFor("PIL")).toBe("Pillow");
    expect(packageFor("yaml")).toBe("PyYAML");
    expect(packageFor("sklearn")).toBe("scikit-learn");
    expect(packageFor("bs4")).toBe("beautifulsoup4");
    expect(packageFor("requests")).toBe("requests");
  });

  it("doesn't offer the unrelated project that has the import's name", () => {
    expect(packageFor("slugify")).toBe("python-slugify");
    expect(packageFor("telegram.ext")).toBe("python-telegram-bot");
    expect(packageFor("jose")).toBe("python-jose");
    expect(packageFor("git")).toBe("GitPython");
    expect(packageFor("github")).toBe("PyGithub");
    expect(packageFor("rest_framework.views")).toBe("djangorestframework");
    expect(packageFor("win32com.client")).toBe("pywin32");
  });

  it("maps a submodule by its top-level package", () => {
    expect(packageFor("yaml.parser")).toBe("PyYAML");
    expect(packageFor("torch.nn.functional")).toBe("torch");
  });

  it("tells apart the projects that share the google package", () => {
    expect(packageFor("google.protobuf")).toBe("protobuf");
    expect(packageFor("google.protobuf.message")).toBe("protobuf");
    expect(packageFor("google.oauth2.credentials")).toBe("google-auth");
    expect(packageFor("google.api.annotations_pb2")).toBe("googleapis-common-protos");
    expect(packageFor("google.api_core.exceptions")).toBe("google-api-core");
    expect(packageFor("google.cloud.storage.blob")).toBe("google-cloud-storage");
    expect(packageFor("googleapiclient.discovery")).toBe("google-api-python-client");
  });

  it("offers nothing for a part of a shared package it doesn't know", () => {
    for (const module of ["google", "google.cloud", "google.protobuffer", "airflow.providers.google.cloud"])
      expect(packageFor(module)).toBeNull();
    expect(packageFor("airflow.models")).toBe("apache-airflow");
  });

  it("prefers a submodule's own project to its package's", () => {
    expect(packageFor("mpl_toolkits.basemap")).toBe("basemap");
    expect(packageFor("mpl_toolkits.mplot3d")).toBe("matplotlib");
  });

  it("offers nothing for the standard library", () => {
    for (const module of ["os", "asyncio", "tomllib", "distutils", "_thread", "xml.missing"])
      expect(packageFor(module)).toBeNull();
  });
});
