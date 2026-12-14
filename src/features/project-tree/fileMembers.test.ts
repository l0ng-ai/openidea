import { describe, expect, it } from "vitest";
import type { OutlineItem } from "@/bindings";
import { fileMemberNodes } from "./model";

const range = { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } };
const item = (name: string, kind: OutlineItem["kind"], children: OutlineItem[] = []): OutlineItem => ({
  name,
  detail: null,
  kind,
  range,
  selection_range: range,
  children,
});
const labels = (file: string, items: OutlineItem[]) => fileMemberNodes(file, items).map((n) => n.label);

// #9129: Show Members listed a Java file's class again under the file shown as that class.
describe("member rows of a file", () => {
  const members = [item("patientService", "field"), item("detail", "method")];

  it("lists the members of the type a Java or Kotlin file is named after", () => {
    const controller = item("PatientQueryController", "class", members);
    expect(labels("/p/PatientQueryController.java", [controller])).toEqual(["patientService", "detail"]);
    expect(labels("/p/PatientQueryController.java", [item("com.example", "package"), controller])).toEqual([
      "patientService",
      "detail",
    ]);
    expect(labels("/p/Order.kt", [item("Order", "class", members)])).toEqual(["patientService", "detail"]);
  });

  it("keeps the top-level declarations otherwise", () => {
    // Several top-level declarations, or one named differently: the file is shown as a file.
    expect(labels("/p/Order.kt", [item("Order", "class", members), item("main", "function")])).toEqual([
      "Order",
      "main",
    ]);
    expect(labels("/p/Helpers.java", [item("Other", "class", members)])).toEqual(["Other"]);
    expect(labels("/p/order.ts", [item("order", "class", members)])).toEqual(["order"]);
  });
});
