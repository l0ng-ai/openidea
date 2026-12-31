//! Sources mark the names the language server's rename replaces with `‹name›`, and the
//! caret with `|` right after the opening mark.

use super::*;

/// The source after renaming the marked names to `label`, and whether that is certain.
fn renamed(language: &str, marked: &str) -> (String, bool) {
    let mut src = String::new();
    let (mut bytes, mut origin) = (Vec::new(), None);
    for c in marked.chars() {
        match c {
            '‹' => bytes.push((src.len(), 0)),
            '›' => bytes.last_mut().unwrap().1 = src.len(),
            '|' => origin = Some(src.len()),
            c => src.push(c),
        }
    }
    let ranges: Vec<Range> = bytes.iter().map(|&(a, b)| Range::new(pos_of(&src, a), pos_of(&src, b))).collect();
    let l = lang(language);
    let split = service()
        .split_shorthands(&Snapshot::text(&l, &src), &ranges, origin.map(|b| pos_of(&src, b)), &none())
        .expect("split");
    let mut out = src.clone();
    for (&(a, b), edit) in bytes.iter().zip(&split.edits).rev() {
        let old = &src[a..b];
        let new = match edit {
            ShorthandEdit::Whole => "label".to_owned(),
            ShorthandEdit::Property => format!("label: {old}"),
            ShorthandEdit::Variable => format!("{old}: label"),
            ShorthandEdit::Keep => old.to_owned(),
        };
        out.replace_range(a..b, &new);
    }
    (out, split.certain)
}

#[track_caller]
fn assert_renamed(marked: &str, expected: &str) {
    for language in ["typescript", "typescriptreact", "javascript"] {
        // Type annotations are TypeScript only.
        if language == "javascript" && (marked.contains(": string") || marked.contains(": Props")) {
            continue;
        }
        assert_eq!(renamed(language, marked), (expected.to_owned(), true), "{language}");
    }
}

/// The server's edit is kept as it is and reported as uncertain.
#[track_caller]
fn assert_uncertain(language: &str, marked: &str) {
    let whole = marked.split('‹').map(|p| p.split_once('›').map_or(p.to_owned(), |(_, r)| format!("label{r}")));
    assert_eq!(renamed(language, marked), (whole.collect(), false), "{language}");
}

#[test]
fn a_renamed_property_keeps_the_variable() {
    assert_renamed(
        "interface Props { ‹|title›: string }
function show(props: Props) {
  const { ‹title› = '' } = props;
  return { title };
}",
        "interface Props { label: string }
function show(props: Props) {
  const { label: title = '' } = props;
  return { title };
}",
    );
    // From another file. tsserver renames the uses of the destructured variable too.
    assert_renamed(
        "const f = ({ ‹title›, other }) => { use(‹title›); { const title = 1; use(title); } return { ‹title› }; };",
        "const f = ({ label: title, other }) => { use(title); { const title = 1; use(title); } return { label: title }; };",
    );
    assert_renamed(
        "function f(p) { const { a: { ‹title› }, b: [{ ‹title›: t }] } = p; return ‹title› + t; }",
        "function f(p) { const { a: { label: title }, b: [{ label: t }] } = p; return title + t; }",
    );
    assert_renamed(
        "let title = ''; ({ ‹title› } = p); for (const { ‹title› } of ps) use(‹title›); const q = { ‹title› };",
        "let title = ''; ({ label: title } = p); for (const { label: title } of ps) use(title); const q = { label: title };",
    );
}

#[test]
fn shorthands_among_comments_and_lines() {
    assert_renamed(
        "const f = ({
  a, // first
  ‹title›, // second
}) => 1;
const g = ({ /* only */ ‹title› /* one */ }) => ‹title›;",
        "const f = ({
  a, // first
  label: title, // second
}) => 1;
const g = ({ /* only */ label: title /* one */ }) => title;",
    );
}

