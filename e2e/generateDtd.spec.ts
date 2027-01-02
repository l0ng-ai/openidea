import { expect, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/orders.xml";
const TEXT = `<?xml version="1.0"?>
<orders>
  <order id="1"><item>Tea</item><item>Milk</item></order>
  <order id="2" paid="yes"/>
</orders>
`;

test("Generate DTD from XML File puts a DTD under the XML declaration, once", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ file, text }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const servicesModule = "/src/workbench/contributions.ts";
      const [{ docBackend }, { editorService }] = await Promise.all([
        import(/* @vite-ignore */ backendModule),
        import(/* @vite-ignore */ servicesModule),
      ]);
      docBackend().files.set(file, text);
      await editorService().openFile(file);
    },
    { file: FILE, text: TEXT },
  );
  const lines = page.locator('.cm-editor[data-language="XML"] .cm-line');
  await lines.first().click();
  const generate = () =>
    page.evaluate(async () => {
      const actionsModule = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actionsModule)).executeAction("xml.generateDtd");
    });
  await generate();
  const expected = [
    '<?xml version="1.0"?>',
    "<!DOCTYPE orders [",
    "  <!ELEMENT orders (order+)>",
    "  <!ELEMENT order (item*)>",
    "  <!ATTLIST order",
    "    id CDATA #REQUIRED",
    "    paid CDATA #IMPLIED>",
    "  <!ELEMENT item (#PCDATA)>",
    "]>",
    ...TEXT.split("\n").slice(1),
  ];
  await expect(lines).toHaveText(expected);

  await generate();
  await expect(page.getByText("The file already has a DOCTYPE.")).toBeVisible();
  await expect(lines).toHaveText(expected);
});
