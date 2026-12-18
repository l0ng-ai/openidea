import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { JUNIT_RUNNER_MAIN, TEST_CLASSPATH, findJavaModule, isJvmApplication } from "@/platform/javaLaunch";
import { isJunitRunner, isPlainJava } from "./application";
import { junitCommandLine } from "./junitType";
import { produceContext } from "./producers";
import { detectRunTargets, targetConfig } from "./targets";

const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
  name: over.id,
  command: "x",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...over,
});
const maven = cfg({ id: "maven:test", kind: "maven", args: ["test"], isTest: true });

const junit5 = `package a;
import org.junit.jupiter.api.Test;
class OrderTest {
  @Test void ships() {}
}
`;
const testng = `package a;
import org.testng.annotations.Test;
public class OrderNgTest {
  @Test public void ships() {}
}
`;
const withMain = `package a;
import org.junit.jupiter.api.Test;
class OrderTest {
  public static void main(String[] args) {}
  @Test void ships() {}
}
`;

const at = (content: string, rel: string, configs: RunConfig[], kind: "suite" | "test") =>
  targetConfig(
    detectRunTargets(content, rel).find((t) => t.kind === kind)!,
    rel,
    configs,
    content,
  );

describe("tests of a Java project without a build tool", () => {
  it("run a class or a method with OpenIDEA's runner, JUnit and TestNG alike", () => {
    for (const [content, cls] of [
      [junit5, "a.OrderTest"],
      [testng, "a.OrderNgTest"],
    ] as const) {
      const suite = at(content, `test/a/T.java`, [], "suite")!;
      expect(suite.args).toEqual(["-ea", "-cp", TEST_CLASSPATH, JUNIT_RUNNER_MAIN, cls]);
      expect(isJunitRunner(suite)).toBe(true);
      expect(at(content, `test/a/T.java`, [], "test")!.args.at(-1)).toBe(`${cls}#ships`);
    }
  });

  it("leaves projects with a build tool, and non-Java files, alone", () => {
    expect(isPlainJava("test/a/T.java", [maven])).toBe(false);
    expect(isPlainJava("test/a/T.kt", [])).toBe(false);
    expect(isPlainJava("test/a/T.java", [cfg({ id: "sbt", kind: "sbt" })])).toBe(false);
    // A Maven module beside the plain folder does not claim it.
    expect(isPlainJava("plain/a/T.java", [{ ...maven, cwd: "service" }])).toBe(true);
    expect(isPlainJava("service/a/T.java", [{ ...maven, cwd: "service" }])).toBe(false);
  });

  it("runs the test class for the file, but a class with a main method stays a program", () => {
    const produce = (content: string) =>
      produceContext(
        { root: "/p", path: "/p/test/a/T.java", content, configs: [] } as never,
        { tool: () => undefined } as never,
      );
    expect(produce(junit5)?.config?.args.at(-2)).toBe(JUNIT_RUNNER_MAIN);
    expect(produce(withMain)?.config?.args ?? []).not.toContain(JUNIT_RUNNER_MAIN);
  });

  it("turns each test kind of a JUnit configuration into a runner selector", () => {
    const last = (p: Record<string, string>) => junitCommandLine({ module: ".", ...p }, []).args.at(-1);
    expect(last({ testKind: "all" })).toBe("--all");
    expect(last({ testKind: "package", packageName: " a.b " })).toBe("--package=a.b");
    expect(last({ testKind: "class", className: "a.OrderTest" })).toBe("a.OrderTest");
    expect(last({ testKind: "method", className: "a.OrderTest", methodName: "ships" })).toBe("a.OrderTest#ships");
    expect(last({ testKind: "pattern", pattern: "*IT, a.**.*Test," })).toBe("--pattern=*IT,a.**.*Test");
    // Incomplete configurations have no command.
    const incomplete: Record<string, string>[] = [
      { testKind: "package" },
      { testKind: "class" },
      { testKind: "pattern", pattern: " , " },
    ];
    for (const p of incomplete) expect(junitCommandLine({ module: ".", ...p }, []).command).toBe("");
    const line = junitCommandLine({ module: "lib", testKind: "all", vmOptions: "-Xmx1g -Da=b" }, []);
    expect(line).toEqual({
      command: "java",
      args: ["-Xmx1g", "-Da=b", "-ea", "-cp", TEST_CLASSPATH, JUNIT_RUNNER_MAIN, "--all"],
      cwd: "lib",
    });
  });

  it("launches that configuration as a Java application of its module", async () => {
    const config = cfg({
      id: "junit:x",
      kind: "junit",
      args: junitCommandLine({ module: ".", testKind: "all" }, []).args,
      params: { module: "." },
    });
    expect(isJvmApplication(config)).toBe(true);
    expect(isJunitRunner(config)).toBe(true);
    expect(await findJavaModule(config)).toBe("");
    expect(await findJavaModule({ ...config, params: { module: "lib" } })).toBe("lib");
    // A JUnit configuration run through Maven is not.
    expect(isJvmApplication(cfg({ id: "junit:m", kind: "junit", args: ["test"] }))).toBe(false);
  });
});
