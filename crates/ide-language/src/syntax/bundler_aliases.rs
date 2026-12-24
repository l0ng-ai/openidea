//! Path aliases of a Vite, Rollup (`@rollup/plugin-alias`) or esbuild configuration, and the Sass a
//! bundler puts before every stylesheet, read without running it.

use super::parse;
use std::path::{Component, Path, PathBuf};
use tree_sitter::{Language, Node};

/// `[alias, target]` pairs of the bundler configuration `text` in `dir`: every `alias`
/// property (Vite's `resolve.alias`, esbuild's `alias`) and, when the file uses
/// `@rollup/plugin-alias`, its `entries`. Both object (`{ '@': … }`) and array
/// (`[{ find, replacement }]`) forms. Targets are string literals, `path.resolve` /
/// `path.join` of `__dirname`, `process.cwd()` and literals, or
/// `fileURLToPath(new URL(…, import.meta.url))`, with `dir` as the configuration's
/// directory and working directory; relative literals stay relative. A `const` of the file stands
/// for its value. Aliases computed any other way (functions, regular expressions) are skipped.
pub fn bundler_aliases(text: &str, dir: &Path) -> Vec<(String, String)> {
    let language = Language::new(tree_sitter_typescript::LANGUAGE_TYPESCRIPT);
    let Some(tree) = parse(&language, text, None) else { return Vec::new() };
    let rollup = text.contains("@rollup/plugin-alias");
    let cx = Cx { src: text, root: tree.root_node(), dir, cwd: dir, file: None, read: &|_| None, depth: 0 };
    let mut out = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if node.kind() == "pair"
            && let (Some(key), Some(value)) = (node.child_by_field_name("key"), node.child_by_field_name("value"))
            && match cx.name(key) {
                Some("alias") => true,
                Some("entries") => rollup,
                _ => false,
            }
        {
            cx.collect(value, &mut out);
        }
        stack.extend(node.named_children(&mut node.walk()));
    }
    out
}

/// The `additionalData` strings of the bundler configuration `text` at `file`, in order. They are
/// evaluated as [`bundler_aliases`] does its targets, also through the `const`s that relative
/// imports bring in; `read` returns a file's text. Data computed by a function is skipped.
pub fn bundler_additional_data(text: &str, file: &Path, read: &dyn Fn(&Path) -> Option<String>) -> Vec<String> {
    let language = Language::new(tree_sitter_typescript::LANGUAGE_TYPESCRIPT);
    let Some(tree) = parse(&language, text, None) else { return Vec::new() };
    let dir = file.parent().unwrap_or(Path::new(""));
    let cx = Cx { src: text, root: tree.root_node(), dir, cwd: dir, file: Some(file), read, depth: 0 };
    let mut out = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if node.kind() == "pair"
            && node.child_by_field_name("key").and_then(|key| cx.name(key)) == Some("additionalData")
            && let Some(data) = node.child_by_field_name("value").and_then(|value| cx.eval(value))
        {
            out.push(data);
        }
        let children: Vec<Node> = node.named_children(&mut node.walk()).collect();
        stack.extend(children.into_iter().rev());
    }
    out
}

/// Constants followed from one to the next at most, which also ends a cycle.
const MAX_DEPTH: usize = 16;

#[derive(Clone, Copy)]
struct Cx<'a> {
    src: &'a str,
    root: Node<'a>,
    /// The folder of the file, `__dirname` in it.
    dir: &'a Path,
    /// The working directory: the configuration's folder, also in a file it imports.
    cwd: &'a Path,
    file: Option<&'a Path>,
    read: &'a dyn Fn(&Path) -> Option<String>,
    depth: usize,
}

