import { describe, expect, it } from "vitest";
import { logCallLines } from "./logCalls";

/** The text of the statements found, trimmed. */
const found = (source: string, message: string) =>
  logCallLines(source, message).map((line) => source.split("\n")[line]!.trim());

describe("logCallLines", () => {
  it("finds the statement by the constant parts of its message, in order", () => {
    const source = `
class OrderService {
  void save(int id) {
    log.info("Saving order {} of {}", id, user);
    log.info("Order {} saved", id);
    LOGGER.warn("of Saving order " + id);
    System.out.println("Saving order 7 of ann");
  }
}`;
    expect(found(source, " - Saving order 7 of ann")).toEqual(['log.info("Saving order {} of {}", id, user);']);
    expect(found(source, ": Order 7 saved")).toEqual(['log.info("Order {} saved", id);']);
    expect(found(source, ": Order 7 rejected")).toEqual([]);
  });

  it.each([
    ['logger.error(MARKER, "Can\'t open \\"{}\\"", path, e);', 'Can\'t open "a.txt"'],
    ['logger.log(Level.INFO, "Started {0} in {1}", args);', "Started app in 3"],
    ['log.info(String.format("Loaded %d rows, %.1f%% done", n, p));', "Loaded 10 rows, 5.0% done"],
    ['logger.info("a" + call("x", 1) + "b");', "a? x b"],
    ['logger.info { "Order $id of ${user.name} saved" }', "Order 7 of ann saved"],
    ['logger().debug("Ready")', "Ready"],
    ['log.atInfo().log("Ready {}", x);', "Ready 1"],
    ['log.info("""\n      Text block\n    """);', "      Text block"],
    ['log.warn("first\\nsecond");', "first"],
  ])("reads %s", (statement, message) => {
    expect(logCallLines(`\n${statement}\n`, message)).toHaveLength(message.startsWith("      ") ? 0 : 1);
  });

  it("skips comments, messages without constant text and other calls", () => {
    const source = `
// log.info("Ready");
/* log.info("Ready"); */
log.info(message);
log.info("{}", value);
catalog.show("Ready");
String url = "http://x"; log.info("Ready");`;
    expect(found(source, "Ready")).toEqual(['String url = "http://x"; log.info("Ready");']);
  });

  it("returns every statement that can have printed the line", () => {
    expect(logCallLines('log.info("Done");\nlog.warn("Done");', "Done")).toEqual([0, 1]);
  });
});
