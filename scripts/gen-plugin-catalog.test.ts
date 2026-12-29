// @vitest-environment node
import { expect, it } from "vitest";
import { closeTagsAsOpened, summary } from "./gen-plugin-catalog.ts";

it("takes the first paragraph of a description, as plain text", () => {
  expect(summary("Plain text, as it is: 2 * 3 * 4, snake_case_name.")).toBe(
    "Plain text, as it is: 2 * 3 * 4, snake_case_name.",
  );
  expect(summary("**Bold** with `code` and a [link](https://x.dev/a).\n\n- a list\n- below")).toBe(
    "Bold with code and a link.",
  );
  expect(summary("# Title\n\nThe text\ngoes on.\n\n## More\n\nRest")).toBe("The text goes on.");
  // An empty heading, and one with its text right below.
  expect(summary("### \nWork with it.\n\n- a")).toBe("Work with it.");
  expect(summary("- one\n- **two**")).toBe("one two");
  expect(summary("[Releases](https://x.dev/r)\n\nFormats JSON.")).toBe("Formats JSON.");
  expect(summary("[Releases](https://x.dev/r)")).toBe("Releases");
  expect(summary("# Only a title")).toBe("Only a title");
  expect(summary("")).toBe("");
});

it("closes the tags of an icon as they were opened", () => {
  const good =
    '<svg viewBox="0 0 1 1"><defs><linearGradient id="a>b"><stop offset="0"/></linearGradient></defs><g><path d="M0 0"/></g></svg>';
  expect(closeTagsAsOpened(good.replace("</linearGradient>", "</lineargradient>"))).toBe(good);
  expect(closeTagsAsOpened(good)).toBe(good);
});