impl Cx<'_> {
    fn text(&self, n: Node) -> &str {
        n.utf8_text(self.src.as_bytes()).unwrap_or("")
    }

    /// A non-computed property key's name.
    fn name(&self, key: Node) -> Option<&str> {
        match key.kind() {
            "property_identifier" => Some(self.text(key)),
            "string" => self.literal(key),
            _ => None,
        }
    }

    /// The value of a string literal without escapes.
    fn literal(&self, s: Node) -> Option<&str> {
        match s.named_children(&mut s.walk()).collect::<Vec<_>>()[..] {
            [] => Some(""),
            [f] if f.kind() == "string_fragment" => Some(self.text(f)),
            _ => None,
        }
    }

    fn collect(&self, value: Node, out: &mut Vec<(String, String)>) {
        let value = unwrap(value);
        match value.kind() {
            "object" => {
                for pair in value.named_children(&mut value.walk()).filter(|n| n.kind() == "pair") {
                    let name = pair.child_by_field_name("key").and_then(|k| self.name(k));
                    let target = pair.child_by_field_name("value").and_then(|v| self.eval(v));
                    if let (Some(name), Some(target)) = (name, target) {
                        out.push((name.to_owned(), target));
                    }
                }
            }
            "array" => {
                for entry in value.named_children(&mut value.walk()).map(unwrap).filter(|n| n.kind() == "object") {
                    let field = |field: &str| {
                        entry.named_children(&mut entry.walk()).find_map(|p| {
                            let key = p.child_by_field_name("key").filter(|_| p.kind() == "pair")?;
                            (self.name(key) == Some(field)).then(|| p.child_by_field_name("value")).flatten()
                        })
                    };
                    let name = field("find").filter(|f| f.kind() == "string").and_then(|f| self.literal(f));
                    let target = field("replacement").and_then(|r| self.eval(r));
                    if let (Some(name), Some(target)) = (name, target) {
                        out.push((name.to_owned(), target));
                    }
                }
            }
            _ => {}
        }
    }

    /// The path `n` statically evaluates to.
    fn eval(&self, n: Node) -> Option<String> {
        let n = unwrap(n);
        match n.kind() {
            "string" | "template_string" => {
                let mut s = String::new();
                for part in n.named_children(&mut n.walk()) {
                    match part.kind() {
                        "string_fragment" => s.push_str(self.text(part)),
                        "escape_sequence" => s.push_str(unescape(self.text(part))?),
                        // A path in a string of Sass or a glob has `/` on every platform.
                        "template_substitution" => {
                            s.push_str(&self.eval(part.named_child(0)?)?.replace('\\', "/"));
                        }
                        _ => return None,
                    }
                }
                Some(s)
            }
            "binary_expression" if n.child_by_field_name("operator").is_some_and(|o| self.text(o) == "+") => {
                let (left, right) = (n.child_by_field_name("left")?, n.child_by_field_name("right")?);
                Some(self.eval(left)? + &self.eval(right)?)
            }
            "identifier" => match self.text(n) {
                "__dirname" => Some(self.dir_string()),
                "__filename" => self.file_string(),
                name => self.constant(name),
            },
            "call_expression" => {
                let callee = n.child_by_field_name("function")?;
                let args = n.child_by_field_name("arguments")?;
                let args: Vec<Node> = args.named_children(&mut args.walk()).collect();
                match self.callee_name(callee)? {
                    "resolve" => {
                        let mut path = self.cwd.to_path_buf();
                        for arg in args {
                            path.push(self.eval(arg)?);
                        }
                        Some(normalize(&path))
                    }
                    "join" => {
                        let parts: Option<Vec<String>> = args.into_iter().map(|a| self.eval(a)).collect();
                        Some(normalize(Path::new(&parts?.join("/"))))
                    }
                    "dirname" if args.len() == 1 => {
                        Some(Path::new(&self.eval(args[0])?).parent()?.to_string_lossy().into_owned())
                    }
                    "fileURLToPath" if args.len() == 1 && self.text(args[0]) == "import.meta.url" => self.file_string(),
                    "fileURLToPath" if args.len() == 1 => self.file_url(args[0]),
                    "cwd" if args.is_empty() && self.text(callee) == "process.cwd" => {
                        Some(self.cwd.to_string_lossy().into_owned())
                    }
                    _ => None,
                }
            }
            "member_expression" if self.text(n) == "import.meta.dirname" => Some(self.dir_string()),
            "member_expression" if self.text(n) == "import.meta.filename" => self.file_string(),
            // `new URL('./src', import.meta.url).pathname`
            "member_expression" if n.child_by_field_name("property").is_some_and(|p| self.text(p) == "pathname") => {
                self.file_url(n.child_by_field_name("object")?)
            }
            _ => None,
        }
    }

    /// The value of the file's own `const name`, or of the one a relative import binds to `name`.
    fn constant(&self, name: &str) -> Option<String> {
        if self.depth >= MAX_DEPTH {
            return None;
        }
        let cx = Cx { depth: self.depth + 1, ..*self };
        for statement in self.root.named_children(&mut self.root.walk()) {
            let declaration = match statement.kind() {
                "export_statement" => statement.child_by_field_name("declaration"),
                _ => Some(statement),
            };
            if let Some(value) = declaration.and_then(|d| self.declared(d, name)) {
                return cx.eval(value);
            }
            if statement.kind() == "import_statement"
                && let Some(imported) = self.imported(statement, name)
            {
                let spec = statement.child_by_field_name("source").and_then(|s| self.literal(s))?;
                return cx.constant_of(spec, imported);
            }
        }
        None
    }

    /// The initializer of `const name = …` in `declaration`.
    fn declared<'n>(&self, declaration: Node<'n>, name: &str) -> Option<Node<'n>> {
        if declaration.kind() != "lexical_declaration"
            || declaration.child_by_field_name("kind").map(|k| self.text(k)) != Some("const")
        {
            return None;
        }
        declaration
            .named_children(&mut declaration.walk())
            .find(|d| d.child_by_field_name("name").is_some_and(|n| self.text(n) == name))?
            .child_by_field_name("value")
    }

    /// The exported name that `import { exported as name }` binds to `name`.
    fn imported(&self, import: Node, name: &str) -> Option<&str> {
        let mut stack = vec![import];
        while let Some(node) = stack.pop() {
            if node.kind() == "import_specifier" {
                let exported = node.child_by_field_name("name")?;
                if self.text(node.child_by_field_name("alias").unwrap_or(exported)) == name {
                    return Some(self.text(exported));
                }
                continue;
            }
            stack.extend(node.named_children(&mut node.walk()));
        }
        None
    }

    /// The `const name` of the file the relative import `spec` names.
    fn constant_of(&self, spec: &str, name: &str) -> Option<String> {
        if !spec.starts_with('.') {
            return None;
        }
        let base = PathBuf::from(normalize(&self.dir.join(spec)));
        let with = |suffix: &str| PathBuf::from(format!("{}{suffix}", base.display()));
        let mut files = vec![base.clone()];
        files.extend(["ts", "js", "mts", "mjs", "cts", "cjs"].map(|ext| with(&format!(".{ext}"))));
        files.extend(["ts", "js"].map(|ext| base.join(format!("index.{ext}"))));
        // TypeScript sources import `./paths.js` for `paths.ts`.
        if base.extension().is_some_and(|ext| ext == "js") {
            files.push(base.with_extension("ts"));
        }
        let (file, text) = files.into_iter().find_map(|file| Some(((self.read)(&file)?, file)).map(|(t, f)| (f, t)))?;
        let tree = parse(&Language::new(tree_sitter_typescript::LANGUAGE_TYPESCRIPT), &text, None)?;
        let dir = file.parent()?;
        Cx { src: &text, root: tree.root_node(), dir, file: Some(&file), ..*self }.constant(name)
    }

    /// `path.resolve` / `resolve` / `path.posix.join` / … → `resolve`.
    fn callee_name(&self, callee: Node) -> Option<&str> {
        match callee.kind() {
            "identifier" => Some(self.text(callee)),
            "member_expression" => callee.child_by_field_name("property").map(|p| self.text(p)),
            _ => None,
        }
    }

    /// `new URL('./src', import.meta.url)` → `<dir>/src`.
    fn file_url(&self, n: Node) -> Option<String> {
        let n = unwrap(n);
        if n.kind() != "new_expression" || n.child_by_field_name("constructor").map(|c| self.text(c)) != Some("URL") {
            return None;
        }
        let args = n.child_by_field_name("arguments")?;
        let [spec, base] = args.named_children(&mut args.walk()).collect::<Vec<_>>()[..] else { return None };
        if self.text(base) != "import.meta.url" {
            return None;
        }
        let spec = self.eval(spec)?;
        Some(normalize(&self.dir.join(spec.trim_start_matches('/'))))
    }

    fn file_string(&self) -> Option<String> {
        self.file.map(|file| file.to_string_lossy().into_owned())
    }

    fn dir_string(&self) -> String {
        self.dir.to_string_lossy().into_owned()
    }
}

