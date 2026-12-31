/**
 * Surefire's test selection for a Maven run. In a reactor, `-Dtest` applies to every module, and a
 * module without a matching test fails the build ("No tests matching pattern") before the module
 * that has it runs, so every selection also lets modules without matches pass.
 * A selection is an explicit request to run those tests: it overrides `skipTests` / `maven.test.skip`
 * set as POM `<properties>` or in `.mvn/maven.config`, which would otherwise only compile. A value
 * written literally in the Surefire plugin's `<configuration>` can't be overridden from the command line.
 */
const OWN = ["-Dsurefire.failIfNoSpecifiedTests=false", "-DskipTests=false", "-Dmaven.test.skip=false"];
const replaced = (a: string) =>
  a.startsWith("-Dtest=") || /^-D(skipTests|maven\.test\.skip|surefire\.failIfNoSpecifiedTests)(=|$)/.test(a);

/** `args` running only the tests `pattern` selects (Surefire syntax), replacing an earlier selection. */
export function withMavenTests(args: readonly string[], pattern: string): string[] {
  // Maven treats everything after -- as a goal, even a -D property.
  const end = args.indexOf("--");
  const before = end < 0 ? args : args.slice(0, end);
  return [...before.filter((a) => !replaced(a)), `-Dtest=${pattern}`, ...OWN, ...(end < 0 ? [] : args.slice(end))];
}

/**
 * The tests of the package `pkg` and its subpackages, and of a package ending in the same path (`x.a.b`).
 * With slashes: Surefire 2.22 and later don't look into subpackages for `a.b.**.*`, nor 2.12 for `a.b.**`.
 */
export const mavenPackagePattern = (pkg: string) => `${pkg.replace(/\./g, "/")}/**/*`;
