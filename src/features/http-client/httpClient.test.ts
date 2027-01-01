import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { bodyKind, formatMs, formatResponseSize, formatSize, prettyBody, prettyMarkup } from "./format";
import { httpLanguage } from "./language";

describe("response bodies", () => {
  it("detects the kind from the content type, else the content", () => {
    expect(bodyKind("application/json; charset=utf-8", "x")).toBe("json");
    expect(bodyKind("application/problem+json", "x")).toBe("json");
    expect(bodyKind("text/html", "")).toBe("html");
    expect(bodyKind("application/xml", "")).toBe("xml");
    expect(bodyKind(null, ' {"a":1}')).toBe("json");
    expect(bodyKind(null, "{not json")).toBe("text");
    expect(bodyKind(null, "<!DOCTYPE html><html></html>")).toBe("html");
    expect(bodyKind(null, "<?xml version='1.0'?><a/>")).toBe("xml");
    expect(bodyKind(null, "plain")).toBe("text");
  });

  it("ignores format names in Content-Type parameters", () => {
    expect(bodyKind('application/xml; profile="https://example.org/json"', "<item/>")).toBe("xml");
    expect(bodyKind('text/plain; name="index.html"', "plain")).toBe("text");
    expect(bodyKind('text/plain; name="index.html"', '{"id":1}')).toBe("json");
  });

  it("pretty-prints JSON and leaves invalid JSON alone", () => {
    expect(prettyBody("json", '{"a":[1,2],"b":null}')).toBe('{\n  "a": [\n    1,\n    2\n  ],\n  "b": null\n}');
    expect(prettyBody("json", "{oops")).toBe("{oops");
  });

  it("shows every occurrence of a repeated key in a JSON response", () => {
    expect(prettyBody("json", '{"id":9007199254740993,"status":"ok","id":2}')).toBe(
      '{\n  "id": 9007199254740993,\n  "status": "ok",\n  "id": 2\n}',
    );
  });

  it("keeps numeric values exact while formatting (defaults over raw)", () => {
    expect(prettyBody("json", '{"id":9007199254740993,"amount":1.0000000000000000002}')).toBe(
      '{\n  "id": 9007199254740993,\n  "amount": 1.0000000000000000002\n}',
    );
    expect(prettyBody("json", "[1.0, -0, 1e-400, 1E5, 123456789012345678901234567890]")).toBe(
      "[\n  1.0,\n  -0,\n  1e-400,\n  1E5,\n  123456789012345678901234567890\n]",
    );
    expect(prettyBody("json", '{"nested":{"deep":{"id":9007199254740993}}}')).toBe(
      '{\n  "nested": {\n    "deep": {\n      "id": 9007199254740993\n    }\n  }\n}',
    );
  });

  it("recognizes and indents XML with non-ASCII element names", () => {
    const body = "<订单><编号>42</编号><état>ok</état></订单>";
    expect(bodyKind(null, body)).toBe("xml");
    expect(prettyBody("xml", body)).toBe("<订单>\n  <编号>42</编号>\n  <état>ok</état>\n</订单>");
    const kept = '<a xml:space="preserve"><名> x </名>  y  </a>';
    expect(prettyMarkup(kept + "<b/>")).toBe(kept + "\n<b/>");
  });

  it("preserves text and nested markup in xml:space regions while formatting siblings", () => {
    const kept = '<code xml:space="preserve">  007  </code>';
    const nested = "<p xml:space = 'preserve'> one <b>  two  </b> three </p>";
    expect(prettyBody("xml", `<root>${kept}${nested}<end/></root>`)).toBe(
      ["<root>", `  ${kept}`, `  ${nested}`, "  <end/>", "</root>"].join("\n"),
    );
  });

  it("does not read xml:space in a quoted value as an attribute", () => {
    const tag = `<p title="xml:space='preserve'">`;
    expect(prettyMarkup(`${tag}<b>text</b></p>`)).toBe(`${tag}\n  <b>text</b>\n</p>`);
  });

  it("preserves whitespace-only content and stops at the matching end tag", () => {
    const kept = '<x xml:space="preserve"><x>  </x><y/><!-- end --><![CDATA[ <b> ]]></x>';
    expect(prettyMarkup(kept + "<z/>")).toBe(kept + "\n<z/>");
  });

  it("re-indents XML, keeping text-only elements on one line", () => {
    expect(prettyMarkup('<?xml version="1.0"?><a><b>1</b><c/><d><e>x</e></d><f></f></a>')).toBe(
      [
        '<?xml version="1.0"?>',
        "<a>",
        "  <b>1</b>",
        "  <c/>",
        "  <d>",
        "    <e>x</e>",
        "  </d>",
        "  <f></f>",
        "</a>",
      ].join("\n"),
    );
  });

  it("does not end a verbatim HTML element at a longer tag name", () => {
    for (const element of [
      '<script>const tag = "</scripture>";</script>',
      '<style>p::after { content: "</style-guide>"; }</STYLE>',
      "<textarea>  </textarea2>  more  </textarea >",
      "<pre><prefix>one</prefix>  two  </pre>",
    ]) {
      expect(prettyMarkup(`<div>${element}<p>next</p></div>`, true)).toBe(
        ["<div>", `  ${element}`, "  <p>next</p>", "</div>"].join("\n"),
      );
    }
  });

  it("keeps textarea values verbatim when formatting HTML", () => {
    const field = '<TEXTAREA name="code">  007  \n<b>text</b>  </TEXTAREA>';
    expect(prettyBody("html", `<form>${field}<input></form>`)).toBe(
      ["<form>", `  ${field}`, "  <input>", "</form>"].join("\n"),
    );
    expect(prettyMarkup("<textarea>  007  </textarea>", true)).toBe("<textarea>  007  </textarea>");
    expect(prettyMarkup("<textarea>  007  </textarea>")).toBe("<textarea>007</textarea>");
  });

  it("re-indents HTML with void elements and raw script contents", () => {
    const html =
      "<html><head><meta charset=utf-8><script>if (a < b) { x(); }</script></head><body><p>Hi</p><br></body></html>";
    expect(prettyMarkup(html, true)).toBe(
      [
        "<html>",
        "  <head>",
        "    <meta charset=utf-8>",
        "    <script>if (a < b) { x(); }</script>",
        "  </head>",
        "  <body>",
        "    <p>Hi</p>",
        "    <br>",
        "  </body>",
        "</html>",
      ].join("\n"),
    );
  });

  it("ends HTML elements whose end tag is omitted", () => {
    const lines = (body: string) => prettyMarkup(body, true).split("\n");
    expect(lines("<ul><li>One<li>Two <b>bold</b><li><ul><li>Nested</ul></ul><p>After")).toEqual([
      "<ul>",
      "  <li>One",
      "  <li>",
      "    Two",
      "    <b>bold</b>",
      "  <li>",
      "    <ul>",
      "      <li>Nested",
      "    </ul>",
      "</ul>",
      "<p>After",
    ]);
    expect(lines("<table><thead><tr><th>A<th>B<tbody><tr><td>1<td><p>2<tr><td>3</table><hr>")).toEqual([
      "<table>",
      "  <thead>",
      "    <tr>",
      "      <th>A",
      "      <th>B",
      "  <tbody>",
      "    <tr>",
      "      <td>1",
      "      <td>",
      "        <p>2",
      "    <tr>",
      "      <td>3",
      "</table>",
      "<hr>",
    ]);
    expect(lines("<DIV><P>One<P>Two<br>more<PRE> x </PRE><p>Three</DIV><dl><dt>T<dd>D<dt>U</dl>")).toEqual([
      "<DIV>",
      "  <P>One",
      "  <P>",
      "    Two",
      "    <br>",
      "    more",
      "  <PRE> x </PRE>",
      "  <p>Three",
      "</DIV>",
      "<dl>",
      "  <dt>T",
      "  <dd>D",
      "  <dt>U",
      "</dl>",
    ]);
  });

  it("ends options without an end tag at their select", () => {
    expect(
      prettyMarkup("<p><select><option>a<optgroup><option>b<option>c<optgroup><option>d</select><b>t</b></p>", true),
    ).toBe(
      [
        "<p>",
        "  <select>",
        "    <option>a",
        "    <optgroup>",
        "      <option>b",
        "      <option>c",
        "    <optgroup>",
        "      <option>d",
        "  </select>",
        "  <b>t</b>",
        "</p>",
      ].join("\n"),
    );
  });

  it("keeps the indentation at a stray or misnested HTML end tag", () => {
    // `<div>` ends the paragraph, so its `</p>` has nothing to end.
    expect(prettyMarkup("<main><p>a<div>b</div></p><i>c</i></main>", true)).toBe(
      ["<main>", "  <p>a", "  <div>b</div>", "  </p>", "  <i>c</i>", "</main>"].join("\n"),
    );
    expect(prettyMarkup("<div><b><i><br></b></i><u>c</u></div>", true)).toBe(
      ["<div>", "  <b>", "    <i>", "      <br>", "  </b>", "  </i>", "  <u>c</u>", "</div>"].join("\n"),
    );
    // The `</div>` ends the unclosed `<nav>` as well; the `</a>` leaves the `<p>` inside it open.
    expect(prettyMarkup("<ul><li><div><nav><br></div></div></li><li>b</li></ul>", true)).toBe(
      [
        "<ul>",
        "  <li>",
        "    <div>",
        "      <nav>",
        "        <br>",
        "    </div>",
        "    </div>",
        "  </li>",
        "  <li>b</li>",
        "</ul>",
      ].join("\n"),
    );
    expect(prettyMarkup("<div><a><div><br></a></div><u>c</u></div>", true)).toBe(
      ["<div>", "  <a>", "    <div>", "      <br>", "    </a>", "  </div>", "  <u>c</u>", "</div>"].join("\n"),
    );
    // An end tag in a cell or a nested list ends nothing outside it.
    expect(prettyMarkup("<div><table><tr><td><br></div></table><u>c</u></div>", true)).toBe(
      [
        "<div>",
        "  <table>",
        "    <tr>",
        "      <td>",
        "        <br>",
        "        </div>",
        "  </table>",
        "  <u>c</u>",
        "</div>",
      ].join("\n"),
    );
  });

  it("ends HTML elements only where a parser does", () => {
    /** Start tags with their depth: `ul0 li1`. */
    const nesting = (body: string) =>
      prettyMarkup(body, true)
        .split("\n")
        .flatMap((l) => /^( *)<(\w+)/.exec(l)?.slice(1) ?? [])
        .map((v, i) => (i % 2 ? `${v} ` : v.length / 2))
        .join("")
        .trim();
    // Text between misnested inline tags.
    expect(nesting("<div><b><i>x</b></i><u>c</u></div>")).toBe("0div 1b 2i 1u");
    expect(nesting("<div><span>x</div></span><p>a</p>")).toBe("0div 1span 0p");
    // A cell ends the list left open in the cell before it, and an item the button.
    expect(nesting("<table><tr><td><ul><li>x</li></td><td>y</td></tr><tr><td>z</table>")).toBe(
      "0table 1tr 2td 3ul 4li 2td 1tr 2td",
    );
    expect(nesting("<ul><li><button><br></li><li>b</li></ul>")).toBe("0ul 1li 2button 3br 1li");
    // An item in a section of another item, though not in a `<div>`.
    expect(nesting("<ul><li><section><li>a</li></section></li></ul>")).toBe("0ul 1li 2section 3li");
    expect(nesting("<ul><li><button><li>a</li></button></ul>")).toBe("0ul 1li 2button 3li");
    expect(nesting("<ul><li><div><li>a</ul>")).toBe("0ul 1li 2div 1li");
    // `</form>` ends the form alone.
    expect(nesting("<div><form><div><br></form></div><p>x</p></div><i>k</i>")).toBe("0div 1form 2div 3br 1p 0i");
    expect(nesting("<div><h1>Title</h2><p>x</p></div><p>y</p>")).toBe("0div 1h1 1p 0p");
    expect(nesting("<div><object><br></div></object><p>x</p></div>")).toBe("0div 1object 2br 1p");
    // HTML in an SVG description.
    expect(nesting("<p><svg><desc><p>x</p></desc><path/></svg></p><i>k</i>")).toBe("0p 1svg 2desc 3p 2path 0i");
  });

  it("ends an omitted </body> at </html>", () => {
    expect(prettyMarkup("<html><head><title>T</title><body><p>x</html>", true)).toBe(
      ["<html>", "  <head>", "    <title>T</title>", "  <body>", "    <p>x", "</html>"].join("\n"),
    );
  });

  it("nests XHTML responses as XML", () => {
    const body = "<p><b>a</b><ul><li>b</li></ul></p>";
    const lines = (contentType: string) => prettyBody("html", body, contentType).split("\n");
    expect(lines("application/xhtml+xml; charset=utf-8")).toEqual([
      "<p>",
      "  <b>a</b>",
      "  <ul>",
      "    <li>b</li>",
      "  </ul>",
      "</p>",
    ]);
    expect(lines('text/html; profile="https://example.org/xhtml"')).toEqual(lines("text/html"));
    expect(lines("text/html")).toEqual(["<p>", "  <b>a</b>", "<ul>", "  <li>b</li>", "</ul>", "</p>"]);
  });

  it("nests XML elements named like HTML ones as written", () => {
    expect(prettyMarkup("<li><p><li>1</li><p>2</p></p></li>")).toBe(
      ["<li>", "  <p>", "    <li>1</li>", "    <p>2</p>", "  </p>", "</li>"].join("\n"),
    );
  });

  it("ends raw HTML elements at their closing tag after text that lowercases longer", () => {
    // "İ".toLowerCase() is two UTF-16 units, so a lowercased copy of the body no longer lines up with it.
    const nav = "<nav>İLETİŞİM · İÇERİK · İNDİRİM · İADE · İŞ İLANLARI</nav>";
    expect(prettyMarkup(`<body>${nav}<script>x()</script><p>a</p><pre> b </PRE><p>c</p></body>`, true)).toBe(
      ["<body>", `  ${nav}`, "  <script>x()</script>", "  <p>a</p>", "  <pre> b </PRE>", "  <p>c</p>", "</body>"].join(
        "\n",
      ),
    );
  });

  it("keeps a `>` inside an attribute value within its tag", () => {
    expect(prettyMarkup("<rules><rule when=\"a > b\"/><rule when='c > d'>x</rule></rules>")).toBe(
      ["<rules>", '  <rule when="a > b"/>', "  <rule when='c > d'>x</rule>", "</rules>"].join("\n"),
    );
    expect(prettyMarkup('<div><button onclick="items.filter(i => i.done)">Go</button><p>after</p></div>', true)).toBe(
      ["<div>", '  <button onclick="items.filter(i => i.done)">Go</button>', "  <p>after</p>", "</div>"].join("\n"),
    );
    // An unclosed quote still ends the tag at the first `>`.
    expect(prettyMarkup('<a><b title="x>1</b></a>')).toBe(["<a>", '  <b title="x>1</b>', "</a>"].join("\n"));
  });

  it("formats sizes and durations", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(null)).toBe("0 B");
    expect(formatResponseSize({ size: 300 * 1024 * 1024, sizeAtLeast: false })).toBe("300.0 MB");
    expect(formatResponseSize({ size: 256 * 1024 * 1024 + 1, sizeAtLeast: true })).toBe("more than 256 MB");
    expect(formatMs(12.4)).toBe("12 ms");
    expect(formatMs(1500)).toBe("1.50 s");
  });
});

