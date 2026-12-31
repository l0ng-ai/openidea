//! Python Change Signature against real rope: the matrix of `python_signature.py`. `#[ignore]`d
//! because it needs rope: `cargo test -p ide-host --test python_signature -- --ignored`.
//! The interpreter is `$ROPE_PYTHON`,
//! else `python3` / `python`.

use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Relative to the crate directory, where `cargo test` and the smoke job run the binary.
const HELPER: &str = "src/python_signature.py";

fn python() -> String {
    if let Ok(python) = std::env::var("ROPE_PYTHON") {
        return python;
    }
    ["python3", "python"]
        .into_iter()
        .find(|p| Command::new(p).args(["-c", "import rope"]).output().is_ok_and(|o| o.status.success()))
        .expect("python with rope (pip install rope) on PATH, or ROPE_PYTHON")
        .to_owned()
}

/// A parameter row: name, default, index in the current parameter list (-1: new).
type Row = (&'static str, &'static str, i32);

struct Project {
    dir: tempfile::TempDir,
}

impl Project {
    fn new(files: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        Self { dir }
    }

    fn root(&self) -> PathBuf {
        std::fs::canonicalize(self.dir.path()).unwrap()
    }

    fn run(&self, request: Value) -> Value {
        let mut child = Command::new(python())
            .arg(HELPER)
            // what a Windows console would decode stdin with
            .env("PYTHONIOENCODING", "cp1252")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(request.to_string().as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice(&out.stdout).unwrap()
    }

    /// `word` on the first line of `file` containing `line`, as an LSP position.
    fn at(&self, file: &str, line: &str, word: &str) -> (usize, usize) {
        let text = std::fs::read_to_string(self.root().join(file)).unwrap();
        let (i, l) = text.lines().enumerate().find(|(_, l)| l.contains(line)).expect("line");
        (i, l[..l.find(line).unwrap() + line.find(word).unwrap()].encode_utf16().count())
    }

    fn request(&self, op: &str, file: &str, at: (usize, usize), overlay: &BTreeMap<String, String>) -> Value {
        let overlay: BTreeMap<String, &String> =
            overlay.iter().map(|(k, v)| (self.root().join(k).to_string_lossy().into_owned(), v)).collect();
        json!({
            "op": op, "root": self.root(), "file": self.root().join(file), "line": at.0, "col": at.1,
            "overlay": overlay,
        })
    }

    /// The parameter rows rope reads at `at`.
    fn info(&self, file: &str, line: &str, word: &str) -> Result<Vec<String>, String> {
        let at = self.at(file, line, word);
        let answer = self.run(self.request("info", file, at, &BTreeMap::new()));
        if answer["ok"] != true {
            return Err(answer["error"].as_str().unwrap().to_owned());
        }
        Ok(answer["result"]["params"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap().to_owned())
            .collect())
    }

    fn change(&self, c: &Change) -> Result<(BTreeMap<String, String>, Vec<String>), String> {
        let at = self.at(c.file, c.line, c.word);
        let mut request = self.request("change", c.file, at, &c.overlay());
        let rows: Vec<Value> = c
            .rows
            .iter()
            .map(|(n, d, i)| json!({ "name": n, "defaultValue": d, "originalIndex": i, "type": "" }))
            .collect();
        request["change"] = json!({ "name": c.name, "params": rows, "hierarchy": true });
        request["sites"] = c
            .sites
            .iter()
            .map(|(file, line, word)| {
                let (l, col) = self.at(file, line, word);
                json!({ "path": self.root().join(file), "line": l, "col": col, "len": word.trim_end_matches('(').len() })
            })
            .collect();
        let answer = self.run(request);
        if answer["ok"] != true {
            return Err(answer["error"].as_str().unwrap().to_owned());
        }
        let root = self.root();
        let files = answer["result"]["files"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| {
                (
                    Path::new(k).strip_prefix(&root).unwrap().to_string_lossy().into_owned(),
                    v.as_str().unwrap().to_owned(),
                )
            })
            .collect();
        let warnings =
            answer["result"]["warnings"].as_array().unwrap().iter().map(|w| w.as_str().unwrap().to_owned()).collect();
        Ok((files, warnings))
    }
}

struct Change {
    file: &'static str,
    line: &'static str,
    word: &'static str,
    name: &'static str,
    rows: Vec<Row>,
    unsaved: Vec<(&'static str, &'static str)>,
    /// Calls a type-aware server reports: file, a line, and the word on it that names the function.
    sites: Vec<(&'static str, &'static str, &'static str)>,
}

impl Change {
    fn overlay(&self) -> BTreeMap<String, String> {
        self.unsaved.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
    }
}

fn change(file: &'static str, line: &'static str, word: &'static str, name: &'static str, rows: Vec<Row>) -> Change {
    Change { file, line, word, name, rows, unsaved: Vec::new(), sites: Vec::new() }
}

/// Runs `c` on `files` and compares every changed file; `expect` lists exactly the files that change.
#[track_caller]
fn check(files: &[(&str, &str)], c: Change, expect: &[(&str, &str)]) -> Vec<String> {
    let project = Project::new(files);
    let (changed, warnings) = project.change(&c).unwrap_or_else(|e| panic!("refused: {e}"));
    let want: BTreeMap<String, String> = expect.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    assert_eq!(changed, want);
    warnings
}

#[track_caller]
fn refused(files: &[(&str, &str)], c: Change) -> String {
    Project::new(files).change(&c).expect_err("should be refused")
}

const LIB: &str = "def f(a, b=2, *args, key=1, **kw):\n    return a\n";

#[test]
#[ignore = "needs rope"]
fn reads_the_parameter_list_from_a_call_a_header_or_the_class() {
    let files = [(
        "lib.py",
        "class C:\n    def __init__(self, a, /, b=1, *, c):\n        pass\n\n    def m(self, x):\n        pass\n\n\ndef f(a, b=2, *args, key=1, **kw):\n    return a\n\n\nf(1)\nC(1, c=2).m(3)\n",
    )];
    let p = Project::new(&files);
    let rows = |r: Result<Vec<String>, String>| r.unwrap().join(" ");
    assert_eq!(rows(p.info("lib.py", "def f(", "f(")), "a b *args key **kw");
    assert_eq!(rows(p.info("lib.py", "def f(a, b=2", "b=2")), "a b *args key **kw", "caret inside the header");
    assert_eq!(rows(p.info("lib.py", "f(1)", "f(")), "a b *args key **kw", "caret on a call");
    assert_eq!(rows(p.info("lib.py", "def __init__", "__init__")), "self a / b * c");
    assert_eq!(rows(p.info("lib.py", "class C", "C")), "self a / b * c", "the class stands for __init__");
    assert_eq!(rows(p.info("lib.py", "C(1, c=2).m(3)", "m(")), "self x", "caret on a method call");
    assert!(p.info("lib.py", "    return a", "return").is_err(), "caret in a body is not a function");
}

#[test]
#[ignore = "needs rope"]
fn reorders_positional_arguments_in_every_file_through_re_exports_and_relative_imports() {
    // A call through an alias (`import f as g`) is a reference the language server reports.
    let mut c = change("pkg/core.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]);
    c.sites = vec![("top.py", "g(5, 6)", "g")];
    check(
        &[
            ("pkg/__init__.py", "from .core import f\n"),
            ("pkg/core.py", "def f(a, b):\n    return a - b\n"),
            ("pkg/sub/use.py", "from .. import f\n\nf(1, 2)\nf(b=2, a=1)\n"),
            ("top.py", "import pkg\nfrom pkg.core import f as g\n\npkg.f(3, 4)\ng(5, 6)\n"),
        ],
        c,
        &[
            ("pkg/core.py", "def f(b, a):\n    return a - b\n"),
            ("pkg/sub/use.py", "from .. import f\n\nf(2, 1)\nf(b=2, a=1)\n"),
            ("top.py", "import pkg\nfrom pkg.core import f as g\n\npkg.f(4, 3)\ng(6, 5)\n"),
        ],
    );
}

#[test]
#[ignore = "needs rope"]
fn keeps_annotations_defaults_decorators_and_the_return_type() {
    check(
        &[(
            "m.py",
            "import functools\n\n\n@functools.cache\ndef f(a: int, b: str = \"x\", *, flag: bool = False, n: int = 0) -> dict[str, int]:  # note\n    return {}\n\n\nf(1, \"y\", flag=True)\n",
        )],
        change(
            "m.py",
            "def f(",
            "f(",
            "f",
            vec![("a", "", 0), ("b", "\"x\"", 1), ("*", "", 2), ("n", "0", 4), ("flag", "False", 3)],
        ),
        &[(
            "m.py",
            "import functools\n\n\n@functools.cache\ndef f(a: int, b: str = \"x\", *, n: int = 0, flag: bool = False) -> dict[str, int]:  # note\n    return {}\n\n\nf(1, \"y\", flag=True)\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn refuses_a_default_before_a_parameter_without_one() {
    let e = refused(&[("m.py", LIB)], change("m.py", "def f(", "f(", "f", vec![("b", "2", 1), ("a", "", 0)]));
    assert!(e.contains("follows a parameter with a default"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn moves_a_defaulted_parameter_to_keyword_style_calls_when_it_is_skipped() {
    // `f(1, 2)` binds a=1, b=2; with `b` moved after `c=0` the call keeps meaning by naming it.
    check(
        &[("m.py", "def f(a, b=2, c=0):\n    pass\n\n\nf(1, 5)\nf(1, c=3)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("c", "0", 2), ("b", "2", 1)]),
        &[("m.py", "def f(a, c=0, b=2):\n    pass\n\n\nf(1, b=5)\nf(1, c=3)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn adds_a_parameter_with_a_default_and_calls_stay_valid() {
    check(
        &[("m.py", "def f(a, b):\n    pass\n\n\nf(1, 2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("b", "", 1), ("c", "None", -1)]),
        &[("m.py", "def f(a, b, c=None):\n    pass\n\n\nf(1, 2)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn an_added_default_stands_in_while_a_later_argument_stays_positional() {
    check(
        &[("m.py", "def f(a, b=2):\n    pass\n\n\nf(1, 5)\nf(1)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("c", "0", -1), ("b", "2", 1)]),
        &[("m.py", "def f(a, c=0, b=2):\n    pass\n\n\nf(1, 0, 5)\nf(1)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn refuses_a_new_parameter_without_a_default() {
    let e = refused(&[("m.py", LIB)], change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("z", "", -1)]));
    assert!(e.contains("Default value"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn removes_a_parameter_from_positional_and_keyword_calls() {
    let warnings = check(
        &[("m.py", "def f(a, b, c=3):\n    return a + c\n\n\nf(1, 2)\nf(1, 2, 4)\nf(1, c=4, b=2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("c", "3", 2)]),
        &[("m.py", "def f(a, c=3):\n    return a + c\n\n\nf(1)\nf(1, 4)\nf(1, c=4)\n")],
    );
    assert!(warnings.is_empty(), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn warns_when_a_removed_parameter_is_still_used() {
    let warnings = check(
        &[("m.py", "def f(a, b):\n    return a + b\n\n\nf(1, 2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0)]),
        &[("m.py", "def f(a):\n    return a + b\n\n\nf(1)\n")],
    );
    assert!(warnings[0].contains("'b' is removed but still used"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn renames_parameters_in_the_body_and_in_keyword_arguments_but_not_in_other_scopes() {
    check(
        &[
            (
                "m.py",
                "def f(a, b=2):\n    xs = [a for a in range(3)]\n\n    def g(a):\n        return a\n\n    return a + b\n",
            ),
            ("u.py", "from m import f\n\nf(a=1)\nf(1, b=3)\n"),
        ],
        change("m.py", "def f(", "f(", "f", vec![("first", "", 0), ("b", "2", 1)]),
        &[
            (
                "m.py",
                "def f(first, b=2):\n    xs = [a for a in range(3)]\n\n    def g(a):\n        return a\n\n    return first + b\n",
            ),
            ("u.py", "from m import f\n\nf(first=1)\nf(1, b=3)\n"),
        ],
    );
}

#[test]
#[ignore = "needs rope"]
fn renames_the_function_everywhere() {
    check(
        &[("m.py", "def f(a):\n    pass\n"), ("u.py", "from m import f\n\nf(1)\n")],
        change("m.py", "def f(", "f(", "run", vec![("a", "", 0)]),
        &[("m.py", "def run(a):\n    pass\n"), ("u.py", "from m import run\n\nrun(1)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn variadic_parameters_move_with_their_arguments() {
    check(
        &[("m.py", "def f(a, *args, **kw):\n    pass\n\n\nf(1, 2, 3, x=4)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("sep", "None", -1), ("*args", "", 1), ("**kw", "", 2)]),
        &[("m.py", "def f(a, sep=None, *args, **kw):\n    pass\n\n\nf(1, None, 2, 3, x=4)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn dropping_args_drops_the_extra_positional_arguments() {
    let warnings = check(
        &[("m.py", "def f(a, *args):\n    pass\n\n\nf(1, 2, 3)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0)]),
        &[("m.py", "def f(a):\n    pass\n\n\nf(1)\n")],
    );
    assert!(warnings[0].contains("removed '*' parameter"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn keyword_only_and_positional_only_markers_follow_their_parameters() {
    check(
        &[("m.py", "def f(a, b, /, c, *, d):\n    pass\n\n\nf(1, 2, 3, d=4)\nf(1, 2, c=3, d=4)\n")],
        change(
            "m.py",
            "def f(",
            "f(",
            "f",
            vec![("a", "", 0), ("b", "", 1), ("/", "", 2), ("*", "", 4), ("c", "", 3), ("d", "", 5)],
        ),
        &[("m.py", "def f(a, b, /, *, c, d):\n    pass\n\n\nf(1, 2, c=3, d=4)\nf(1, 2, c=3, d=4)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn refuses_what_python_rejects() {
    let at =
        |rows: Vec<Row>| refused(&[("m.py", "def f(a, b, c):\n    pass\n")], change("m.py", "def f(", "f(", "f", rows));
    assert!(at(vec![("a", "", 0), ("a", "", 1)]).contains("Duplicate parameter name"));
    assert!(at(vec![("a", "", 0), ("class", "1", -1)]).contains("not a valid parameter name"));
    assert!(at(vec![("a", "", 0), ("*", "", -1)]).contains("keyword-only"));
    assert!(at(vec![("**kw", "", -1), ("a", "", 0)]).contains("must be last"));
    assert!(at(vec![("a", "", 0), ("*x", "", -1), ("*y", "", -1)]).contains("Only one"));
    assert!(at(vec![("a", "", 0), ("b", "1+", -1)]).contains("not a valid expression"));
    let e = refused(
        &[("m.py", "def f(a, b):\n    pass\n")],
        change("m.py", "def f(", "f(", "class", vec![("a", "", 0), ("b", "", 1)]),
    );
    assert!(e.contains("Cannot rename"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn refuses_renaming_a_parameter_to_the_name_of_another() {
    let e = refused(
        &[("m.py", "def f(a, b):\n    pass\n")],
        change("m.py", "def f(", "f(", "f", vec![("b", "", 0), ("a", "", 1)]),
    );
    assert!(e.contains("another parameter has that name"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn methods_change_with_their_overrides_and_every_kind_of_call() {
    let files = [
        (
            "m.py",
            "class Base:\n    def run(self, x, y):\n        return x\n\n\nclass Child(Base):\n    def run(self, x, y):\n        return super().run(x, y)\n\n\ndef use(o: Base):\n    o.run(1, 2)\n    Base.run(o, 1, 2)\n    Child().run(y=2, x=1)\n",
        ),
        ("n.py", "from m import Base\n\nBase().run(\n    1,\n    2,\n)\n"),
    ];
    let mut c = change("m.py", "def run(self, x, y)", "run(", "run", vec![("self", "", 0), ("y", "", 2), ("x", "", 1)]);
    // rope resolves neither an annotated parameter nor `super()`; the language server does.
    c.sites = vec![("m.py", "o.run(1, 2)", "run("), ("m.py", "super().run(", "run(")];
    check(
        &files,
        c,
        &[
            (
                "m.py",
                "class Base:\n    def run(self, y, x):\n        return x\n\n\nclass Child(Base):\n    def run(self, y, x):\n        return super().run(y, x)\n\n\ndef use(o: Base):\n    o.run(2, 1)\n    Base.run(o, 2, 1)\n    Child().run(y=2, x=1)\n",
            ),
            ("n.py", "from m import Base\n\nBase().run(\n    2,\n    1,\n)\n"),
        ],
    );
}

#[test]
#[ignore = "needs rope"]
fn refuses_to_change_the_self_parameter_of_a_method() {
    let e = refused(
        &[("m.py", "class C:\n    def m(self, x):\n        pass\n")],
        change("m.py", "def m(", "m(", "m", vec![("x", "", 1), ("self", "", 0)]),
    );
    assert!(e.contains("cannot be changed"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn static_and_class_methods_bind_like_their_decorators() {
    check(
        &[(
            "m.py",
            "class C:\n    @staticmethod\n    def s(p, q):\n        pass\n\n    @classmethod\n    def c(cls, p, q):\n        pass\n\n\nC.s(1, 2)\nC().s(1, 2)\nC.c(1, 2)\nC().c(1, 2)\n",
        )],
        change("m.py", "def s(", "s(", "s", vec![("q", "", 1), ("p", "", 0)]),
        &[(
            "m.py",
            "class C:\n    @staticmethod\n    def s(q, p):\n        pass\n\n    @classmethod\n    def c(cls, p, q):\n        pass\n\n\nC.s(2, 1)\nC().s(2, 1)\nC.c(1, 2)\nC().c(1, 2)\n",
        )],
    );
    check(
        &[("m.py", "class C:\n    @classmethod\n    def c(cls, p, q):\n        pass\n\n\nC.c(1, 2)\nC().c(1, 2)\n")],
        change("m.py", "def c(", "c(", "c", vec![("cls", "", 0), ("q", "", 2), ("p", "", 1)]),
        &[("m.py", "class C:\n    @classmethod\n    def c(cls, q, p):\n        pass\n\n\nC.c(2, 1)\nC().c(2, 1)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn constructors_are_changed_from_the_class_or_the_init_and_subclasses_through_super() {
    let files = [
        (
            "m.py",
            "class Base:\n    def __init__(self, a, b=1):\n        self.a = a\n\n\nclass Child(Base):\n    def __init__(self, a, b=1):\n        super().__init__(a, b)\n\n\nBase(1, b=2)\nBase(3)\n",
        ),
        ("__init__.py", "from m import Base\n"),
        ("u.py", "from . import Base\n\nBase(5, 6)\n"),
    ];
    let expect: &[(&str, &str)] = &[
        (
            "m.py",
            "class Base:\n    def __init__(self, b=1, a=0):\n        self.a = a\n\n\nclass Child(Base):\n    def __init__(self, b=1, a=0):\n        super().__init__(b, a)\n\n\nBase(b=2, a=1)\nBase(a=3)\n",
        ),
        ("u.py", "from . import Base\n\nBase(6, 5)\n"),
    ];
    let rows = vec![("self", "", 0), ("b", "1", 2), ("a", "0", 1)];
    let mut c = change("m.py", "def __init__(self, a, b=1):", "__init__", "__init__", rows);
    c.sites = vec![("m.py", "super().__init__(a, b)", "__init__(")]; // rope doesn't resolve `super()`
    check(&files, c, expect);
}

#[test]
#[ignore = "needs rope"]
fn refuses_renaming_init() {
    let e = refused(
        &[("m.py", "class C:\n    def __init__(self, a):\n        pass\n")],
        change("m.py", "def __init__", "__init__", "make", vec![("self", "", 0), ("a", "", 1)]),
    );
    assert!(e.contains("Cannot rename"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn an_override_with_another_parameter_list_is_left_with_a_warning() {
    let warnings = check(
        &[(
            "m.py",
            "class A:\n    def m(self, x, y):\n        pass\n\n\nclass B(A):\n    def m(self, x, y, z=0):\n        pass\n",
        )],
        change("m.py", "def m(self, x, y):", "m(", "m", vec![("self", "", 0), ("y", "", 2), ("x", "", 1)]),
        &[(
            "m.py",
            "class A:\n    def m(self, y, x):\n        pass\n\n\nclass B(A):\n    def m(self, x, y, z=0):\n        pass\n",
        )],
    );
    assert!(warnings[0].contains("m.py:7") && warnings[0].contains("override"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn calls_with_unpacking_or_comments_are_listed_and_left_alone() {
    let warnings = check(
        &[(
            "m.py",
            "def f(a, b):\n    pass\n\n\nargs = (1, 2)\nf(*args)\nf(1,  # first\n  2)\nf(**{'a': 1, 'b': 2})\nf(1, 2)\n",
        )],
        change("m.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]),
        &[(
            "m.py",
            "def f(b, a):\n    pass\n\n\nargs = (1, 2)\nf(*args)\nf(1,  # first\n  2)\nf(**{'a': 1, 'b': 2})\nf(2, 1)\n",
        )],
    );
    assert_eq!(warnings.len(), 3, "{warnings:?}");
    assert!(warnings.iter().any(|w| w.contains("unpacking")));
    assert!(warnings.iter().any(|w| w.contains("comments")));
}

#[test]
#[ignore = "needs rope"]
fn an_unrecognised_decorator_warns() {
    let warnings = check(
        &[("m.py", "import deco\n\n\n@deco.wrap\ndef f(a, b):\n    pass\n\n\nf(1, 2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]),
        &[("m.py", "import deco\n\n\n@deco.wrap\ndef f(b, a):\n    pass\n\n\nf(2, 1)\n")],
    );
    assert!(warnings[0].contains("@deco.wrap"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn properties_are_refused() {
    let p = Project::new(&[("m.py", "class C:\n    @property\n    def p(self):\n        return 1\n")]);
    assert!(p.info("m.py", "def p(", "p(").unwrap_err().contains("property"));
}

#[test]
#[ignore = "needs rope"]
fn multi_line_parameter_lists_and_calls_keep_one_item_per_line() {
    check(
        &[("m.py", "def f(\n    a,\n    b=2,\n    c=3,\n):\n    pass\n\n\nf(\n    1,\n    2,\n    3,\n)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("c", "3", 2), ("b", "2", 1)]),
        &[("m.py", "def f(\n    a,\n    c=3,\n    b=2,\n):\n    pass\n\n\nf(\n    1,\n    3,\n    2,\n)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn unsaved_buffers_are_what_rope_reads() {
    let project = Project::new(&[("m.py", "def f(a, b):\n    pass\n"), ("u.py", "from m import f\n\nf(1, 2)\n")]);
    let mut c = change("m.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]);
    c.unsaved = vec![("u.py", "from m import f\n\nf(1, 2)\nf(3, 4)\n")];
    let (changed, _) = project.change(&c).unwrap();
    assert_eq!(changed["u.py"], "from m import f\n\nf(2, 1)\nf(4, 3)\n");
    assert_eq!(
        std::fs::read_to_string(project.root().join("u.py")).unwrap(),
        "from m import f\n\nf(1, 2)\n",
        "disk untouched"
    );
}

#[test]
#[ignore = "needs rope"]
fn call_sites_from_a_type_aware_server_are_updated_too() {
    let project = Project::new(&[(
        "m.py",
        "class A:\n    def m(self, x, y):\n        pass\n\n\ndef make():\n    return get().m(1, 2)\n",
    )]);
    let at = project.at("m.py", "def m(", "m(");
    let mut request = project.request("change", "m.py", at, &BTreeMap::new());
    let (line, col) = project.at("m.py", "get().m(", "m(");
    request["sites"] = json!([{ "path": project.root().join("m.py"), "line": line, "col": col, "len": 1 }]);
    request["change"] = json!({ "name": "m", "hierarchy": true, "params": [
        { "name": "self", "defaultValue": "", "originalIndex": 0, "type": "" },
        { "name": "y", "defaultValue": "", "originalIndex": 2, "type": "" },
        { "name": "x", "defaultValue": "", "originalIndex": 1, "type": "" },
    ]});
    let answer = project.run(request);
    let text = answer["result"]["files"].as_object().unwrap().values().next().unwrap().as_str().unwrap().to_owned();
    assert!(text.contains("get().m(2, 1)"), "{text}");
}

#[test]
#[ignore = "needs rope"]
fn unicode_text_and_crlf_files() {
    check(
        &[("m.py", "def f(a, b):\n    return 'é😀'\n\n\nf('é', '😀')\n")],
        change("m.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]),
        &[("m.py", "def f(b, a):\n    return 'é😀'\n\n\nf('😀', 'é')\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn syntax_errors_in_other_files_do_not_stop_the_change() {
    check(
        &[
            ("m.py", "def f(a, b):\n    pass\n"),
            ("broken.py", "def (:\nf(1, 2)\n"),
            ("u.py", "from m import f\nf(1, 2)\n"),
        ],
        change("m.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]),
        &[("m.py", "def f(b, a):\n    pass\n"), ("u.py", "from m import f\nf(2, 1)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn refuses_a_function_name_that_the_scope_already_has() {
    let module = "def f(a):\n    pass\n\n\ndef run():\n    pass\n";
    let e = refused(&[("m.py", module)], change("m.py", "def f(", "f(", "run", vec![("a", "", 0)]));
    assert!(e.contains("already defined"), "{e}");
    let class = "class C:\n    def f(self):\n        pass\n\n    run = 1\n";
    let e = refused(&[("m.py", class)], change("m.py", "def f(", "f(", "run", vec![("self", "", 0)]));
    assert!(e.contains("already defined"), "{e}");
}

#[test]
#[ignore = "needs rope"]
fn warns_when_a_new_parameter_name_is_used_in_the_body() {
    let warnings = check(
        &[("m.py", "def f(a):\n    total = a\n    return total\n")],
        change("m.py", "def f(", "f(", "f", vec![("total", "", 0)]),
        &[("m.py", "def f(total):\n    total = total\n    return total\n")],
    );
    assert!(warnings[0].contains("'total' is already used"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn async_functions_lambdas_and_nested_functions() {
    check(
        &[(
            "m.py",
            "async def f(a, b):\n    def inner(x, y):\n        return x\n\n    return inner(a, b)\n\n\nasync def main():\n    await f(1, 2)\n    g = lambda p, q: p\n    return g(1, 2)\n",
        )],
        change("m.py", "def f(", "f(", "f", vec![("b", "", 1), ("a", "", 0)]),
        &[(
            "m.py",
            "async def f(b, a):\n    def inner(x, y):\n        return x\n\n    return inner(a, b)\n\n\nasync def main():\n    await f(2, 1)\n    g = lambda p, q: p\n    return g(1, 2)\n",
        )],
    );
    check(
        &[("m.py", "def outer():\n    def inner(x, y):\n        return x\n\n    return inner(1, 2)\n")],
        change("m.py", "def inner(", "inner(", "inner", vec![("y", "", 1), ("x", "", 0)]),
        &[("m.py", "def outer():\n    def inner(y, x):\n        return x\n\n    return inner(2, 1)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn unchanged_signatures_change_nothing() {
    check(
        &[("m.py", "def f(a, b=2, *args, k=1, **kw):\n    pass\n\n\nf(1, 2, 3, k=4, z=5)\n")],
        change(
            "m.py",
            "def f(",
            "f(",
            "f",
            vec![("a", "", 0), ("b", "2", 1), ("*args", "", 2), ("k", "1", 3), ("**kw", "", 4)],
        ),
        &[],
    );
}

#[test]
#[ignore = "needs rope"]
fn a_function_defined_in_a_file_with_a_syntax_error_is_refused_with_the_reason() {
    let e = refused(&[("m.py", "def f(a:\n    pass\n")], change("m.py", "def f(", "f(", "f", vec![("a", "", 0)]));
    assert!(!e.is_empty());
}

const AB: &str = "def f(a, b):\n    return a\n\n\n";

fn swap() -> Vec<Row> {
    vec![("b", "", 1), ("a", "", 0)]
}

/// `AB` plus `calls` becomes the new header plus `after`.
#[track_caller]
fn check_calls(calls: &str, rows: Vec<Row>, header: &str, after: &str) -> Vec<String> {
    let before = format!("{AB}{calls}\n");
    let want = format!("def f({header}):\n    return a\n\n\n{after}\n");
    check(&[("m.py", &before)], change("m.py", "def f(", "f(", "f", rows), &[("m.py", &want)])
}

#[test]
#[ignore = "needs rope"]
fn nested_calls_are_rewritten_inside_out() {
    check_calls("f(f(1, 2), 3)", swap(), "b, a", "f(3, f(2, 1))");
    check_calls("f(f(1, 22), 3)", vec![("a", "", 0)], "a", "f(f(1))");
}

#[test]
#[ignore = "needs rope"]
fn parentheses_around_arguments_and_defaults_stay_with_them() {
    check_calls("f((x), (y))", swap(), "b, a", "f((y), (x))");
    check_calls("f((p + q), c)", swap(), "b, a", "f(c, (p + q))");
    check(
        &[("m.py", "def f(a, b=(1+2)):\n    pass\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("b", "(1+2)", 1), ("c", "3", -1)]),
        &[("m.py", "def f(a, b=(1+2), c=3):\n    pass\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn removing_every_argument_removes_the_trailing_comma() {
    check_calls("f(1, 2,)", vec![], "", "f()");
}

#[test]
#[ignore = "needs rope"]
fn references_of_something_else_are_not_rewritten() {
    // the caret on `fn`: a server reports the references of the parameter, not of `apply`
    let mut c = change("m.py", "def apply(fn", "fn", "apply", vec![("x", "", 1), ("fn", "", 0)]);
    c.sites = vec![("m.py", "return fn(x)", "fn")];
    check(
        &[("m.py", "def apply(fn, x):\n    return fn(x)\n\n\napply(print, 1)\n")],
        c,
        &[("m.py", "def apply(x, fn):\n    return fn(x)\n\n\napply(1, print)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn renaming_the_function_renames_the_calls_only_a_server_finds() {
    let text = "class B:\n    def run(self):\n        pass\n\n\nclass C(B):\n    def go(self):\n        super().run()\n\n\ndef g(o: B):\n    o.run()\n";
    let mut c = change("m.py", "def run", "run", "walk", vec![("self", "", 0)]);
    c.sites = vec![("m.py", "super().run()", "run"), ("m.py", "    o.run()", "run")];
    check(&[("m.py", text)], c, &[("m.py", &text.replace("run", "walk"))]);
}

#[test]
#[ignore = "needs rope"]
fn overrides_keep_their_defaults_and_follow_parameter_renames() {
    let text = "class B:\n    def m(self, a, b=1):\n        return a\n\n\nclass C(B):\n    def m(self, a, b=2):\n        return a\n\n\nC().m(a=0)\n";
    check(
        &[("m.py", text)],
        change("m.py", "def m(self, a, b=1", "m", "m", vec![("self", "", 0), ("y", "", 1), ("b", "1", 2)]),
        &[("m.py", &text.replace("a, b=", "y, b=").replace("return a", "return y").replace("a=0", "y=0"))],
    );
}

#[test]
#[ignore = "needs rope"]
fn star_parameters_are_renamed_by_their_names() {
    check(
        &[("m.py", "def f(*args, **kw):\n    return args, kw\n")],
        change("m.py", "def f(", "f(", "f", vec![("*xs", "", 0), ("**opts", "", 1)]),
        &[("m.py", "def f(*xs, **opts):\n    return xs, opts\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn a_changed_parameter_kind_never_loses_arguments_silently() {
    let warnings = check(
        &[("m.py", "def f(*args):\n    pass\n\n\nf(1, 2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("args", "", 0)]),
        &[("m.py", "def f(args):\n    pass\n\n\nf(1, 2)\n")],
    );
    assert!(warnings[0].contains("after its kind changes"), "{warnings:?}");
    let warnings = check_calls("f(1, 2)", vec![("a", "", 0), ("*b", "", 1)], "a, *b", "f(1, 2)");
    assert!(warnings[0].contains("after its kind changes"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn rows_that_would_not_parse_are_refused_or_cleaned() {
    let files = [("m.py", "def f(a, b=1):\n    pass\n")];
    let at = |rows| change("m.py", "def f(", "f(", "f", rows);
    for default in ["1, 3", "1 # x", "x=1", "*y"] {
        let why = refused(&files, at(vec![("a", "", 0), ("b", default, 1)]));
        assert!(why.contains("not a valid expression"), "{default}: {why}");
    }
    let why = refused(&files, at(vec![("a", "", 0), ("*", "", -1), ("/", "", -1), ("b", "1", 1)]));
    assert!(why.contains("'/' must come before '*'"), "{why}");
    // the dialog hides the default of a star row, so the old one is dropped
    check(&files, at(vec![("a", "", 0), ("*b", "1", 1)]), &[("m.py", "def f(a, *b):\n    pass\n")]);
}

#[test]
#[ignore = "needs rope"]
fn keyword_only_parameters_without_positional_ones_can_change() {
    check(
        &[("m.py", "def f(*, a, b):\n    pass\n\n\nf(a=1, b=2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("*", "", 0), ("b", "", 2), ("a", "", 1)]),
        &[("m.py", "def f(*, b, a):\n    pass\n\n\nf(b=2, a=1)\n")],
    );
}

#[test]
#[ignore = "needs rope"]
fn calls_through_type_self_and_stored_methods_are_not_misaligned() {
    let text = "class C:\n    def run(self, a, b):\n        pass\n\n    def go(self):\n        type(self).run(self, 1, 2)\n\n\nm = C().run\nm(1, 2)\n";
    let mut c = change("m.py", "def run", "run", "run", vec![("self", "", 0), ("b", "", 2), ("a", "", 1)]);
    c.sites = vec![("m.py", "type(self).run(", "run("), ("m.py", "m(1, 2)", "m(")];
    let warnings = check(
        &[("m.py", text)],
        c,
        &[("m.py", &text.replace("self, a, b", "self, b, a").replace("self, 1, 2", "self, 2, 1"))],
    );
    assert!(warnings.iter().any(|w| w.contains("used as a value")), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn calls_that_relied_on_a_removed_default_pass_it() {
    check_defaults(
        "def f(a, b=1)",
        vec![("a", "", 0), ("b", "", 1)],
        "def f(a, b)",
        &[
            ("f(1)", "f(1, 1)"),
            ("f(1, 5)", "f(1, 5)"),
            ("f(a=1)", "f(a=1, b=1)"),
            ("f(a=1, b=5)", "f(a=1, b=5)"),
            ("f(f(1))", "f(f(1, 1), 1)"),
        ],
    );
    check_defaults(
        "def f(*, a=1, b=2)",
        vec![("*", "", 0), ("a", "", 1), ("b", "2", 2)],
        "def f(*, a, b=2)",
        &[("f()", "f(a=1)"), ("f(b=3)", "f(a=1, b=3)")],
    );
    check_defaults(
        "def f(a=1, b=2, *args)",
        vec![("a", "", 0), ("c", "0", -1), ("b", "2", 1), ("*args", "", 2)],
        "def f(a, c=0, b=2, *args)",
        &[("f()", "f(1)"), ("f(5, 6, 7)", "f(5, 0, 6, 7)")],
    );
    // renamed and moved in the same change
    check_defaults("def f(a, b=1)", vec![("n", "", 1), ("a", "", 0)], "def f(n, a)", &[("f(7)", "f(1, 7)")]);
}

/// Every call on its own line under `header`.
#[track_caller]
fn check_defaults(header: &str, rows: Vec<Row>, new_header: &str, calls: &[(&str, &str)]) {
    let text = |header: &str, calls: Vec<&str>| format!("{header}:\n    pass\n\n\n{}\n", calls.join("\n"));
    let before = text(header, calls.iter().map(|c| c.0).collect());
    let after = text(new_header, calls.iter().map(|c| c.1).collect());
    let warnings = check(&[("m.py", &before)], change("m.py", "def f(", "f(", "f", rows), &[("m.py", &after)]);
    assert!(warnings.is_empty(), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn a_removed_default_warns_about_stored_references_and_overrides_with_their_own() {
    let warnings = check(
        &[("m.py", "def f(a, b=1):\n    pass\n\n\ng = f\ng(1)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("b", "", 1)]),
        &[("m.py", "def f(a, b):\n    pass\n\n\ng = f\ng(1)\n")],
    );
    assert!(warnings[0].contains("used as a value"), "{warnings:?}");
    let text = "class B:\n    def m(self, b=1):\n        pass\n\n\nclass C(B):\n    def m(self, b=2):\n        pass\n";
    let warnings = check(
        &[("m.py", text)],
        change("m.py", "def m(self, b=1", "m(", "m", vec![("self", "", 0), ("b", "", 1)]),
        &[("m.py", &text.replace("b=1", "b").replace("b=2", "b"))],
    );
    assert!(warnings[0].contains("m.py:7") && warnings[0].contains("own default"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn a_default_is_written_into_a_call_only_where_its_names_mean_the_same() {
    let lib = "import json\nimport missing\nfrom absent import thing\n\nX = 3\n\n\ndef f(a, *args):\n    pass\n\n\nf(1, 2)\n\n\ndef g(X):\n    f(1, 2)\n\n\nh = lambda X: f(1, 2)\nk = [f(1, X) for X in range(3)]\n";
    let run = |default: &'static str, user: &str| {
        let files = [("lib.py", lib), ("u.py", user)];
        let project = Project::new(&files);
        let rows = vec![("a", "", 0), ("n", default, -1), ("*args", "", 1)];
        let (changed, warnings) = project.change(&change("lib.py", "def f(", "f(", "f", rows)).unwrap();
        (changed["lib.py"].clone(), changed.get("u.py").cloned(), warnings)
    };
    let (own, user, warnings) = run("X", "from lib import f\n\nf(1, 2)\n");
    assert!(own.contains("\nf(1, X, 2)\n"), "{own}");
    assert!(own.contains("def g(X):\n    f(1, 2)\n"), "shadowed by a parameter: {own}");
    assert!(own.contains("lambda X: f(1, 2)\nk = [f(1, X) for"), "shadowed in a lambda and a comprehension: {own}");
    assert_eq!(user, None);
    assert_eq!(
        warnings.iter().filter(|w| w.contains("needs 'X' from where 'f' is defined")).count(),
        4,
        "{warnings:?}"
    );
    assert!(warnings.iter().any(|w| w.starts_with("u.py:3:")), "{warnings:?}");

    for (default, header, updated) in [
        ("X", "from lib import f, X", true),
        ("X", "from lib import f\nX = 4", false),
        ("json.loads", "import json\nfrom lib import f", true),
        ("json.loads", "from lib import f\nimport missing as json", false),
        ("missing.y", "import missing\nfrom lib import f", true),
        ("missing.y", "import other as missing\nfrom lib import f", false),
        ("thing", "from absent import thing\nfrom lib import f", true),
        ("thing", "from another import thing\nfrom lib import f", false),
        ("len('ab')", "from lib import f", true),
        ("len('ab')", "from lib import f\nlen = 1", false),
        ("[i for i in (1, 2)]", "from lib import f", true),
        ("lambda v: v", "from lib import f", true),
    ] {
        let (_, user, _) = run(default, &format!("{header}\n\nf(1, 2)\n"));
        assert_eq!(user, updated.then(|| format!("{header}\n\nf(1, {default}, 2)\n")), "{default} after {header:?}");
    }
}

#[test]
#[ignore = "needs rope"]
fn a_default_that_names_a_class_attribute_is_not_written_into_calls_outside_the_class() {
    let text = "class C:\n    N = 1\n\n    def m(self, a, b=N):\n        pass\n\n\nC().m(1)\n";
    let warnings = check(
        &[("m.py", text)],
        change("m.py", "def m(", "m(", "m", vec![("self", "", 0), ("a", "", 1), ("b", "", 2)]),
        &[("m.py", &text.replace("b=N", "b"))],
    );
    assert!(warnings[0].contains("needs 'N'"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn calls_of_subclasses_that_inherit_the_constructor_change_with_it() {
    let lib = "from dataclasses import dataclass\nfrom typing import Generic, TypeVar\n\nT = TypeVar('T')\n\n\nclass A(Generic[T]):\n    def __init__(self, a, b):\n        pass\n\n\nclass Plain(A):\n    pass\n\n\nclass Typed(A[int], Generic[T]):\n    pass\n\n\nclass Own(A):\n    def __init__(self, x, y):\n        super().__init__(x, y)\n\n\nclass Below(Own):\n    pass\n\n\nclass Diamond(Plain, Own):\n    pass\n\n\nclass Mixin:\n    def __init__(self, p, q):\n        pass\n\n\nclass First(Mixin, A):\n    pass\n\n\nclass Second(A, Mixin):\n    pass\n\n\n@dataclass\nclass Data(A):\n    x: int\n    y: int\n\n\nPlain(1, 2)\nTyped(1, 2)\nOwn(1, 2)\nBelow(1, 2)\nDiamond(1, 2)\nFirst(1, 2)\nSecond(1, 2)\nData(1, 2)\n";
    let user = "import nowhere\nfrom lib import A as Base\nimport lib\n\n\nclass Far(Base):\n    pass\n\n\nclass Farther(Far):\n    pass\n\n\nclass Unsure(nowhere.Mixin, Base):\n    pass\n\n\nclass Plain:\n    def __init__(self, a, b):\n        pass\n\n\nFar(1, 2)\nFarther(b=2, a=1)\nFarther(1, 2)\nUnsure(1, 2)\nPlain(1, 2)\nlib.Plain(1, 2)\n";
    let rows = vec![("self", "", 0), ("b", "", 2), ("a", "", 1)];
    let mut c = change("lib.py", "def __init__(self, a, b)", "__init__", "__init__", rows);
    c.sites = vec![("lib.py", "Typed(1, 2)", "Typed")];
    let swapped = |text: &str, calls: &[&str]| {
        calls.iter().fold(
            text.replace(
                "self, a, b):\n        pass\n\n\nclass Plain(A)",
                "self, b, a):\n        pass\n\n\nclass Plain(A)",
            ),
            |t, call| t.replace(&format!("\n{call}(1, 2)"), &format!("\n{call}(2, 1)")),
        )
    };
    // `Own.__init__` overrides the constructor but has other names, so it stays
    let warnings = check(
        &[("lib.py", lib), ("u.py", user)],
        c,
        &[
            ("lib.py", &swapped(lib, &["Plain", "Typed", "Second"])),
            ("u.py", &swapped(user, &["Far", "Farther", "lib.Plain"])),
        ],
    );
    assert!(warnings.iter().any(|w| w.starts_with("u.py:14:") && w.contains("'Unsure'")), "{warnings:?}");
}

/// `f(1)` relied on the default in `default`; every caller file is left alone with a warning.
#[track_caller]
fn check_left_alone(lib: &str, users: &[&str], why: &str) {
    for user in users {
        let project =
            Project::new(&[("lib.py", lib), ("p/__init__.py", ""), ("p/conf/__init__.py", ""), ("u.py", user)]);
        let c = change("lib.py", "def f(", "f(", "f", vec![("a", "", 0), ("b", "", 1)]);
        let (changed, warnings) = project.change(&c).unwrap();
        assert_eq!(changed.get("u.py"), None, "{user}");
        assert!(warnings.iter().any(|w| w.starts_with("u.py:") && w.contains(why)), "{user}: {warnings:?}");
    }
}

#[test]
#[ignore = "needs rope"]
fn a_removed_default_is_not_written_where_its_name_is_hidden_or_missing() {
    let why = "from where 'f' is defined";
    check_left_alone(
        "X = 3\n\n\ndef f(a, b=X):\n    pass\n",
        &[
            "from lib import f, X\n\n\ndef g(*, X):\n    f(1)\n",
            "from lib import f, X\n\n\ndef g(X, /):\n    f(1)\n",
            "from lib import f, X\n\n\ndef g(v):\n    match v:\n        case {'k': X}:\n            f(1)\n",
            "from lib import f, X\n\n\nclass K:\n    def k(self, X):\n        return print('''\n''', f(1))\n",
            "from typing import TYPE_CHECKING\nfrom lib import f\n\nif TYPE_CHECKING:\n    from lib import X\nf(1)\n",
        ],
        why,
    );
    check_left_alone("def f(a, b=__name__):\n    pass\n", &["from lib import f\n\nf(1)\n"], why);
    check_left_alone("X = [1]\n\n\ndef f(a, b=[X for X in X]):\n    pass\n", &["from lib import f\n\nf(1)\n"], why);
    // two packages of the same name
    check_left_alone(
        "from conf import x as conf\n\n\ndef f(a, b=conf.X):\n    pass\n",
        &["from p import conf\nfrom lib import f\n\nf(1)\n"],
        why,
    );
    check_left_alone("def f(a, b='x'):\n    pass\n", &["from lib import f\n\nf'{f(1)}'\n"], "inside an f-string");
}

#[test]
#[ignore = "needs rope"]
fn a_removed_default_keeps_its_text_when_parameters_are_renamed() {
    let warnings = check(
        &[
            ("m.py", "timeout = 5\n\n\ndef f(a, timeout=timeout):\n    pass\n\n\nf(1)\n"),
            ("u.py", "from m import f\n\nf(1)\n"),
        ],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("t", "", 1)]),
        &[("m.py", "timeout = 5\n\n\ndef f(a, t):\n    pass\n\n\nf(1, timeout)\n")],
    );
    assert!(warnings.iter().any(|w| w.starts_with("u.py:3:")), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn a_class_attribute_default_is_written_only_where_the_class_body_sees_it() {
    let text = "class C:\n    N = 1\n\n    def m(self, a, b=N):\n        pass\n\n    x = m(0, 1)\n    cb = lambda s: C.m(s, 1)\n";
    let warnings = check(
        &[("m.py", text)],
        change("m.py", "def m(", "m(", "m", vec![("self", "", 0), ("a", "", 1), ("b", "", 2)]),
        &[("m.py", &text.replace("b=N", "b").replace("m(0, 1)", "m(0, 1, N)"))],
    );
    assert!(warnings[0].starts_with("m.py:8:"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn a_removed_mutable_default_warns_that_calls_no_longer_share_it() {
    let warnings = check(
        &[("m.py", "def f(a, b=[]):\n    pass\n\n\nf(1)\nf(2)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("b", "", 1)]),
        &[("m.py", "def f(a, b):\n    pass\n\n\nf(1, [])\nf(2, [])\n")],
    );
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("evaluated once"), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn calls_of_an_override_that_keeps_its_parameters_stay() {
    let text = "class B:\n    def m(self, a, b=1):\n        pass\n\n\nclass C(B):\n    def m(self, a, b=2, c=3):\n        pass\n\n\nB().m(1)\nC().m(1)\n";
    check(
        &[("m.py", text)],
        change("m.py", "def m(self, a, b=1", "m(", "m", vec![("self", "", 0), ("a", "", 1), ("b", "", 2)]),
        &[("m.py", &text.replace("b=1", "b").replace("B().m(1)", "B().m(1, 1)"))],
    );
}

#[test]
#[ignore = "needs rope"]
fn subclasses_with_another_or_an_unclear_constructor_are_left_alone() {
    let base = "from dataclasses import dataclass\nfrom typing import Generic, TypeVar\n\nT = TypeVar('T')\n\n\nclass A(Generic[T]):\n    def __init__(self, a, b):\n        pass\n\n\n";
    let run = |class: &str| {
        let text = format!("{base}{class}\n\n\nH(1, 2)\n");
        let rows = vec![("self", "", 0), ("b", "", 2), ("a", "", 1)];
        let c = change("m.py", "def __init__(self, a, b)", "__init__", "__init__", rows);
        let (changed, warnings) = Project::new(&[("m.py", &text)]).change(&c).unwrap();
        (changed["m.py"].contains("H(2, 1)"), warnings.iter().any(|w| w.contains("constructor of 'H'")))
    };
    let (updated, warned, silent) = ((true, false), (false, true), (false, false));
    for (class, want) in [
        ("class H(Generic[T], A[T]):\n    pass", updated),
        ("@dataclass(init=False)\nclass H(A):\n    x: int = 1", updated),
        ("@dataclass\nclass H(A):\n    x: int = 1", silent),
        ("class H(A):\n    def __new__(cls, a, b):\n        return super().__new__(cls)", warned),
        ("class Protocol:\n    def __init__(self, x, y):\n        pass\n\n\nclass H(Protocol, A):\n    pass", silent),
        ("class H(A):\n    pass\n\n\nclass H(A):\n    def __init__(self, x, y):\n        pass", warned),
    ] {
        assert_eq!(run(class), want, "{class}");
    }
}

#[test]
#[ignore = "needs rope"]
fn imports_from_a_file_with_a_syntax_error_do_not_stop_the_change() {
    let legacy = "print 'x'\n";
    let user = "from legacy import Mixin\nfrom m import E\n\n\nclass F(Mixin, E):\n    pass\n\n\nF(1, 2)\nE(1, 2)\n";
    let m = "class E:\n    def __init__(self, a, b):\n        pass\n";
    let warnings = check(
        &[("legacy.py", legacy), ("m.py", m), ("u.py", user)],
        change("m.py", "def __init__", "__init__", "__init__", vec![("self", "", 0), ("b", "", 2), ("a", "", 1)]),
        &[("m.py", &m.replace("a, b", "b, a")), ("u.py", &user.replace("\nE(1, 2)", "\nE(2, 1)"))],
    );
    assert!(warnings.iter().any(|w| w.contains("constructor of 'F'")), "{warnings:?}");
    let m = "from legacy import X\n\n\ndef f(a, b=X):\n    pass\n";
    let warnings = check(
        &[("legacy.py", legacy), ("m.py", m), ("u.py", "from legacy import X\nfrom m import f\n\nf(1)\n")],
        change("m.py", "def f(", "f(", "f", vec![("a", "", 0), ("b", "", 1)]),
        &[("m.py", &m.replace("b=X", "b"))],
    );
    assert!(warnings.iter().any(|w| w.starts_with("u.py:4:")), "{warnings:?}");
}

#[test]
#[ignore = "needs rope"]
fn renames_the_parameter_in_sphinx_docstring_entries() {
    check(
        &[(
            "m.py",
            "def load(path, limit=10):\n    \"\"\"Loads rows.\n\n    :param path: file to read\n    :type path: str\n    :param limit: how many rows\n    \"\"\"\n    return path\n\n\nload(1)\n",
        )],
        change("m.py", "def load(", "load(", "load", vec![("source", "", 0), ("limit", "10", 1)]),
        &[(
            "m.py",
            "def load(source, limit=10):\n    \"\"\"Loads rows.\n\n    :param source: file to read\n    :type source: str\n    :param limit: how many rows\n    \"\"\"\n    return source\n\n\nload(1)\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn renames_and_removes_epytext_docstring_entries() {
    check(
        &[(
            "m.py",
            "def load(path, limit=10):\n    \"\"\"Loads rows.\n\n    @param path: file to read\n    @type path: str\n    @param limit: how many rows\n    \"\"\"\n    return path\n",
        )],
        change("m.py", "def load(", "load(", "load", vec![("source", "", 0)]),
        &[(
            "m.py",
            "def load(source):\n    \"\"\"Loads rows.\n\n    @param source: file to read\n    @type source: str\n    \"\"\"\n    return source\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn renames_and_removes_google_docstring_entries() {
    check(
        &[(
            "m.py",
            "def load(path, limit=10):\n    \"\"\"Loads rows.\n\n    Args:\n        path: file to read\n            one per line\n        limit: how many rows\n    \"\"\"\n    return path\n",
        )],
        change("m.py", "def load(", "load(", "load", vec![("source", "", 0)]),
        &[(
            "m.py",
            "def load(source):\n    \"\"\"Loads rows.\n\n    Args:\n        source: file to read\n            one per line\n    \"\"\"\n    return source\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn renames_and_removes_numpy_docstring_entries() {
    check(
        &[(
            "m.py",
            "def load(path, limit=10):\n    \"\"\"Loads rows.\n\n    Parameters\n    ----------\n    path : str\n        file to read\n    limit : int\n        how many rows\n    \"\"\"\n    return path\n",
        )],
        change("m.py", "def load(", "load(", "load", vec![("source", "", 0)]),
        &[(
            "m.py",
            "def load(source):\n    \"\"\"Loads rows.\n\n    Parameters\n    ----------\n    source : str\n        file to read\n    \"\"\"\n    return source\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn a_constructor_change_updates_the_class_docstring() {
    check(
        &[(
            "m.py",
            "class C:\n    \"\"\"A reader.\n\n    Args:\n        path: file to read\n    \"\"\"\n\n    def __init__(self, path):\n        \"\"\"Opens it.\"\"\"\n        self.path = path\n",
        )],
        change("m.py", "def __init__", "__init__", "__init__", vec![("self", "", 0), ("source", "", 1)]),
        &[(
            "m.py",
            "class C:\n    \"\"\"A reader.\n\n    Args:\n        source: file to read\n    \"\"\"\n\n    def __init__(self, source):\n        \"\"\"Opens it.\"\"\"\n        self.path = source\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn prose_and_the_entries_of_other_parameters_stay() {
    check(
        &[(
            "m.py",
            "def load(path):\n    \"\"\"Loads rows.\n\n    The path may be relative.\n\n    :param path: file to read\n    :returns: the rows\n    \"\"\"\n    return path\n",
        )],
        change("m.py", "def load(", "load(", "load", vec![]),
        &[(
            "m.py",
            "def load():\n    \"\"\"Loads rows.\n\n    The path may be relative.\n\n    :returns: the rows\n    \"\"\"\n    return path\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn the_docstrings_of_overrides_follow_the_change() {
    check(
        &[(
            "m.py",
            "class A:\n    def f(self, path):\n        \"\"\"Loads.\n\n        :param path: file to read\n        \"\"\"\n\n\nclass B(A):\n    def f(self, path):\n        \"\"\"Loads.\n\n        :param path: file to read\n        \"\"\"\n",
        )],
        change("m.py", "def f(", "f(", "f", vec![("self", "", 0), ("source", "", 1)]),
        &[(
            "m.py",
            "class A:\n    def f(self, source):\n        \"\"\"Loads.\n\n        :param source: file to read\n        \"\"\"\n\n\nclass B(A):\n    def f(self, source):\n        \"\"\"Loads.\n\n        :param source: file to read\n        \"\"\"\n",
        )],
    );
}

#[test]
#[ignore = "needs rope"]
fn descriptions_and_other_sections_are_not_parameter_entries() {
    check(
        &[(
            "m.py",
            "def load(path, limit, *rest):\n    \"\"\"Loads rows.\n\n    Args:\n        path (str): file to read\n            limit: is not this\n\n            path: neither\n        limit: how many rows\n            path: goes too\n        *rest: the others\n\n    Returns:\n        path: what was read\n    \"\"\"\n\n\ndef save(path, limit):\n    \"\"\"Saves rows.\n\n    Parameters\n    ----------\n    path : str\n        path: file to write\n    limit\n        how many rows\n\n        path: goes too\n\n    Returns\n    -------\n    path : str\n        what was written\n    \"\"\"\n",
        )],
        change("m.py", "def load(", "load(", "load", vec![("source", "", 0), ("*more", "", 2)]),
        &[(
            "m.py",
            "def load(source, *more):\n    \"\"\"Loads rows.\n\n    Args:\n        source (str): file to read\n            limit: is not this\n\n            path: neither\n        *more: the others\n\n    Returns:\n        path: what was read\n    \"\"\"\n\n\ndef save(path, limit):\n    \"\"\"Saves rows.\n\n    Parameters\n    ----------\n    path : str\n        path: file to write\n    limit\n        how many rows\n\n        path: goes too\n\n    Returns\n    -------\n    path : str\n        what was written\n    \"\"\"\n",
        )],
    );
    check(
        &[(
            "m.py",
            "def save(path, limit):\n    \"\"\"Saves rows.\n\n    Parameters\n    ----------\n    path : str\n        path: file to write\n    limit\n        how many rows\n\n        path: goes too\n\n    Returns\n    -------\n    path : str\n        what was written\n    \"\"\"\n",
        )],
        change("m.py", "def save(", "save(", "save", vec![("target", "", 0)]),
        &[(
            "m.py",
            "def save(target):\n    \"\"\"Saves rows.\n\n    Parameters\n    ----------\n    target : str\n        path: file to write\n\n    Returns\n    -------\n    path : str\n        what was written\n    \"\"\"\n",
        )],
    );
}