/// The character an escape sequence stands for; `None` for a numeric one.
fn unescape(sequence: &str) -> Option<&str> {
    match sequence.strip_prefix('\\')? {
        "n" => Some("\n"),
        "t" => Some("\t"),
        "r" => Some("\r"),
        "\n" | "\r\n" => Some(""),
        c if c.starts_with(|c: char| c.is_ascii_alphanumeric()) => None,
        c => Some(c),
    }
}

/// Through `( … )`, `… as T`, `… satisfies T`.
fn unwrap(n: Node) -> Node {
    match n.kind() {
        "parenthesized_expression" | "as_expression" | "satisfies_expression" | "non_null_expression" => {
            n.named_child(0).map_or(n, unwrap)
        }
        _ => n,
    }
}

/// Lexical `.` / `..` removal, like Node's `path.resolve`.
fn normalize(path: &Path) -> String {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !out.has_root() {
                    out.push("..");
                }
            }
            c => out.push(c),
        }
    }
    out.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// With `/` separators, so that the expectations hold on Windows too.
    fn aliases(text: &str) -> Vec<(String, String)> {
        bundler_aliases(text, Path::new("/p")).into_iter().map(|(a, t)| (a, t.replace('\\', "/"))).collect()
    }

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(a, b)| ((*a).to_owned(), (*b).to_owned())).collect()
    }

    #[test]
    fn reads_vite_object_aliases() {
        let text = r#"import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      comps: path.resolve(__dirname, './src/components'),
      '~lib': fileURLToPath(new URL('./lib', import.meta.url)),
      up: path.join(__dirname, '..', 'shared'),
      root: '/src',
      tpl: `${__dirname}/tpl`,
      cwd: path.resolve(process.cwd(), 'app'),
      vue: 'vue/dist/vue.esm-bundler.js',
      dynamic: someDir,
      [computed]: path.resolve(__dirname, 'x'),
    },
  },
});"#;
        assert_eq!(
            aliases(text),
            pairs(&[
                ("@", "/p/src"),
                ("comps", "/p/src/components"),
                ("~lib", "/p/lib"),
                ("up", "/shared"),
                ("root", "/src"),
                ("tpl", "/p/tpl"),
                ("cwd", "/p/app"),
                ("vue", "vue/dist/vue.esm-bundler.js"),
            ])
        );
    }

    #[test]
    fn reads_array_aliases_and_rollup_entries() {
        let vite = r#"export default {
  resolve: { alias: [
    { find: '@', replacement: resolve(__dirname, 'src') },
    { find: /^~(.*)$/, replacement: '$1' },
    { find: 'x', replacement: compute() },
  ] },
};"#;
        assert_eq!(aliases(vite), pairs(&[("@", "/p/src")]));
        let rollup = r#"import alias from '@rollup/plugin-alias';