describe("http highlighting", () => {
  function tokens(text: string): Array<[string, string]> {
    const state = EditorState.create({ doc: text, extensions: httpLanguage });
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
    const out: Array<[string, string]> = [];
    tree.iterate({
      enter: (n) => {
        if (n.name !== "Document" && n.from < n.to) out.push([n.name, state.sliceDoc(n.from, n.to)]);
      },
    });
    return out;
  }

  it.each([
    ["GRPC", "localhost:9003/example.Greeter/SayHello"],
    ["WEBSOCKET", "ws://localhost:8080/events"],
    ["PROPFIND", "https://example.test/collection"],
    ["M-SEARCH", "http://example.test/devices"],
  ])("highlights %s request lines and their JSON bodies", (method, url) => {
    const t = tokens(
      `### Request with body\n${method} ${url}\nContent-Type: application/json\n\n{"name": "World", "count": 12, "enabled": true}\n`,
    );
    expect(t).toContainEqual(["keyword", method]);
    expect(t).toContainEqual(["link", url]);
    expect(t).toContainEqual(["propertyName", "Content-Type"]);
    expect(t).toContainEqual(["propertyName", '"name"']);
    expect(t).toContainEqual(["string", '"World"']);
    expect(t).toContainEqual(["number", "12"]);
    expect(t).toContainEqual(["bool", "true"]);
  });

  it.each(["https://example.test/items", "/items", "{{endpoint}}", "{{host}}/items"])(
    "recognizes a bare request target %s before entering the body",
    (url) => {
      const t = tokens(`${url}\n\n{"count": 12, "enabled": false}\n`);
      expect(t[0]?.[0]).toContain(url.startsWith("{{") ? "variableName" : "link");
      expect(t).toContainEqual(["propertyName", '"count"']);
      expect(t).toContainEqual(["number", "12"]);
      expect(t).toContainEqual(["bool", "false"]);
    },
  );

  it("resets request state across protocol changes and keeps variable declarations", () => {
    const t = tokens(
      '@host = localhost\n### RPC\nGRPC {{host}}:9003/example.Greeter/SayHello\n\n{"count": 1}\n### HTTP\nPOST https://example.test/messages\n\n{"count": 2}\n### Socket\nWEBSOCKET ws://{{host}}/events\n\n{"count": 3}',
    );
    expect(t.filter(([name]) => name === "keyword").map(([, text]) => text)).toEqual(["GRPC", "POST", "WEBSOCKET"]);
    expect(t.filter(([name]) => name === "number").map(([, text]) => text)).toEqual(["1", "2", "3"]);
    expect(t.some(([name, text]) => name.includes("variableName") && text === "@host")).toBe(true);
  });

  it("distinguishes JSON keys, values, arrays and primitive literals", () => {
    const t = tokens(
      'POST https://example.test/items\n\n{"name": "World", "fraction": -1.25e+3, "enabled": true, "empty": null, "items": [1, false, {"nested": "yes"}]}',
    );
    expect(t).toContainEqual(["propertyName", '"name"']);
    expect(t).toContainEqual(["string", '"World"']);
    expect(t).toContainEqual(["propertyName", '"nested"']);
    expect(t).toContainEqual(["number", "-1.25e+3"]);
    expect(t).toContainEqual(["bool", "true"]);
    expect(t).toContainEqual(["bool", "false"]);
    expect(t).toContainEqual(["null", "null"]);
    expect(t.some(([name, text]) => name === "brace" && text.includes("{"))).toBe(true);
    expect(t).toContainEqual(["squareBracket", "["]);
    expect(t.some(([name, text]) => name === "separator" && text.includes(":"))).toBe(true);
  });

  it.each(["TODO something", "HOST: x", "WORD", "TODO", "TODO ", "TODO something\nHOST: x"])(
    "ignores non-request preamble lines: %s",
    (preamble) => {
      const t = tokens(
        `${preamble}\nPOST https://example.test/items HTTP/1.1\nContent-Type: application/json\n\n{"ok": true}`,
      );
      expect(t).toContainEqual(["keyword", "POST"]);
      expect(t).not.toContainEqual(["keyword", "TODO"]);
      expect(t).toContainEqual(["meta", " HTTP/1.1"]);
      expect(t).toContainEqual(["propertyName", "Content-Type"]);
      expect(t).toContainEqual(["propertyName", '"ok"']);
    },
  );

  it("keeps comments, continued queries and separator resets", () => {
    const t = tokens(
      "TODO something\n### Request\n# comment\n// comment\n{{host}}/items HTTP/1.1\n  ?q={{query}}\n  &limit=12\n# header comment\nAccept: application/json\n\n{}\n### Next\nGET /next\n\n[]",
    );
    expect(t).toContainEqual(["meta", " HTTP/1.1"]);
    expect(t).toContainEqual(["link", "/items"]);
    expect(t.some(([name, text]) => name === "link" && text.includes("&limit=12"))).toBe(true);
    expect(t).toContainEqual(["comment", "# header comment"]);
    expect(t).toContainEqual(["propertyName", "Accept"]);
    expect(t).toContainEqual(["keyword", "GET"]);
    expect(t).toContainEqual(["link", "/next"]);
  });

  it("continues the URL on indented lines after a part ending in ? or &", () => {
    const t = tokens(
      "GET https://example.com/api/get/html?\n    firstname=John&\n    town=Freetown HTTP/1.1\nAccept: */*\n\n{}",
    );
    const url = t.filter(([name]) => name === "link").map(([, text]) => text.trim());
    expect(url.join("")).toBe("https://example.com/api/get/html?firstname=John&town=Freetown");
    expect(t).toContainEqual(["meta", " HTTP/1.1"]);
    expect(t).toContainEqual(["propertyName", "Accept"]);
  });

  it.each(["<", ">"])("an indented %s script ends URL continuation and preserves headers", (marker) => {
    const t = tokens(`POST /?\n  ${marker} {%\n\nX: hidden\n%}\nY: visible`);
    expect(t).toContainEqual(["meta", `  ${marker} {%`]);
    expect(t).toContainEqual(["variableName", "X"]);
    expect(t).not.toContainEqual(["propertyName", "X"]);
    expect(t).toContainEqual(["propertyName", "Y"]);
    expect(t.filter(([name]) => name === "link")).toEqual([["link", "/?"]]);
  });

  it("highlights variables inside JSON strings and unquoted values", () => {
    const t = tokens('POST /items\n\n{"name": "Hello {{name}}!", "count": {{count}}, "escaped": "a\\\"b"}');
    for (const name of ["name", "count"]) expect(t).toContainEqual(["variableName.special", `{{${name}}}`]);
    expect(t).toContainEqual(["string", '!"']);
    expect(t).toContainEqual(["propertyName", '"escaped"']);
  });

  it("keeps advancing while a JSON string ends with an unfinished escape", () => {
    expect(() => tokens('POST /items\n\n{"name": "unfinished' + "\\")).not.toThrow();
  });

  it.each([
    ["application/x-www-form-urlencoded", "name=World&items=[one,two]&enabled=true"],
    ["application/xml", '<item name="World">text: [one,two]</item>'],
    ["text/plain", "text: [one,two]"],
    ["application/graphql", "{\n  user(id: 12) { name }\n}"],
    ["", "query { user(id: 12) { name } }"],
  ])("keeps non-JSON %s bodies out of JSON punctuation highlighting", (type, body) => {
    const headers = type ? `Content-Type: ${type}\n` : "";
    const t = tokens(`POST /items\n${headers}\n${body}`);
    expect(t.filter(([name]) => ["brace", "squareBracket", "separator"].includes(name))).toEqual([]);
  });

  it.each(["GET relative/path", "OPTIONS *", "CONNECT example.test:443"])(
    "preserves standard request targets: %s",
    (request) => expect(tokens(`${request}\n\n{}`).some(([name]) => name === "keyword")).toBe(true),
  );

  it.each(["application/json", "application/problem+json; charset=utf-8"])(
    "recognizes JSON content type %s and resets it at separators",
    (type) => {
      const t = tokens(
        `POST /one\ncontent-type: ${type}\n\ntrue\n### Two\nPOST /two\nContent-Type: text/plain\n\ntext: [one,two]`,
      );
      expect(t).toContainEqual(["bool", "true"]);
      expect(t.filter(([name]) => ["brace", "squareBracket", "separator"].includes(name))).toEqual([]);
    },
  );

  it("highlights directives as keywords", () => {
    const t = tokens("import ./auth.http\nrun #login\nrun ./orders.http (@host=x)\nGET https://example.test/a\n");
    expect(t).toContainEqual(["keyword", "import"]);
    expect(t.filter(([name, text]) => name === "keyword" && text === "run")).toHaveLength(2);
    expect(t).toContainEqual(["link", "./auth.http"]);
    expect(t).toContainEqual(["link", "#login"]);
    expect(t).toContainEqual(["link", "./orders.http"]);
    expect(t).toContainEqual(["keyword", "GET"]);

    const body = tokens("POST /items\n\nimport ./x.http\nrun #nope\n");
    expect(body).not.toContainEqual(["keyword", "import"]);
    expect(body).not.toContainEqual(["keyword", "run"]);

    const script = tokens("< {%\nrun #login\n%}\nGET /a\n");
    expect(script).not.toContainEqual(["keyword", "run"]);
    expect(script).not.toContainEqual(["link", "#login"]);
  });

  it("highlights the body of `< {%` in the preamble as JavaScript", () => {
    const t = tokens('< {%\nconst path = "/x";\n%}\nGET https://example.test/a\n');
    expect(t).toContainEqual(["meta", "< {%"]);
    expect(t).toContainEqual(["keyword", "const"]);
    expect(t).toContainEqual(["string", '"/x"']);
    expect(t).toContainEqual(["meta", "%}"]);
    expect(t).toContainEqual(["keyword", "GET"]);
    expect(t).toContainEqual(["link", "https://example.test/a"]);
  });

  it("does not highlight a `/x` line inside `< {%` as a url", () => {
    const t = tokens("< {%\n/x\n{{host}}/items\n%}\nGET https://example.test/a\n");
    expect(t).not.toContainEqual(["link", "/x"]);
    expect(t).not.toContainEqual(["link", "{{host}}/items"]);
    expect(t).toContainEqual(["keyword", "GET"]);
  });

  it("ends a script at the first `%}` and at a `###` line, as the parser splits", () => {
    const t = tokens('GET /a\n\n> {% const r = /`/; %}\n### next\nGET /b\n> {%\nx = "`\n### last\nGET /c\n');
    expect(t.filter(([name]) => name === "heading")).toHaveLength(2);
    expect(t.filter(([name]) => name === "keyword").map(([, text]) => text)).toEqual(["GET", "const", "GET", "GET"]);
  });

  it("closes a script at `%}` inside a string or comment, and starts the next one afresh", () => {
    const t = tokens(
      'GET /a\n\n> {% client.log("a %}\n> {% // done %}\n> {%\n/* open\n### next\nGET /b\n> {%\nlet x\n%}\n',
    );
    expect(t).toContainEqual(["string", '"a ']);
    expect(t).toContainEqual(["comment", "// done "]);
    expect(t.filter(([, text]) => text === "%}")).toHaveLength(3);
    expect(t).toContainEqual(["heading", "### next"]);
    expect(t).toContainEqual(["keyword", "let"]);
  });

  it("keeps input files and response scripts out of JSON highlighting", () => {
    const t = tokens(
      'POST /items\n\n< ./payload.json\n> {%\nclient.test("status", function () { client.assert(true); });\n%}\n### Next\nPOST /next\n\n{"ok": true}',
    );
    expect(t).toContainEqual(["meta", "< ./payload.json"]);
    expect(tokens("POST /items\n\n<@ ./payload.json\n")).toContainEqual(["meta", "<@ ./payload.json"]);
    expect(t).toContainEqual(["meta", "> {%"]);
    expect(t).toContainEqual(["string", '"status"']);
    expect(t).toContainEqual(["keyword", "function"]);
    expect(t).toContainEqual(["meta", "%}"]);
    expect(t).toContainEqual(["propertyName", '"ok"']);
  });

  it("tags separators, methods, URLs, headers, variables and comments", () => {
    const t = tokens('### Users\n# @name list\nGET https://{{host}}/users\nAccept: json\n\n{"a": 1}\n');
    const has = (name: string, text: string) => t.some(([n, s]) => n.includes(name) && s === text);
    expect(has("heading", "### Users")).toBe(true);
    expect(has("keyword", "GET")).toBe(true);
    expect(has("link", "https://")).toBe(true);
    expect(has("variableName", "{{host}}")).toBe(true);
    expect(has("propertyName", "Accept")).toBe(true);
    expect(has("string", " json")).toBe(true);
    expect(has("propertyName", '"a"')).toBe(true);
    expect(has("number", "1")).toBe(true);
    expect(has("meta", "# @name")).toBe(true);
  });

  it("highlights >> and >>! response redirects as meta with or without a blank line", () => {
    const t = tokens("GET /a\n>>! ./out.pdf\n\n### B\nGET /b\n\n>> ./out.json\n");
    expect(t).toContainEqual(["meta", ">>! ./out.pdf"]);
    expect(t).toContainEqual(["meta", ">> ./out.json"]);
  });
});
