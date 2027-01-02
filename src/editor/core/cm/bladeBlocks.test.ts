import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { applySnippet, nextLiveSnippetField } from "./linkedSnippet";
import { baseExtensions, type SetupOptions } from "./setup";

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ settings: null });
});

/** An editor tab on `marked`, its caret at `|`. */
async function editor(marked: string, readOnly = false): Promise<EditorView> {
  const at = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(at),
      extensions: baseExtensions({
        ctx: { doc: 1, path: "", language: "blade", uiMode: null, readOnly },
        settings: undefined,
        info: { id: "blade" } as SetupOptions["info"],
        indent: { tabSize: 4, insertSpaces: true },
        language: await loadSupport(findLanguageDescription("Blade", "a.blade.php")!),
        docLength: doc.length,
        contributions: [],
      }),
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const pressEnter = (v: EditorView) => runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Enter" }), "editor");

/** The document with `|` at the caret. */
function shown(v: EditorView): string {
  const { head } = v.state.selection.main;
  return `${v.state.sliceDoc(0, head)}|${v.state.sliceDoc(head)}`;
}

async function enter(marked: string): Promise<string> {
  const v = await editor(marked);
  pressEnter(v);
  return shown(v);
}

/** Types `text` key by key, through the input handlers. */
function type(v: EditorView, text: string) {
  for (const key of text) {
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(key), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, key, insert))) v.dispatch(insert());
  }
}