export default { plugins: [alias({ entries: [{ find: 'utils', replacement: './src/utils' }] })] };"#;
        assert_eq!(aliases(rollup), pairs(&[("utils", "./src/utils")]));
        // `entries` means nothing without the alias plugin.
        assert!(aliases("export default { entries: { a: './a' } };").is_empty());
        let esbuild = r#"require('esbuild').build({ entryPoints: ['a.js'], alias: { '@': './src' } });"#;
        assert_eq!(aliases(esbuild), pairs(&[("@", "./src")]));
    }

    #[test]
    fn dynamic_configurations_yield_nothing() {
        assert!(
            aliases("export default defineConfig(({ mode }) => ({ resolve: { alias: makeAliases(mode) } }));")
                .is_empty()
        );
        assert!(aliases("this is not { javascript").is_empty());
        assert!(aliases("").is_empty());
    }

    #[test]
    fn constants_of_the_file_stand_for_their_values() {
        let text = "const src = path.resolve(__dirname, 'src');\nconst a = b, b = a;\nlet x = '/x';\n\
            export default { resolve: { alias: { '@': src, lib: `${src}/lib`, up: src + '/up', a, loop: a, x: x } } };";
        assert_eq!(aliases(text), pairs(&[("@", "/p/src"), ("lib", "/p/src/lib"), ("up", "/p/src/up")]));
    }

    #[test]
    fn additional_data_is_evaluated_through_imported_constants() {
        let paths = "import path from 'path';\nimport { fileURLToPath } from 'node:url';\n\
            export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');\n\
            const ASSETS = path.resolve(ROOT, 'assets');\n\
            export const MAIN = path.resolve(ASSETS, 'scss/main.scss');";
        let read =
            |file: &Path| (file.to_string_lossy().replace('\\', "/") == "/p/vite/paths.ts").then(|| paths.to_owned());
        let data = |import: &str, value: &str| {
            let text = format!("{import}\nexport default {{ scss: {{ additionalData: {value} }} }};");
            bundler_additional_data(&text, Path::new("/p/vite.config.js"), &read)
        };
        let main = ["@use \"/p/assets/scss/main.scss\" as *;"];
        assert_eq!(data("import { MAIN } from './vite/paths'", "`@use \"${MAIN}\" as *;`"), main);
        assert_eq!(data("import { MAIN as M } from './vite/paths.js'", "`@use \"${M}\" as *;`"), main);
        assert_eq!(data("", r#"'@use \"a\";\n@use "b";'"#), ["@use \"a\";\n@use \"b\";"]);
        assert!(data("import { MAIN } from 'paths'", "`@use \"${MAIN}\";`").is_empty(), "a package");
        assert!(data("import { OTHER } from './vite/paths'", "`@use \"${OTHER}\";`").is_empty());
        assert!(data("", "(source) => `@use \"a\"; ${source}`").is_empty(), "a function");
    }
}
