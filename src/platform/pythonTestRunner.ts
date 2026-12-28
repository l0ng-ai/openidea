/**
 * Python test runner settings: Settings › Python › Testing › Default test runner, and the
 * unittest module rule Autodetect uses to run a module with unittest instead of pytest.
 */
import { validateLanguages, type PythonTestRunner } from "./languageSettings";
import { useProject } from "./project";

export type PythonTestFramework = "pytest" | "unittest";

/** Settings › Python › Testing › Default test runner. */
export function pythonTestRunner(): PythonTestRunner {
  return validateLanguages(useProject.getState().settings?.languages).python.testRunner;
}

/** A module of unittest tests (and not pytest's): Autodetect runs it with unittest. */
export function isUnittestModule(content: string): boolean {
  return (
    /^[ \t]*(?:import|from)[ \t]+unittest\b/m.test(content) && !/^[ \t]*(?:import|from)[ \t]+pytest\b/m.test(content)
  );
}

/**
 * The test runner of a Python file with no test configuration for it, like PyCharm's "Default
 * test runner": the setting, or with Autodetect, unittest for a module of unittest tests, else pytest.
 */
export function implicitPythonRunner(content: string): PythonTestFramework {
  const runner = pythonTestRunner();
  if (runner !== "auto") return runner;
  return isUnittestModule(content) ? "unittest" : "pytest";
}