describe("Enter after a Blade block directive", () => {
  it.each([
    ["@if ($a)", "@endif"],
    ["@if($a && count($b) > 1)", "@endif"],
    ["@unless ($a)", "@endunless"],
    ["@isset($a)", "@endisset"],
    ["@empty($a)", "@endempty"],
    ["@hasSection('nav')", "@endif"],
    ["@sectionMissing('nav')", "@endif"],
    ["@hasStack('scripts')", "@endif"],
    ["@env('local')", "@endenv"],
    ["@production", "@endproduction"],
    ["@auth", "@endauth"],
    ["@auth('admin')", "@endauth"],
    ["@guest", "@endguest"],
    ["@can('update', $post)", "@endcan"],
    ["@cannot('update', $post)", "@endcannot"],
    ["@canany(['a', 'b'])", "@endcanany"],
    ["@for ($i = 0; $i < 9; $i++)", "@endfor"],
    ["@foreach ($users as $user)", "@endforeach"],
    ["@forelse ($users as $user)", "@endforelse"],
    ["@while (true)", "@endwhile"],
    ["@switch($a)", "@endswitch"],
    ["@section('content')", "@endsection"],
    ["@push('scripts')", "@endpush"],
    ["@pushOnce('scripts')", "@endPushOnce"],
    ["@pushIf($a, 'scripts')", "@endPushIf"],
    ["@prepend('scripts')", "@endprepend"],
    ["@prependOnce('scripts')", "@endPrependOnce"],
    ["@once", "@endonce"],
    ["@error('title')", "@enderror"],
    ["@session('status')", "@endsession"],
    ["@context('a')", "@endcontext"],
    ["@fragment('list')", "@endfragment"],
    ["@component('alert', ['a' => 1])", "@endcomponent"],
    ["@componentFirst(['a', 'b'])", "@endcomponent"],
    ["@slot('title')", "@endslot"],
    ["@slot('title', null, ['class' => 'x'])", "@endslot"],
    ["@section('title', null)", "@endsection"],
    ["@lang(['name' => $a])", "@endlang"],
    ["@php", "@endphp"],
    ["@verbatim", "@endverbatim"],
  ])("adds the end of %s", async (start, end) => {
    expect(await enter(`${start}|`)).toBe(`${start}\n    |\n${end}`);
  });

  it("works on a directive typed key by key", async () => {
    const v = await editor("<ul>\n    |\n</ul>");
    type(v, "@foreach ($a as $b)");
    pressEnter(v);
    expect(shown(v)).toBe("<ul>\n    @foreach ($a as $b)\n        |\n    @endforeach\n</ul>");
  });

  it.each([
    "@section('title', 'Home')",
    "@push('scripts', '<script></script>')",
    "@slot('title', 'Home')",
    "@slot('title', null)",
    "@slot('title', 'Home', ['class' => 'x'])",
    "@lang('messages.title')",
    "@php($a = 1)",
    "@include('header')",
    "@if",
    "@endif",
    "@break",
    "@click",
    "@@if ($a)",
    "me@if ($a)",
    "{{ $a }}",
    "f(a)",
  ])("adds nothing after %s", async (text) => {
    expect((await enter(`${text}|`)).trimEnd()).toBe(`${text}\n|`);
  });

  // One argument, whatever is in it.
  it.each(["')'", "a('b', 'c')", "['a', 'b']", "'a',", "'a' /* , 'b' */", '"a, b"', "'it\\'s, b'"])(
    "reads (%s) as one argument",
    async (args) => {
      expect(await enter(`@section(${args})|`)).toBe(`@section(${args})\n    |\n@endsection`);
    },
  );

  it("needs the closing parenthesis of the arguments", async () => {
    expect(await enter("@if (\n    $a\n)|")).toBe("@if (\n    $a\n)\n    |\n@endif");
    expect(await enter("@if (($a)|")).not.toContain("@endif");
  });

  it("indents as the line of the directive", async () => {
    expect(await enter("  <li>@if ($a)|</li>")).not.toContain("@endif");
    expect(await enter("  <li>@if ($a)|")).toBe("  <li>@if ($a)\n      |\n  @endif");
    expect(await enter("\t@if ($a)|")).toBe("\t@if ($a)\n\t    |\n\t@endif");
    expect(await enter("  @if ($a)  |  \n<p>")).toBe("  @if ($a)\n      |\n  @endif\n<p>");
  });

  it("only indents when the block has its end", async () => {
    expect(await enter("@if ($a)|\n@endif")).toBe("@if ($a)\n    |\n@endif");
    // Blade compiles these to the same end.
    expect(await enter("@isset($a)|\n@endif")).toBe("@isset($a)\n    |\n@endif");
    expect(await enter("@section('a')|\n@show")).toBe("@section('a')\n    |\n@show");
    expect(await enter("@componentFirst(['a'])|\n@endcomponentFirst")).toBe(
      "@componentFirst(['a'])\n    |\n@endcomponentFirst",
    );
    expect(await enter("@if ($a)|\n@foreach ($b as $c)\n@endif")).toBe("@if ($a)\n    |\n@foreach ($b as $c)\n@endif");
    // The end would go before the branch.
    expect(await enter("@if ($a)|\n@else")).toBe("@if ($a)\n    |\n@else");
  });

  it("adds the end when the ones below belong to other blocks", async () => {
    expect(await enter("@if ($a)\n    @if ($b)|\n@else\n@endif")).toBe(
      "@if ($a)\n    @if ($b)\n        |\n    @endif\n@else\n@endif",
    );
    expect(await enter("@if ($a)|\n@if ($b)\n@endif")).toBe("@if ($a)\n    |\n@endif\n@if ($b)\n@endif");
    expect(await enter("@php|\n@php\n$a = 1;\n@endphp")).toBe("@php\n    |\n@endphp\n@php\n$a = 1;\n@endphp");
    expect(await enter("@php|\n@php($a = 1)\n@endphp")).toBe("@php\n    |\n@php($a = 1)\n@endphp");
  });

  it("doesn't add a second end when a block around it has none", async () => {
    const inner = "    @if ($b)|\n        x\n    @else\n        y\n    @endif\n";
    expect(await enter(`@if ($a)\n${inner}`)).toBe(
      "@if ($a)\n    @if ($b)\n        |\n        x\n    @else\n        y\n    @endif\n",
    );
    // A tab and four spaces are the same column.
    expect(await enter("@if ($a)\n\t@if ($b)|\n    @endif")).toBe("@if ($a)\n\t@if ($b)\n\t    |\n    @endif");
    // The name tells whose it is.
    expect(await enter("@if ($a)\n@isset($b)|\n@endisset")).toBe("@if ($a)\n@isset($b)\n    |\n@endisset");
    expect(await enter("@auth\n@if ($b)|\n@endif")).toBe("@auth\n@if ($b)\n    |\n@endif");
    expect(await enter("@if ($a)\n@isset($b)|\n@endif")).toBe("@if ($a)\n@isset($b)\n    |\n@endisset\n@endif");
    // The section is not what `@endif` ends.
    expect(await enter("@section('a')\n    @if ($a)\n@if ($b)|\n@endif\n@endsection")).toBe(
      "@section('a')\n    @if ($a)\n@if ($b)\n    |\n@endif\n@endsection",
    );
    // With no indentation to tell, the end below is the other block's.
    expect(await enter("@if ($a)\n@if ($b)|\n@endif")).toBe("@if ($a)\n@if ($b)\n    |\n@endif\n@endif");
  });

  it.each([
    "{{-- @endif --}}",
    "@verbatim @endif @endverbatim",
    "@verbatim @endif a@endverbatim",
    "{{ '@endif' }}",
    "@@endif",
    "a@endif",
  ])("doesn't count the end in %s", async (text) => {
    expect(await enter(`@if ($a)|\n${text}`)).toBe(`@if ($a)\n    |\n@endif\n${text}`);
  });

  it("ends a raw block at an end that follows a letter", async () => {
    expect(await enter("@verbatim|\nHello@endverbatim")).toBe("@verbatim\n    |\nHello@endverbatim");
    expect(await enter("@php|\n$a = 1@endphp")).toBe("@php\n    |\n$a = 1@endphp");
  });

  it("reads the directives after an unfinished echo", async () => {
    expect(await enter("@if ($a)|\n{{ $x }\n@endif\n{{ $y }}")).toBe("@if ($a)\n    |\n{{ $x }\n@endif\n{{ $y }}");
    expect(await enter("{{ $x }\n@if ($a)|\n{{ $y }}")).toBe("{{ $x }\n@if ($a)\n    |\n@endif\n{{ $y }}");
  });

  it("adds nothing in a comment and in a raw block", async () => {
    expect(await enter("{{--\n@if ($a)|\n--}}")).not.toContain("@endif");
    expect(await enter("@verbatim\n@if ($a)|\n@endverbatim")).not.toContain("@endif");
  });

  it("indents after a branch", async () => {
    expect(await enter("@if ($a)\n@else|\n@endif")).toBe("@if ($a)\n@else\n    |\n@endif");
    expect(await enter("@if ($a)\n@elseif ($b)|\n@endif")).toBe("@if ($a)\n@elseif ($b)\n    |\n@endif");
    expect(await enter("@forelse ($a as $b)\n@empty|\n@endforelse")).toBe(
      "@forelse ($a as $b)\n@empty\n    |\n@endforelse",
    );
    expect(await enter("@switch($a)\n    @case(1)|\n@endswitch")).toBe(
      "@switch($a)\n    @case(1)\n        |\n@endswitch",
    );
  });

  it("is undone in one step", async () => {
    const v = await editor("@if ($a)|");
    pressEnter(v);
    undo(v);
    expect(shown(v)).toBe("@if ($a)|");
  });

  it("keeps the plain Enter when Smart indent is off", async () => {
    useProject.setState({ settings: { editor: { smartKeys: { smartIndent: false } } } as never });
    expect(await enter("@if ($a)|")).toBe("@if ($a)\n|");
  });

  it("leaves a read-only file and a selection alone", async () => {
    const readOnly = await editor("@if ($a)|", true);
    pressEnter(readOnly);
    expect(shown(readOnly)).toBe("@if ($a)|");
    const selected = await editor("|@if ($a)");
    selected.dispatch({ selection: { anchor: 0, head: 8 } });
    pressEnter(selected);
    expect(shown(selected)).toBe("\n|");
  });

  it("goes to the next field of a live template", async () => {
    const v = await editor("|");
    applySnippet(v, [{ from: 0, to: 0, snippet: "${1:x} @if ($a)${2}\n@endif ${1:x} ${3:z}" }]);
    nextLiveSnippetField(v);
    pressEnter(v);
    expect(v.state.doc.toString()).toBe("x @if ($a)\n@endif x z");
  });
});
