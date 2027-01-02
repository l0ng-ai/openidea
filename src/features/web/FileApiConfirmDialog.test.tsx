import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { setLocale } from "@/platform/i18n";
import { FileApiConfirmHost } from "./FileApiConfirmDialog";
import { enqueueFileApiConfirm, useFileApiConfirm } from "./fileApiConfirm";

afterEach(() => {
  cleanup();
  useFileApiConfirm.setState({ queue: [] });
  setLocale("en");
});

it.each([
  ["https://logs.example", "来自 https://logs.example 的外部请求想要打开："],
  ["an external web page", "来自 外部网页 的外部请求想要打开："],
  ["an app on this computer", "来自 本机上的应用 的外部请求想要打开："],
])("names who asks to open the file: %s", async (source, text) => {
  setLocale("zh");
  enqueueFileApiConfirm({ id: 1, source, path: "src/App.java", line: 3 });
  render(<FileApiConfirmHost />);
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.getByText("src/App.java:3")).toBeInTheDocument();
});
