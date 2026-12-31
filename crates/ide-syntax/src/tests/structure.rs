use super::*;

#[test]
fn every_bundled_locals_query_compiles() {
    let syntax = Syntax::new();
    let mut failures = Vec::new();
    let mut covered = Vec::new();
    for grammar in Syntax::grammar_names() {
        let _ =
            syntax.with_parsed(&lang(grammar), "", &|| false, |p| match crate::locals::compile(grammar, p.language) {
                Some(Ok(())) => covered.push(grammar),
                Some(Err(e)) => failures.push(format!("{grammar}: {e}")),
                None => {}
            });
    }
    assert!(failures.is_empty(), "invalid locals queries:\n{}", failures.join("\n"));
    for g in [
        "java",
        "kotlin",
        "python",
        "javascript",
        "typescript",
        "tsx",
        "rust",
        "go",
        "c",
        "cpp",
        "csharp",
        "ruby",
        "php",
        "swift",
        "scala",
        "lua",
        "bash",
        "dart",
        "elixir",
        "zig",
        "haskell",
    ] {
        assert!(covered.contains(&g), "no locals query for {g}");
    }
}

fn snap<'a>(l: &'a LanguageId, src: &'a str) -> Snapshot<'a> {
    Snapshot::text(l, src)
}

#[test]
fn node_at_reports_smallest_named_node_and_ancestors() {
    let src = "class A {\n  int f(int a) {\n    return foo(a + 1);\n  }\n}\n";
    let java = lang("java");
    let r = occ(src, "a", 2);
    let at = service().node_at(&snap(&java, src), r, &none()).unwrap().unwrap();
    assert_eq!(at.node.kind, "identifier");
    assert_eq!(at.node.range, r);
    assert_eq!(at.node.field.as_deref(), Some("left"));
    let kinds: Vec<&str> = at.ancestors.iter().map(|n| n.kind.as_str()).collect();
    assert_eq!(&kinds[..4], ["binary_expression", "argument_list", "method_invocation", "return_statement"]);
    assert_eq!(kinds.last(), Some(&"program"));
    // A range spanning two siblings yields their parent.
    let at = service().node_at(&snap(&java, src), span(src, "a + 1"), &none()).unwrap().unwrap();
    assert_eq!(at.node.kind, "binary_expression");
    assert!(!at.node.has_error);
}

#[test]
fn syntax_errors_find_missing_semicolons_and_garbage() {
    let rust = lang("rust");
    let src = "fn f() {\n    let z = 1\n    z\n}\n";
    let errs = service().syntax_errors(&snap(&rust, src), &none()).unwrap();
    assert_eq!(errs.errors.len(), 1, "{errs:?}");
    let e = &errs.errors[0];
    assert_eq!(e.kind, SyntaxErrorKind::Missing);
    assert_eq!(e.expected.as_deref(), Some(";"));
    assert_eq!(e.message, "missing `;`");
    assert_eq!(e.range, Range::point(Pos::new(1, 13)));

    let java = lang("java");
    let src = "class A {\n  void f() {\n    int x = 1 +;\n  }\n}\n";
    let errs = service().syntax_errors(&snap(&java, src), &none()).unwrap();
    assert!(!errs.errors.is_empty());
    assert!(errs.errors.iter().all(|e| e.range.start.line == 2), "{errs:?}");

    let ok = service().syntax_errors(&snap(&java, "class A {}"), &none()).unwrap();
    assert_eq!(ok, SyntaxErrors::default());
}

#[test]
fn expression_at_exact_enclosing_and_caret() {
    let java = lang("java");
    let src = "class A {\n  int f(int a, int b) {\n    int r = compute(a + b * 2, b);\n    return r;\n  }\n}\n";
    let s = snap(&java, src);
    // Exact selection (whitespace around it is ignored).
    let sel = span(src, "b * 2");
    let e =
        service().expression_at(&s, Range::new(Pos::new(sel.start.line, sel.start.col - 1), sel.end), &none()).unwrap();
    let expr = e.expression.clone().unwrap();
    assert!(e.exact);
    assert_eq!((expr.kind.as_str(), expr.range), ("binary_expression", sel));
    assert_eq!(e.statement.as_ref().unwrap().kind, "local_variable_declaration");
    assert_eq!(e.block.as_ref().unwrap().kind, "block");
    assert!(e.function_boundary.is_none());
    // Partial selection: the smallest enclosing expression, not exact.
    let e = service().expression_at(&s, span(src, "a + b"), &none()).unwrap();
    assert!(!e.exact);
    assert_eq!(e.expression.unwrap().range, span(src, "a + b * 2"));
    // Caret inside `compute`: candidates from the call outward up to the statement.
    let caret = occ(src, "a", 2).start;
    let e = service().expression_at(&s, Range::point(caret), &none()).unwrap();
    let kinds: Vec<&str> = e.candidates.iter().map(|c| c.kind.as_str()).collect();
    assert_eq!(kinds, ["identifier", "binary_expression", "method_invocation"]);
    // Names in declarations are not expressions.
    let e = service().expression_at(&s, occ(src, "r", 1), &none()).unwrap();
    assert!(e.expression.is_none(), "{e:?}");
}