#[test]
fn a_renamed_variable_keeps_the_property() {
    assert_renamed(
        "function login(‹|username›: string) { return JSON.stringify({ ‹username› }); }",
        "function login(label: string) { return JSON.stringify({ username: label }); }",
    );
    for declaration in [
        "import { ‹title› } from './a';",
        "import ‹title› from './a';",
        "import * as ‹title› from './a';",
        "export function ‹title›() {}",
        "export class ‹title› {}",
        "export const ‹title› = 1;",
        "const [‹title›] = p;",
        "const { a: ‹title› } = p;",
        "const { ...‹title› } = p;",
    ] {
        let after = declaration.replace("‹title›", "label");
        assert_renamed(
            &format!("{declaration}\nconst f = () => ({{ ‹title›, other }});"),
            &format!("{after}\nconst f = () => ({{ title: label, other }});"),
        );
    }
    assert_renamed(
        "function f(a) { if (a) { var ‹title› = 1; } ({ ‹|title› } = a); return { ‹title› }; }",
        "function f(a) { if (a) { var label = 1; } ({ title: label } = a); return { title: label }; }",
    );
    // A property of the same name in an inner scope's variable is another symbol.
    assert_renamed(
        "const ‹title› = 1; use({ ‹title› }); function g(title) { return { title }; }",
        "const label = 1; use({ title: label }); function g(title) { return { title }; }",
    );
}

#[test]
fn an_import_alias_is_not_the_imported_variable() {
    assert_renamed(
        "import { ‹title› as t } from './a'; const title = 1; use({ t, title });",
        "import { label as t } from './a'; const title = 1; use({ t, title });",
    );
}

#[test]
fn a_destructured_variable_is_renamed_with_its_property() {
    assert_renamed(
        "const f = ({ ‹|title› }: Props) => use(‹title›); const g = ({ ‹title› }: Props) => use(‹title›);",
        "const f = ({ label }: Props) => use(label); const g = ({ label: title }: Props) => use(title);",
    );
    // Importers of an exported one follow it.
    assert_renamed("export const { ‹title› } = p; use(‹title›);", "export const { label } = p; use(label);");
    // `return { title }` may be the renamed property or another one.
    assert_uncertain("typescript", "function f(p) { const { ‹|title› } = p; use(‹title›); return { ‹title› }; }");
}

#[test]
fn unclear_code_keeps_the_servers_edit() {
    assert_uncertain("typescript", "use({ ‹title› });");
    assert_uncertain("typescript", "const ‹title› = 1; use({ ‹title› }); function f( { title");
    // The grammar rejects this valid code, away from the name.
    assert_eq!(
        renamed("typescript", "const ‹title› = 1; use<typeof import(\"./a\")>(); use({ ‹title› });"),
        ("const label = 1; use<typeof import(\"./a\")>(); use({ title: label });".to_owned(), true)
    );
    // Nothing to split: broken code elsewhere does not matter.
    assert_eq!(
        renamed("typescript", "const ‹title› = 1; use(‹title›); function ("),
        ("const label = 1; use(label); function (".to_owned(), true)
    );
}

#[test]
fn vue_scripts() {
    assert_eq!(
        renamed(
            "vue",
            "<script setup lang=\"ts\">
const ‹|title› = ref('');
const save = (p: Props) => { const { title } = p; return post({ ‹title›: title }, { title }); };
post({ ‹title› });
</script>
<template><p>{{ ‹title› }}</p></template>"
        ),
        (
            "<script setup lang=\"ts\">
const label = ref('');
const save = (p: Props) => { const { title } = p; return post({ label: title }, { title }); };
post({ title: label });
</script>
<template><p>{{ label }}</p></template>"
                .to_owned(),
            true
        )
    );
    // The template uses the destructured variable, and its uses can't be told apart there.
    let props =
        "<script setup>\nconst { ‹title› } = defineProps(['a']);\n</script>\n<template>{{ ‹title› }}</template>";
    let (text, certain) = renamed("vue", props);
    assert_eq!((text.matches("label").count(), text.contains("title"), certain), (2, false, true));
}

#[test]
fn other_languages_are_left_alone() {
    let l = lang("python");
    let split = service().split_shorthands(&Snapshot::text(&l, "x = 1"), &[], None, &none());
    assert!(split.is_ok_and(|s| s.certain && s.edits.is_empty()));
    let set = "x = {title}";
    let split = service().split_shorthands(&Snapshot::text(&l, set), &[occ(set, "title", 1)], None, &none());
    assert_eq!(split, Err(StructureError::Unsupported));
}