#[test]
fn expression_at_caret_after_closing_delimiters_and_postfix() {
    let java = lang("java");
    // Caret right after `)` on bare `new ArrayList<>()` / `new Object()` (no semicolon, next line follows).
    let src = "class A {\n  void f() {\n    new ArrayList<>()\n    new Object()\n    run();\n  }\n}\n";
    let s = snap(&java, src);
    for needle in ["new ArrayList<>()", "new Object()"] {
        let end = span(src, needle).end;
        let e = service().expression_at(&s, Range::point(end), &none()).unwrap();
        let expr = e.expression.as_ref().unwrap_or_else(|| panic!("missing expression after `{needle}`: {e:?}"));
        assert_eq!((expr.kind.as_str(), expr.range), ("object_creation_expression", span(src, needle)));
        assert_eq!(e.candidates.len(), 1, "{e:?}");
        assert!(!expr.has_error, "{e:?}");
    }

    // Caret right after `)`, `]`, `"`, `}` before `;` or outer `)`, and NOT after `;` or block `}`.
    let src = "class A {\n  void f(int[] arr, boolean c) {\n    new ArrayList<>();\n    bar(foo());\n    foo(\"hi\");\n    arr[0];\n    new int[] { 1, 2 };\n    if (c) { bar(1); }\n    return(1 + 2);\n  }\n}\n";
    let s = snap(&java, src);

    let e = service().expression_at(&s, Range::point(span(src, "new ArrayList<>()").end), &none()).unwrap();
    assert_eq!(
        e.expression.as_ref().map(|n| (n.kind.as_str(), n.range)),
        Some(("object_creation_expression", span(src, "new ArrayList<>()")))
    );

    // After `;` is outside the expression.
    let e = service().expression_at(&s, Range::point(span(src, "new ArrayList<>();").end), &none()).unwrap();
    assert!(e.expression.is_none(), "{e:?}");

    // Nested call `bar(foo()|)` offers both `foo()` and `bar(foo())`.
    let e = service().expression_at(&s, Range::point(span(src, "foo()").end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [span(src, "foo()"), span(src, "bar(foo())")]);

    // String argument `foo("hi"|)` offers both `"hi"` and `foo("hi")`.
    let e = service().expression_at(&s, Range::point(span(src, "\"hi\"").end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [span(src, "\"hi\""), span(src, "foo(\"hi\")")]);

    // Array access `arr[0]|;` and array creation `new int[] { 1, 2 }|;`.
    let e = service().expression_at(&s, Range::point(span(src, "arr[0]").end), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(span(src, "arr[0]")));
    let e = service().expression_at(&s, Range::point(span(src, "new int[] { 1, 2 }").end), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(span(src, "new int[] { 1, 2 }")));

    // After a statement block `if (c) { bar(1); }|` or method params `f(...)|` is not an expression.
    let e = service().expression_at(&s, Range::point(span(src, "if (c) { bar(1); }").end), &none()).unwrap();
    assert!(e.expression.is_none(), "{e:?}");
    let e = service().expression_at(&s, Range::point(span(src, "(int[] arr, boolean c)").end), &none()).unwrap();
    assert!(e.expression.is_none(), "{e:?}");

    // Between keyword and `(`: `return|(1 + 2);` falls back to `(`.
    let e = service().expression_at(&s, Range::point(span(src, "return").end), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(span(src, "(1 + 2)")));

    // Postfix `?` in Rust (`foo()?|;`, `bar(foo()?|)`, `foo()?| + 1`) and `!` in TypeScript (`foo()!|`, `bar(foo()!|)`).
    let rust = lang("rust");
    let rsrc = "fn f() -> Result<i32, ()> {\n    foo()?;\n    bar(foo()?);\n    let n = foo()? + 1;\n    Ok(n)\n}\n";
    let rsnap = snap(&rust, rsrc);
    let e = service().expression_at(&rsnap, Range::point(occ(rsrc, "foo()?", 1).end), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(occ(rsrc, "foo()?", 1)));
    let e = service().expression_at(&rsnap, Range::point(occ(rsrc, "foo()?", 2).end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [occ(rsrc, "foo()?", 2), span(rsrc, "bar(foo()?)")]);
    let e = service().expression_at(&rsnap, Range::point(occ(rsrc, "foo()?", 3).end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [occ(rsrc, "foo()?", 3), span(rsrc, "foo()? + 1")]);

    let ts = lang("typescript");
    let tsrc = "function f() {\n  foo()!\n  bar(foo()!)\n}\n";
    let tsnap = snap(&ts, tsrc);
    let e = service().expression_at(&tsnap, Range::point(occ(tsrc, "foo()!", 1).end), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(occ(tsrc, "foo()!", 1)));
    let e = service().expression_at(&tsnap, Range::point(occ(tsrc, "foo()!", 2).end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [occ(tsrc, "foo()!", 2), span(tsrc, "bar(foo()!)")]);

    // Closing `>` in TSX (`render(<Foo />|)`) offers both `<Foo />` and `render(<Foo />)`.
    let tsx = lang("tsx");
    let xsrc = "function f() {\n  return render(<Foo />);\n}\n";
    let e = service().expression_at(&snap(&tsx, xsrc), Range::point(span(xsrc, "<Foo />").end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [span(xsrc, "<Foo />"), span(xsrc, "render(<Foo />)")]);

    // Postfix `++` in nested call (`foo(i++|)`) offers `i++` and `foo(i++)`, while prefix/infix
    // operators before `(` (`!(a)`, `a ?(b) : c`, `a >(b)`) still probe `(` instead of widening.
    let jsrc = "class A {\n  void f(int i, boolean a, int b, int c) {\n    foo(i++);\n    boolean x = !(a);\n    int y = a ?(b) : c;\n    boolean z = i >(b);\n    foo(\"😀\");\n  }\n}\n";
    let jsnap = snap(&java, jsrc);
    let e = service().expression_at(&jsnap, Range::point(span(jsrc, "i++").end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [span(jsrc, "i++"), span(jsrc, "foo(i++)")]);
    let e = service().expression_at(&jsnap, Range::point(span(jsrc, "(a)").start), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(span(jsrc, "(a)")));
    let e = service().expression_at(&jsnap, Range::point(occ(jsrc, "(b)", 1).start), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(occ(jsrc, "(b)", 1)));
    let e = service().expression_at(&jsnap, Range::point(occ(jsrc, "(b)", 2).start), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(occ(jsrc, "(b)", 2)));
    // UTF-16 surrogate pair inside string literal: caret right after closing `"`.
    let e = service().expression_at(&jsnap, Range::point(span(jsrc, "\"😀\"").end), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert_eq!(ranges, [span(jsrc, "\"😀\""), span(jsrc, "foo(\"😀\")")]);

    // Boundary offsets: empty file, offset 0, and EOF without trailing newline.
    let e = service().expression_at(&snap(&java, ""), Range::point(Pos::new(0, 0)), &none()).unwrap();
    assert!(e.expression.is_none(), "{e:?}");
    let py = lang("python");
    let psrc = "len(a)";
    let e = service().expression_at(&snap(&py, psrc), Range::point(Pos::new(0, 0)), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(span(psrc, "len")));
    let e = service().expression_at(&snap(&py, psrc), Range::point(span(psrc, "len(a)").end), &none()).unwrap();
    assert_eq!(e.expression.as_ref().map(|n| n.range), Some(span(psrc, "len(a)")));
}

#[test]
fn expression_at_flags_lambda_boundary_and_errors() {
    let ts = lang("typescript");
    let src = "function f(xs: number[]) {\n  const ys = xs.map((x) => x * 2 + 1);\n  return ys\n}\n";
    let e = service().expression_at(&snap(&ts, src), span(src, "x * 2"), &none()).unwrap();
    assert!(e.exact);
    assert_eq!(e.function_boundary.unwrap().kind, "arrow_function");
    assert_eq!(e.statement.unwrap().kind, "lexical_declaration");
    // Candidates stop at the lambda: hoisting out of it would break `x`.
    assert!(e.candidates.iter().all(|c| c.kind != "call_expression"), "{:?}", e.candidates);

    let java = lang("java");
    let src = "class A {\n  void f() {\n    int y = g(1) + 2\n    h(y);\n  }\n}\n";
    let e = service().expression_at(&snap(&java, src), span(src, "g(1)"), &none()).unwrap();
    assert!(e.exact);
    assert!(e.has_error);
}

#[test]
fn expression_at_across_languages() {
    let cases: &[(&str, &str, &str, &str)] = &[
        ("python", "def f(a):\n    return len(a) + 1\n", "len(a)", "call"),
        ("rust", "fn f(a: u32) -> u32 {\n    let b = a.pow(2) + 1;\n    b\n}\n", "a.pow(2)", "call_expression"),
        ("go", "package m\nfunc f(a int) int {\n\tb := g(a) + 1\n\treturn b\n}\n", "g(a)", "call_expression"),
        ("kotlin", "fun f(a: Int): Int {\n    val b = g(a) + 1\n    return b\n}\n", "g(a)", "call_expression"),
        ("swift", "func f(a: Int) -> Int {\n  let b = g(a) + 1\n  return b\n}\n", "g(a)", "call_expression"),
        (
            "scala",
            "object O {\n  def f(a: Int): Int = {\n    val b = g(a) + 1\n    b\n  }\n}\n",
            "g(a)",
            "call_expression",
        ),
        ("dart", "int f(int a) {\n  var b = g(a) + 1;\n  return b;\n}\n", "g(a)", "call_expression"),
        (
            "csharp",
            "class A {\n  int F(int a) {\n    var b = G(a) + 1;\n    return b;\n  }\n}\n",
            "G(a)",
            "invocation_expression",
        ),
        ("ruby", "def f(a)\n  b = g(a) + 1\n  b\nend\n", "g(a)", "call"),
        ("php", "<?php\nfunction f($a) {\n  $b = g($a) + 1;\n  return $b;\n}\n", "g($a)", "function_call_expression"),
        ("lua", "local function f(a)\n  local b = g(a) + 1\n  return b\nend\n", "g(a)", "function_call"),
        ("cpp", "int f(int a) {\n  int b = g(a) + 1;\n  return b;\n}\n", "g(a)", "call_expression"),
        ("zig", "fn f(a: u32) u32 {\n    const b = g(a) + 1;\n    return b;\n}\n", "g(a)", "call_expression"),
        ("elixir", "def f(a) do\n  b = g(a) + 1\n  b\nend\n", "g(a)", "call"),
        ("gleam", "fn f(a) {\n  let b = g(a) + 1\n  b\n}\n", "g(a)", "function_call"),
    ];
    for (language, src, sel, kind) in cases {
        let l = lang(language);
        let e = service().expression_at(&snap(&l, src), span(src, sel), &none()).unwrap();
        let expr = e.expression.as_ref().unwrap_or_else(|| panic!("{language}: no expression for `{sel}`: {e:?}"));
        assert!(e.exact, "{language}: {e:?}");
        assert_eq!(expr.kind, *kind, "{language}");
        assert!(e.statement.is_some(), "{language}: no statement: {e:?}");
        assert!(e.block.is_some(), "{language}: no block");
    }
}

#[test]
fn gleam_caret_in_a_qualified_call_offers_the_call_within_its_statement() {
    let src = "fn f(left, rows) {\n  let columns = list.append(left, list.drop(rows, 1))\n  columns\n}\n";
    let e =
        service().expression_at(&snap(&lang("gleam"), src), Range::point(span(src, "drop").start), &none()).unwrap();
    let ranges: Vec<Range> = e.candidates.iter().map(|c| c.range).collect();
    assert!(ranges.contains(&span(src, "list.drop(rows, 1)")), "{e:?}");
    assert_eq!(ranges.last(), Some(&span(src, "list.append(left, list.drop(rows, 1))")), "{e:?}");
}

#[test]
fn identifiers_named_skips_comments_and_strings() {
    let ts = lang("typescript");
    let src = "// count is a comment\nconst count = 1; /* count */\nconst s = \"count\" + `${count} count`;\nobj.count(count);\n";
    let found = service().identifiers_named(&snap(&ts, src), "count", &none()).unwrap();
    let got: Vec<(Range, bool)> = found.iter().map(|o| (o.range, o.qualified)).collect();
    let want = vec![
        (Range::new(Pos::new(1, 6), Pos::new(1, 11)), false),
        (Range::new(Pos::new(2, 23), Pos::new(2, 28)), false),
        (Range::new(Pos::new(3, 4), Pos::new(3, 9)), true),
        (Range::new(Pos::new(3, 10), Pos::new(3, 15)), false),
    ];
    assert_eq!(got, want, "{found:?}");
    assert_eq!(found[2].kind, "property_identifier");
    // Words that merely contain the name are not occurrences.
    assert!(service().identifiers_named(&snap(&ts, "const counter = 1;"), "count", &none()).unwrap().is_empty());

    let py = lang("python");
    let src = "x = 1\n# x\nprint(f\"{x} x\", 'x', obj.x)\n";
    let found = service().identifiers_named(&snap(&py, src), "x", &none()).unwrap();
    assert_eq!(
        found.iter().map(|o| (o.range.start.line, o.qualified)).collect::<Vec<_>>(),
        [(0, false), (2, false), (2, true)]
    );

    let unsupported = service().identifiers_named(&snap(&lang("plaintext"), "x"), "x", &none());
    assert_eq!(unsupported, Err(StructureError::Unsupported));
}

#[test]
fn structural_ranges_statements_and_declarations() {
    let kotlin = lang("kotlin");
    let src = "class A {\n  fun f() {\n    val a = 1\n    val b = a + 1\n    println(b)\n  }\n\n  fun g() {}\n}\n";
    let s = snap(&kotlin, src);
    // Caret in the indentation of `val b`: the statement on that line.
    let r = service().structural_ranges(&s, Pos::new(3, 1), &none()).unwrap();
    let stmt = r.statement.unwrap();
    assert_eq!(stmt.range, span(src, "val b = a + 1"));
    assert_eq!(r.prev_statement.unwrap().range, span(src, "val a = 1"));
    assert_eq!(r.next_statement.unwrap().range, span(src, "println(b)"));
    assert_eq!(r.block.unwrap().kind, "block");
    let decl = r.declaration.unwrap();
    assert_eq!(decl.kind, "function_declaration");
    assert_eq!(r.next_declaration.unwrap().range, span(src, "fun g() {}"));
    assert!(r.prev_declaration.is_none());
    assert!(r.selection.len() > 3);
    assert!(r.selection.windows(2).all(|w| w[0].start >= w[1].start && w[0].end <= w[1].end));

    let py = lang("python");
    let src = "class A:\n    def f(self):\n        a = 1\n        return a\n\n    def g(self):\n        pass\n";
    let r = service().structural_ranges(&snap(&py, src), Pos::new(2, 9), &none()).unwrap();
    assert_eq!(r.statement.unwrap().range, span(src, "a = 1"));
    assert_eq!(r.next_statement.unwrap().range, span(src, "return a"));
    assert_eq!(r.declaration.unwrap().kind, "function_definition");
    assert_eq!(r.next_declaration.unwrap().kind, "function_definition");
}

#[test]
fn support_and_cancellation() {
    let s = service();
    assert_eq!(s.support(&lang("java")), StructureSupport { tree: true, locals: true });
    assert_eq!(s.support(&lang("json")), StructureSupport { tree: true, locals: false });
    assert_eq!(s.support(&lang("plaintext")), StructureSupport::default());
    let cancel = CancellationToken::new();
    cancel.cancel();
    let java = lang("java");
    assert_eq!(s.syntax_errors(&snap(&java, "class A {}"), &cancel), Err(StructureError::Cancelled));
    assert_eq!(s.locals(&snap(&lang("json"), "{}"), Pos::new(0, 0), &none()), Err(StructureError::Unsupported));
}

#[test]
fn open_documents_use_the_incremental_tree() {
    use ide_core::{ChangeSet, DocId, TextChange};
    let syntax = Arc::new(Syntax::new());
    let cache = Arc::new(SyntaxCache::new(syntax));
    let service = StructureService::new(cache.clone());
    let java = lang("java");
    let mut doc = ide_text::Document::new("class A {\n  void f(int a) {\n    int x = a;\n    use(x);\n  }\n}\n");
    let id = DocId::next();
    cache.open(id, &java, doc.version());
    let text = doc.text();
    let at = occ(&text, "x", 2).start;
    let l = service.locals(&Snapshot::doc(id, doc.version(), &java, &text), at, &none()).unwrap();
    assert!(matches!(l, Locals::Local { ref symbol } if symbol.references.len() == 1));
    // Type a new use of `x`; the cache re-parses incrementally.
    let insert_at = doc.pos_to_offset(Pos::new(3, 11));
    let cs =
        ChangeSet { changes: vec![TextChange { from: insert_at, to: insert_at, insert: "\n    use(x + 1);".into() }] };
    let (_, edits) = doc.apply_detailed(doc.version(), &cs).unwrap();
    cache.edit(id, doc.version(), &edits);
    let text = doc.text();
    let l = service.locals(&Snapshot::doc(id, doc.version(), &java, &text), at, &none()).unwrap();
    match l {
        Locals::Local { symbol } => assert_eq!(symbol.references, vec![occ(&text, "x", 2), occ(&text, "x", 3)]),
        other => panic!("{other:?}"),
    }
    let stats = cache.stats();
    assert_eq!((stats.full_parses, stats.incremental_parses), (1, 1), "{stats:?}");
}

#[test]
fn identifiers_in_files_loads_in_parallel_and_skips_misses() {
    use std::path::{Path, PathBuf};
    let files: Vec<(PathBuf, &str, &str)> = vec![
        (PathBuf::from("/p/a.ts"), "typescript", "const total = 1; // total\n"),
        (PathBuf::from("/p/b.py"), "python", "x = 'total'\n"),
        (PathBuf::from("/p/c.txt"), "plaintext", "total\n"),
        (PathBuf::from("/p/d.rs"), "rust", "fn f(total: u32) -> u32 { total }\n"),
    ];
    let mut paths: Vec<PathBuf> = files.iter().map(|f| f.0.clone()).collect();
    paths.push(PathBuf::from("/p/missing.go"));
    let load = |p: &Path| files.iter().find(|f| f.0 == p).map(|f| (lang(f.1), None, f.2.to_owned()));
    let found = service().identifiers_in_files(&paths, "total", load, &none()).unwrap();
    let got: Vec<(String, usize)> = found.iter().map(|f| (f.path.display().to_string(), f.occurrences.len())).collect();
    assert_eq!(got, [("/p/a.ts".to_owned(), 1), ("/p/d.rs".to_owned(), 2)]);
}

/// The usages search skips files of these languages (`dataFileMasks` in `languages.ts`), except the
/// file at the caret: a YAML anchor is only visible in its own file.
#[test]
fn data_languages_have_no_identifiers_of_other_files() {
    for (id, text) in [
        ("json", "{ \"total\": \"total\" }\n"),
        ("jsonc", "{ \"total\": \"total\" } // total\n"),
        ("yaml", "total: total\nlist: [total, 'total'] # total\n"),
        ("unity-yaml", "total: total\n"),
        ("log", "total\n"),
    ] {
        let path = std::path::PathBuf::from("/p/file");
        let load = |_: &std::path::Path| Some((lang(id), None, text.to_owned()));
        let found = service().identifiers_in_files(&[path], "total", load, &none()).unwrap();
        assert!(found.is_empty(), "{id}: {found:?}");
    }
}

// ---------------------------------------------------------------------------
// Vue SFC / HTML: answers from the inline <script> regions' block grammars

#[test]
fn web_containers_support_the_tree_and_locals() {
    let s = service();
    for id in ["vue", "html"] {
        let support = s.support(&lang(id));
        assert!(support.tree, "{id}");
        assert!(support.locals, "{id}");
    }
    let rust = s.support(&lang("rust"));
    assert!(rust.tree && rust.locals, "languages with their own grammar are unchanged");
    let plain = s.support(&lang("plaintext"));
    assert!(!plain.tree && !plain.locals);
}

#[test]
fn node_at_inside_a_script_region_answers_from_the_block_grammar() {
    let src = "<template>\n  <div>{{ n }}</div>\n</template>\n<script lang=\"ts\">\nconst size = 1;\n</script>\n";
    let vue = lang("vue");
    // `size` inside the script: a TypeScript identifier, at document coordinates.
    let at = service().node_at(&snap(&vue, src), occ(src, "size", 1), &none()).unwrap().unwrap();
    assert_eq!(at.node.kind, "identifier");
    assert_eq!(at.node.range, occ(src, "size", 1), "document coordinates");
    assert_eq!(at.node.field.as_deref(), Some("name"));
    // Template markup is not TypeScript: an empty answer, not markup nodes.
    assert!(service().node_at(&snap(&vue, src), occ(src, "div", 1), &none()).unwrap().is_none());
}

#[test]
fn locals_inside_a_script_region_shift_every_range() {
    let src = "<template><div/></template>\n<script lang=\"ts\">\nfunction f() {\n  let count = 0;\n  count += 1;\n}\n</script>\n";
    let vue = lang("vue");
    let byte = occurrences(src, "count")[0];
    let l = service().locals(&snap(&vue, src), pos_of(src, byte), &none()).unwrap();
    let Locals::Local { symbol } = l else {
        panic!("expected a local, got {l:?}");
    };
    assert_eq!(symbol.name, "count");
    assert!(symbol.certain);
    assert_eq!(symbol.definition, occ(src, "count", 1), "definition in document coordinates");
    assert_eq!(symbol.references, vec![occ(src, "count", 2)], "references in document coordinates");
    // Template: no TypeScript identifier here, so nothing local.
    let byte = occurrences(src, "div")[0];
    let l = service().locals(&snap(&vue, src), pos_of(src, byte), &none()).unwrap();
    assert!(matches!(l, Locals::NoIdentifier));
}

#[test]
fn web_script_queries_honour_cancellation_outside_regions() {
    let cancel = CancellationToken::new();
    cancel.cancel();
    for id in ["html", "vue", "svelte", "jsp"] {
        let language = lang(id);
        let src = "<template>中文😀</template><script>let value = 1;</script>";
        let snap = snap(&language, src);
        assert_eq!(service().node_at(&snap, Range::point(Pos::new(0, 2)), &cancel), Err(StructureError::Cancelled));
        assert_eq!(service().locals(&snap, Pos::new(0, 2), &cancel), Err(StructureError::Cancelled));
    }
}

#[test]
fn web_script_queries_compose_utf16_positions_and_isolate_blocks() {
    let src = "<template>中文😀</template><script lang=ts>/* 中文😀 */ function first() { let 名 = '😀'; 名; }</script>\r\n<script setup lang=ts>function second() {\r\nlet 名 = 2;\r\n名;\r\n}</script>";
    for id in ["html", "vue", "svelte", "jsp"] {
        let language = lang(id);
        for (at, def, reference) in [(2, 1, 2), (4, 3, 4)] {
            assert_local(id, src, "名", at, def, &[reference]);
            let r = occ(src, "名", at);
            let node = service().node_at(&snap(&language, src), r, &none()).unwrap().unwrap();
            assert_eq!(node.node.range, r);
            assert_eq!(node.node.kind, "identifier");
        }
    }
}

#[test]
fn web_script_queries_follow_open_document_edits() {
    use ide_core::{ChangeSet, TextChange};

    for id in ["html", "vue", "svelte", "jsp"] {
        let cache = Arc::new(SyntaxCache::new(Arc::new(Syntax::new())));
        let service = StructureService::new(cache.clone());
        let language = lang(id);
        let id = DocId::next();
        let mut doc = ide_text::Document::new("<script>function f() { let x = 1; x; }</script>");
        cache.open(id, &language, 0);
        for version in 0..2 {
            let text = doc.text();
            let snap = Snapshot::doc(id, doc.version(), &language, &text);
            let range = occ(&text, "x", 2);
            let at = service.node_at(&snap, range, &none()).unwrap().unwrap();
            assert_eq!(at.node.range, range);
            let Locals::Local { symbol } = service.locals(&snap, range.start, &none()).unwrap() else {
                panic!("expected local");
            };
            assert_eq!(symbol.definition, occ(&text, "x", 1));
            assert_eq!(symbol.references, [range]);
            if version == 0 {
                let changes =
                    ChangeSet { changes: vec![TextChange { from: 0, to: 0, insert: "<!-- 中文😀 -->\n".into() }] };
                let (_, edits) = doc.apply_detailed(doc.version(), &changes).unwrap();
                cache.edit(id, doc.version(), &edits);
            }
        }
    }
}

#[test]
fn web_script_queries_preserve_parse_size_errors() {
    let src = " ".repeat(ide_language::MAX_PARSE_BYTES + 1);
    for id in ["html", "vue", "svelte", "jsp"] {
        let language = lang(id);
        let snap = snap(&language, &src);
        assert_eq!(service().node_at(&snap, Range::point(Pos::new(0, 0)), &none()), Err(StructureError::TooLarge));
        assert_eq!(service().locals(&snap, Pos::new(0, 0), &none()), Err(StructureError::TooLarge));
    }
}

#[test]
fn structural_ranges_switch_and_when_branches() {
    let go = lang("go");
    let src = "package main\n\nfunc f(x int) {\n\tswitch x {\n\tcase 1:\n\t\tprintln(\"one\")\n\tcase 2:\n\t\tprintln(\"two\")\n\t}\n}\n";
    // On `case 1:` the whole branch moves, among the branches only (not past the subject `x`).
    let r = service().structural_ranges(&snap(&go, src), Pos::new(4, 1), &none()).unwrap();
    assert_eq!(r.statement.unwrap().kind, "expression_case");
    assert!(r.prev_statement.is_none());
    assert_eq!(r.next_statement.unwrap().range.start, Pos::new(6, 1));
    // A statement inside the branch is still the statement.
    let r = service().structural_ranges(&snap(&go, src), Pos::new(5, 2), &none()).unwrap();
    assert_eq!(r.statement.unwrap().range, span(src, "println(\"one\")"));

    let kt = lang("kotlin");
    let src = "fun f(x: Int) {\n    when (x) {\n        1 -> println(\"one\")\n        2 -> println(\"two\")\n        else -> println(\"other\")\n    }\n}\n";
    let r = service().structural_ranges(&snap(&kt, src), Pos::new(2, 9), &none()).unwrap();
    assert_eq!(r.statement.unwrap().range, span(src, "1 -> println(\"one\")"));
    assert!(r.prev_statement.is_none());
    assert_eq!(r.next_statement.unwrap().range, span(src, "2 -> println(\"two\")"));
}

#[test]
fn html_greater_than_signs_in_text_are_not_syntax_errors() {
    let html = lang("html");
    let errors = |src: &str| service().syntax_errors(&snap(&html, src), &none()).unwrap().errors;
    for src in [
        "<pre>tar czf backup.tar.gz data 2>/dev/null || true</pre>",
        "<p>a > b <!-- comparison --> and b > c</p>",
        "<code>echo hello >> log</code>",
        "a > b",
    ] {
        assert_eq!(errors(src), [], "{src}");
    }

    // The parser can group broken markup into the same error as the text.
    assert!(!errors("<p>1 > 0 <></p>").is_empty());
    let src = "<p>𝑥 > 1</p><span class=>bad</span>";
    let errs = errors(src);
    assert_eq!(errs.len(), 1, "{errs:?}");
    assert_eq!(errs[0].range, span(src, "="));
}

#[test]
fn html_punctuation_in_text_is_not_a_syntax_error() {
    let html = lang("html");
    let errors = |src: &str| service().syntax_errors(&snap(&html, src), &none()).unwrap().errors;
    for src in ["<p>x > \"abc\" and y = 'def'</p>", "<pre>a && b 2>/dev/null || true</pre>", "<p>A & B</p>"] {
        assert_eq!(errors(src), [], "{src}");
    }
    for src in ["<p>A & B <></p>", "<p>x > y <!-- broken</p>", "<p>x > &#oops;</p>"] {
        assert!(!errors(src).is_empty(), "{src}");
    }
}

#[test]
fn xml_comments_between_attributes_are_not_syntax_errors() {
    let xml = lang("xml");
    let errors = |src: &str| service().syntax_errors(&snap(&xml, src), &none()).unwrap().errors;
    for src in [
        "<config>\n  <a\n      x=\"1\"\n      <!--\n      y=\"2\"\n      -->\n  />\n</config>\n",
        "<r a=\"1\" <!-- b=\"2\" --> c=\"3\">t</r>\n",
    ] {
        assert_eq!(errors(src), [], "{src}");
    }
    // An unclosed comment, and a tag left unterminated around a comment, are still errors.
    assert!(!errors("<r a=\"1\" <!-- b=\"2\" />\n").is_empty());
    assert!(!errors("<r>\n  <a x=\"1\" <!-- c -->\n</r>\n").is_empty());
}

#[test]
fn scope_declarations_reports_what_is_visible_at_a_position() {
    let python = lang("python");
    let src = "a_global = 1\n\ndef f(z_param):\n    m_local = 2\n    later = m_local\n\n    return later\n";
    let s = snap(&python, src);
    // Inside the function, after both locals are bound.
    let at = occ(src, "return", 1).start;
    let found = service().scope_declarations(&s, at, &none()).expect("scope declarations");
    let names: Vec<&str> = found.iter().map(|d| d.name.as_str()).collect();
    assert!(names.contains(&"z_param"), "a parameter is visible: {names:?}");
    assert!(names.contains(&"m_local"), "a local declared above is visible: {names:?}");
    assert!(names.contains(&"later"), "a local declared above is visible: {names:?}");
    // The positions are the declarations', so completion can rank by them.
    let param = found.iter().find(|d| d.name == "z_param").unwrap();
    assert_eq!(param.definition.start.line, 2);

    // A name declared below the caret is not in scope there yet.
    let earlier = occ(src, "m_local = 2", 1).start;
    let before = service().scope_declarations(&s, earlier, &none()).expect("scope declarations");
    let earlier_names: Vec<&str> = before.iter().map(|d| d.name.as_str()).collect();
    assert!(!earlier_names.contains(&"later"), "a later declaration is not visible: {earlier_names:?}");
}

#[test]
fn valid_makefile_text_the_grammar_rejects_is_not_a_syntax_error() {
    let make = lang("makefile");
    let errors = |src: &str| service().syntax_errors(&snap(&make, src), &none()).unwrap().errors;
    for src in [
        "ITEMS := $$(echo a | sort)\nall:\n\t@echo $(ITEMS)\n",
        "N = $$(( 1 + 2 ))\nall:\n\t@for f in $$(ls | sort -u); do echo \"$${f%.c}\" $$? $(N); done\n",
        "all: $$$(X)\n\t@awk '{ print $$1 | \"sort\" }' in > $@ && test -n \"$$(cat $< | wc -l)\"\n",
        "E := $(shell jq -r '.p[] | select(.m == \"x\") | .n' f.json)\nV0 = $(V:0=)\nA := 中文 (x) \\\n  b)\n",
        "test: export SLOW = 1\ntest:\n\techo\n",
        // Checked with something the grammar rejects before it.
        "A := (x)\n# don't $(\nifeq ($(A),$(shell uname | head -1))\n  B = 1\nelse ifneq ($(A),y)\n  B = 2\nendif\n\
         $(info a, \\\n  b)\nifndef B\n$(error no B)\nendif\nall: $(A).o lib.a(x.o)\n\t$(call run,$@)\n\t$(A) $(B)\n",
    ] {
        assert_eq!(errors(src), [], "{src}");
    }
    // Real errors are still found, where they are in the text.
    let found = errors("A := 中 $$(echo a | sort)\nall:\n\techo\nendif\n");
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].range.start.line, 3);
    for src in ["A := $(shell ls\nall:\n\techo\n", "A := (x)\nifeq ($(A)\nall:\n\techo\n", "A := (x)\nwhat is this\n"] {
        assert!(!errors(src).is_empty(), "{src}");
    }
}

/// The statement at `at` and its neighbours, as the first line of each.
fn move_ranges(language: &str, src: &str, at: &str) -> [Option<String>; 3] {
    let l = lang(language);
    let pos = span(src, at).start;
    let r = service().structural_ranges(&snap(&l, src), pos, &none()).unwrap();
    [r.prev_statement, r.statement, r.next_statement]
        .map(|n| n.map(|n| src.lines().nth(n.range.start.line as usize).unwrap().trim().to_owned()))
}

fn lines(prev: Option<&str>, statement: &str, next: Option<&str>) -> [Option<String>; 3] {
    [prev, Some(statement), next].map(|s| s.map(str::to_owned))
}

#[test]
fn structural_ranges_keep_ruby_statements_out_of_rescue_and_ensure() {
    let body = "  a\n  b\nrescue Foo => e\n  c\n  d\nrescue Bar\n  g\nelse\n  h\nensure\n  i\nend\n";
    for head in ["begin", "def f", "run do", "class C"] {
        let src = &format!("{head}\n{body}");
        assert_eq!(move_ranges("ruby", src, "a\n"), lines(None, "a", Some("b")), "{head}");
        assert_eq!(move_ranges("ruby", src, "b\n"), lines(Some("a"), "b", None), "{head}");
        assert_eq!(move_ranges("ruby", src, "c\n"), lines(None, "c", Some("d")), "{head}");
        assert_eq!(move_ranges("ruby", src, "h\n"), lines(None, "h", None), "{head}");
        assert_eq!(move_ranges("ruby", src, "i\n"), lines(None, "i", None), "{head}");
        // `rescue` clauses change places with each other only; `else` and `ensure` stay last.
        assert_eq!(
            move_ranges("ruby", src, "rescue Foo"),
            lines(None, "rescue Foo => e", Some("rescue Bar")),
            "{head}"
        );
        assert_eq!(
            move_ranges("ruby", src, "rescue Bar"),
            lines(Some("rescue Foo => e"), "rescue Bar", None),
            "{head}"
        );
        assert_eq!(move_ranges("ruby", src, "else"), lines(None, "else", None), "{head}");
        assert_eq!(move_ranges("ruby", src, "ensure"), lines(None, "ensure", None), "{head}");
    }
    // An `else` of an `if` is not a statement of a block: the whole `if` is.
    let src = "x\nif a\n  b\nelse\n  c\nend\ny\n";
    assert_eq!(move_ranges("ruby", src, "else"), lines(Some("x"), "if a", Some("y")));
    assert_eq!(move_ranges("ruby", src, "b\n"), lines(None, "b", None));
}

#[test]
fn structural_ranges_keep_elixir_statements_out_of_else_and_rescue() {
    let src = "if ok do\n  a()\n  b()\nelse\n  c()\n  d()\nend\n";
    assert_eq!(move_ranges("elixir", src, "a()"), lines(None, "a()", Some("b()")));
    assert_eq!(move_ranges("elixir", src, "b()"), lines(Some("a()"), "b()", None));
    assert_eq!(move_ranges("elixir", src, "c()"), lines(None, "c()", Some("d()")));
    assert_eq!(move_ranges("elixir", src, "else"), lines(None, "else", None));

    let src = "try do\n  a()\nrescue\n  e in Foo -> b(e)\n  _ -> c()\ncatch\n  x -> x\nafter\n  d()\nend\n";
    assert_eq!(move_ranges("elixir", src, "a()"), lines(None, "a()", None));
    assert_eq!(move_ranges("elixir", src, "rescue"), lines(None, "rescue", Some("catch")));
    assert_eq!(move_ranges("elixir", src, "after"), lines(Some("catch"), "after", None));
    assert_eq!(move_ranges("elixir", src, "d()"), lines(None, "d()", None));
}

/// The text of `range` in the ASCII source `src`.
fn text_at(src: &str, range: Range) -> &str {
    let byte = |p: Pos| src.split_inclusive('\n').take(p.line as usize).map(str::len).sum::<usize>() + p.col as usize;
    &src[byte(range.start)..byte(range.end)]
}

/// The texts of the statement at `at` and of its neighbours.
fn move_texts<'a>(language: &str, src: &'a str, at: &str) -> [Option<&'a str>; 3] {
    let l = lang(language);
    let r = service().structural_ranges(&snap(&l, src), span(src, at).start, &none()).unwrap();
    [r.prev_statement, r.statement, r.next_statement].map(|n| n.map(|n| text_at(src, n.range)))
}

#[test]
fn structural_ranges_keep_ruby_heredoc_texts_with_their_statement() {
    let x = "x = <<~T\n    a\n\n    # b\n  T";
    let src = &format!("def f\n  z\n  {x}\n  y\nend\n");
    assert_eq!(move_texts("ruby", src, "x ="), [Some("z"), Some(x), Some("y")]);
    assert_eq!(move_texts("ruby", src, "z\n"), [None, Some("z"), Some(x)]);
    assert_eq!(move_texts("ruby", src, "y\n"), [Some(x), Some("y"), None]);
    // The text and its terminator belong to the statement, not to the method around it.
    for at in ["a\n", "# b", "T\n  y"] {
        assert_eq!(move_texts("ruby", src, at), [Some("z"), Some(x), Some("y")], "{at}");
    }

    for x in [
        "foo(<<~A, <<-'B').bar\n  a\nA\n  b\n  B",
        "x = <<~T # note\n  a\nT",
        "x = <<~T;\n  a\nT",
        "x = <<~T if c\n  a #{b + 1}\nT",
        "x = <<T\nT",
        "foo { <<~T }\n  a\nT",
        // The grammar has these texts inside the statement already.
        "x = [<<~T,\n  a\nT\n  2]",
        "foo <<~T do\n  a\nT\n  b\nend",
    ] {
        let src = &format!("z\n{x}\ny\n");
        assert_eq!(move_texts("ruby", src, x.lines().next().unwrap()), [Some("z"), Some(x), Some("y")]);
        assert_eq!(move_texts("ruby", src, x.lines().nth(1).unwrap()), [Some("z"), Some(x), Some("y")]);
    }

    // A block in an interpolation has statements of its own; a text after a branch's header is not one of its body.
    let src = "x = <<~T\n  #{foo do\n    b\n    c\n  end}\nT\ny\n";
    assert_eq!(move_texts("ruby", src, "b\n"), [None, Some("b"), Some("c")]);
    let x = "if foo(<<~T)\n  a\nT\n  b\nend";
    assert_eq!(move_texts("ruby", &format!("{x}\ny\n"), "a\n"), [None, Some(x), Some("y")]);

    // A text opened in a branch's header: as on the header's line.
    let case = "case v\nwhen foo(<<~T)\n  a\nT\n  b\nend";
    assert_eq!(move_texts("ruby", &format!("z\n{case}\ny\n"), "a\n"), [Some("z"), Some(case), Some("y")]);
    let rescue = "rescue *foo(<<~T) => e\n  a\nT\n  b";
    assert_eq!(move_texts("ruby", &format!("begin\n  z\n{rescue}\nend\n"), "a\n"), [None, Some(rescue), None]);

    // At the end of a branch and in a class body, where the member range has the text as well.
    let src = "begin\n  x = <<~T\n    a\n  T\nrescue Foo\n  y\nend\n";
    assert_eq!(move_texts("ruby", src, "x ="), [None, Some("x = <<~T\n    a\n  T"), None]);
    let src = "class C\n  A = <<~T.freeze\n    a\n  T\n  B = 1\nend\n";
    let r = service().structural_ranges(&snap(&lang("ruby"), src), Pos::new(1, 2), &none()).unwrap();
    assert_eq!(text_at(src, r.declaration.unwrap().range), "A = <<~T.freeze\n    a\n  T");
    assert_eq!(text_at(src, r.next_declaration.unwrap().range), "B = 1");
}

#[test]
fn structural_ranges_leave_out_ruby_heredoc_texts_of_unsure_extent() {
    let src = "x = <<~T; b\n  a\nT\ny\n";
    assert_eq!(move_texts("ruby", src, "x ="), [None, Some("x = <<~T"), Some("b")]);
    // Without its terminator a text runs to the end of the file, as does a second text the grammar sees
    // after a heredoc nested in another one.
    let src = "z\nx = <<~T\n  a\ny\nw\n";
    assert_eq!(move_texts("ruby", src, "z\n"), [None, Some("z"), Some("x = <<~T")]);
    assert_eq!(move_texts("ruby", src, "x ="), [Some("z"), Some("x = <<~T"), None]);
    assert_eq!(move_texts("ruby", src, "y\n"), [None; 3]);
    let x = "x = <<~T\n  a #{<<~U}\n    u\n  U\nT";
    let src = &format!("z\n{x}\ny\nw\n");
    assert_eq!(move_texts("ruby", src, "x ="), [Some("z"), Some(x), None]);
    assert_eq!(move_texts("ruby", src, "y\n"), [None; 3]);
    // Nor is the terminator of a later heredoc its own.
    let src = "def f\n  z\n  x = <<~T\n  w\nend\n\ndef g\n  y = <<~T\n    b\n  T\nend\n";
    assert_eq!(move_texts("ruby", src, "z\n"), [None, Some("z"), Some("x = <<~T")]);
    assert_eq!(move_texts("ruby", src, "x ="), [Some("z"), Some("x = <<~T"), None]);
    // Another tag, or a `<<` that opens nothing, is just text.
    let x = "x = <<~T\n  y <<~T2\n  a << b\nT";
    assert_eq!(move_texts("ruby", &format!("{x}\ny\n"), "x ="), [None, Some(x), Some("y")]);
    // The first text on a shared line is not the second statement's.
    let src = "x = <<~T; y = <<~T\n  a\nT\n  b\nT\nw\n";
    assert_eq!(move_texts("ruby", src, "y ="), [Some("x = <<~T"), Some("y = <<~T"), Some("w")]);
    // At the end of the file the terminator needs no line break.
    let x = "x = <<~\"A B\"\n  a\nA B";
    assert_eq!(move_texts("ruby", &format!("z\n{x}"), "z\n"), [None, Some("z"), Some(x)]);
    // A comment on the next line is no part of the statement.
    assert_eq!(move_texts("ruby", "x\n# c\ny\n", "x"), [None, Some("x"), Some("y")]);
}

#[test]
fn structural_ranges_have_shell_heredoc_texts_in_their_statement() {
    let x = "cat <<EOF\na\nEOF";
    let src = &format!("z\n{x}\ny\n");
    assert_eq!(move_texts("shellscript", src, "cat"), [Some("z"), Some(x), Some("y")]);
}

#[test]
fn python_syntax_errors_respect_type_parameter_defaults() {
    let python = lang("python");
    let errors = |src: &str| service().syntax_errors(&snap(&python, src), &none()).unwrap().errors;
    for src in [
        "def choose[T = str](arg: T) -> T: return arg",
        "class Box[T = list[int]]: pass",
        "class A[T: int = list[int]]: pass",
        "class A[*Ts = *tuple[int, str]]: pass",
        "class A[**P = [int, str]]: pass",
        "class A[T = str, # comment\n U = int]: pass",
        "def f[T: (str, bytes) = str, U = list[T]](): pass",
        "type Pair[T, U = int] = tuple[T, U]",
        "match = case = type = 1",
        "match x:\n    case [a, b]: pass",
        "x = f\"{data[\"key\"]}\"",
        "t\"Hello {name}\"",
    ] {
        assert!(errors(src).is_empty(), "{src}: {:?}", errors(src));
    }
    for src in [
        "def choose[T = ](): pass",
        "value: list[T = int]",
        "type T = list[X = int]",
        "def broken[T = int](: pass",
        "class Box[T = str, U]: pass",
        "class A[T: = int]: pass",
        "class A[T = *int]: pass",
        "class A[T = str U = int]: pass",
        "class A[T = str, # comment\n U: int]: pass",
        "class A[T = str,, U = int]: pass",
        "class A[T = list[U = int]]: pass",
        "def f[T = int](): if True",
    ] {
        assert!(!errors(src).is_empty(), "{src}");
    }
}

#[test]
fn python_syntax_errors_check_parameter_names_in_each_declaration() {
    let python = lang("python");
    let check = |src: &str| service().syntax_errors(&snap(&python, src), &none()).unwrap().errors;
    for src in ["class A[T, T]: pass", "def f[T, *T](): pass", "type Alias[T, # comment\n **T] = tuple[T]"] {
        let errors = check(src);
        assert_eq!(errors.len(), 1, "{src}: {errors:?}");
        let pos = errors[0].range.start;
        let line = src.lines().nth(pos.line as usize).unwrap();
        assert_eq!(pos.col as usize, line.split(']').next().unwrap().rfind('T').unwrap());
    }
    assert!(check("class A[T]:\n    def f[T](self): pass\n").is_empty());
    assert!(check("a = foo[T, T]\n# class C[T, T]: pass\n").is_empty());
}

#[test]
fn python_reports_incomplete_suites_and_unclosed_calls_at_utf16_positions() {
    let python = lang("python");
    let errors = |src: &str| service().syntax_errors(&snap(&python, src), &none()).unwrap().errors;
    for src in ["if True:\n", "def f():\npass", "if True:\n    pass\n  pass"] {
        assert!(!errors(src).is_empty(), "{src}");
    }
    let errors = errors("s = '😀'\nprint('😀'");
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].range.start, Pos::new(1, 10));
}

#[test]
fn python_syntax_errors_are_ordered_bounded_and_cancellable() {
    let python = lang("python");
    let src = "class C[T = str, U]: pass\nif True\n    pass\n";
    let errors = service().syntax_errors(&snap(&python, src), &none()).unwrap();
    assert_eq!(errors.errors.len(), 2, "{errors:?}");
    assert_eq!(errors.errors[0].range.start, Pos::new(0, 17));
    assert_eq!(errors.errors[1].range.start, Pos::new(1, 7));
    assert!(!errors.truncated);

    let many = "x =\n".repeat(MAX_SYNTAX_ERRORS + 1);
    let errors = service().syntax_errors(&snap(&python, &many), &none()).unwrap();
    assert!(errors.truncated);
    assert_eq!(errors.errors.len(), MAX_SYNTAX_ERRORS);
    let cancel = none();
    cancel.cancel();
    assert_eq!(service().syntax_errors(&snap(&python, src), &cancel), Err(StructureError::Cancelled));
    let huge = "x".repeat(ide_language::MAX_PARSE_BYTES + 1);
    assert_eq!(service().syntax_errors(&snap(&python, &huge), &none()), Err(StructureError::TooLarge));
}

#[test]
fn python_syntax_checks_scopes_before_reports_from_a_type_checker() {
    let python = lang("python");
    let check = |src: &str| service().syntax_errors(&snap(&python, src), &none()).unwrap().errors;
    for (src, pos) in [
        ("return 1", Pos::new(0, 0)),
        ("def f():\n    class C:\n        return", Pos::new(2, 8)),
        ("for x in []:\n    def inner():\n        break", Pos::new(2, 8)),
        ("while True:\n    class A:\n        continue", Pos::new(2, 8)),
        ("for x in []: pass\nelse: break", Pos::new(1, 6)),
        ("try: pass\nexcept: pass\nexcept OSError: pass", Pos::new(1, 0)),
    ] {
        let errors = check(src);
        assert_eq!(errors.len(), 1, "{src}: {errors:?}");
        assert_eq!(errors[0].range.start, pos);
    }
    for valid in [
        "class C:\n    def f(self): return 1",
        "async def f():\n    async for x in items:\n        if x: continue\n    return x",
        "while True:\n    for x in []: pass\n    else: break",
        "for x in []:\n    def inner(): return\n    continue",
        "try: pass\nexcept ValueError: pass\nexcept: pass",
        "try: pass\nexcept* ValueError: pass\nexcept* OSError: pass",
    ] {
        assert!(check(valid).is_empty(), "{valid}");
    }
}
