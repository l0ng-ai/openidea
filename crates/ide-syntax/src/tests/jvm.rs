use super::*;
use crate::{JvmPresentation, JvmTypeKind::*, jvm_type_header};

fn presentation(language: &str, text: &str) -> JvmPresentation {
    service().jvm_presentation(&Snapshot::text(&lang(language), text), "Foo", &none()).unwrap()
}

#[test]
fn superclass_names_come_from_the_selected_type_and_its_imports() {
    for (language, source, expected) in [
        ("java", "package a; class Other {} class Foo extends @Mark Base {}", "a.Base"),
        ("java", "package a; import b.Base; class Foo extends Base {}", "b.Base"),
        ("kotlin", "package a\nimport b.Base as Parent\nclass Foo : Parent()", "b.Base"),
        ("kotlin", "class Foo : Runnable, a.b.Base()", "a.b.Base"),
        ("kotlin", "class Foo : a.b.Base()", "a.b.Base"),
    ] {
        let (_, names) = service().jvm_declaration(&Snapshot::text(&lang(language), source), "Foo", &none()).unwrap();
        assert_eq!(names.qualified_base().as_deref(), Some(expected), "{source}");
    }
}

#[test]
fn jvm_declaration_kinds() {
    for (language, source, kind) in [
        ("java", "public class Foo {}", Class),
        ("java", "abstract class Foo {}", AbstractClass),
        ("java", "interface Foo {}", Interface),
        ("java", "enum Foo { A }", Enum),
        ("java", "record Foo(int x) {}", Record),
        ("java", "@interface Foo {}", Annotation),
        ("java", "class Foo extends java.lang.RuntimeException {}", Exception),
        ("java", "class Foo extends vendor.UnknownException {}", Class),
        ("java", "class Foo extends MissingError {}", Class),
        ("java", "import java.io.IOException; class Foo extends IOException {}", Exception),
        ("java", "class Foo extends Box<RuntimeException> {}", Class),
        ("kotlin", "class Foo", Class),
        ("kotlin", "abstract class Foo", AbstractClass),
        ("kotlin", "interface Foo", Interface),
        ("kotlin", "enum class Foo { A }", Enum),
        ("kotlin", "annotation class Foo", Annotation),
        ("kotlin", "class Foo : RuntimeException()", Exception),
        ("kotlin", "abstract class Foo : RuntimeException()", AbstractClass),
        ("kotlin", "object Foo {}", Object),
        ("kotlin", "data class Foo(val x: Int)", Class),
    ] {
        assert_eq!(presentation(language, source).kind, Some(kind), "{language}: {source}");
    }
}

#[test]
fn boot_annotations_are_on_the_primary_type_only() {
    for language in ["java", "kotlin"] {
        for annotation in ["@SpringBootApplication", "@org.springframework.boot.autoconfigure.SpringBootApplication"] {
            assert!(presentation(language, &format!("{annotation} class Foo {{}}")).spring_boot);
        }
        for source in [
            "// @SpringBootApplication\nclass Foo {}",
            "/* @SpringBootApplication */ class Foo {}",
            "@Service class Foo {}",
            "@Controller class Foo {}",
            "@Wrapper(\"@SpringBootApplication\") class Foo {}",
            "class Outer { @SpringBootApplication class Nested {} } class Foo {}",
        ] {
            assert!(!presentation(language, source).spring_boot, "{source}");
        }
    }
    assert!(!presentation("java", "class Foo { String s = \"@SpringBootApplication\"; }").spring_boot);
    assert!(!presentation("kotlin", "class Foo { val s = \"@SpringBootApplication\" }").spring_boot);
    assert!(!presentation("java", "class Foo { @SpringBootApplication void method() {} }").spring_boot);
    assert!(!presentation("java", "@Wrapper(@SpringBootApplication) class Foo {}").spring_boot);
    assert_eq!(presentation("java", "class Foo extends Box<RuntimeException> {}").kind, Some(Class));
    assert_eq!(presentation("kotlin", "class Foo : Box<RuntimeException>()").kind, Some(Class));
    assert_eq!(presentation("java", "// no type\n"), JvmPresentation::default());
    assert_eq!(presentation("kotlin", "val text = \"class Foo\""), JvmPresentation::default());
    assert_eq!(presentation("java", "interface Other {} class Foo {} ").kind, Some(Class));
}

#[test]
fn runnable_methods() {
    assert!(presentation("java", "class Foo { public static void main(String[] args) {} }").runnable);
    assert!(presentation("java", "class Foo { public static void main(String... args) {} }").runnable);
    assert!(!presentation("java", "class Foo { void main() {} }").runnable);
    assert!(!presentation("java", "class Foo { class Nested { public static void main(String[] a) {} } }").runnable);
    assert!(!presentation("java", "class Foo { String s = \"public static void main(String[] args) {}\"; }").runnable);
    assert!(
        presentation(
            "kotlin",
            "class Foo {
 companion object {
 @JvmStatic
 fun main(args: Array<String>) {}
 }
 }"
        )
        .runnable
    );
}

#[test]
fn a_cut_off_file_is_classified_by_its_type_header() {
    for (source, header) in [
        (
            "package a.record;\n/* class { */\n@Ann({\"}\"}) // interface {\npublic class Foo implements IFoo {\n  void m() {",
            "package a.record;\n/* class { */\n@Ann({\"}\"}) // interface {\npublic class Foo implements IFoo {",
        ),
        ("@interface Foo { String value() default \"{\";", "@interface Foo {"),
        (
            "class Foo(val a: Map<String, () -> Unit> = mapOf()) : Base() {\n  fun f() {",
            "class Foo(val a: Map<String, () -> Unit> = mapOf()) : Base() {",
        ),
        (
            "record Foo(int x) implements Comparable<Foo> {\n  static String S = \"\"\"\n {",
            "record Foo(int x) implements Comparable<Foo> {",
        ),
    ] {
        assert_eq!(jvm_type_header(source), Some(header), "{source}");
    }
    assert_eq!(jvm_type_header("package a;\nimport b.C;\n/* unterminated class {"), None);

    let cut = "@Service\npublic abstract class Foo extends Base {\n  void m() {\n    /*\n     * doc";
    // The cut-off text doesn't parse as a declaration, but the header fallback
    // classifies it directly.
    assert_eq!(presentation("java", cut).kind, Some(AbstractClass));
    let closed = format!("{}}}", jvm_type_header(cut).unwrap());
    assert_eq!(presentation("java", &closed).kind, Some(AbstractClass));
}

#[test]
fn a_parse_error_keeps_the_declared_kind() {
    // Error recovery can swallow the whole declaration into a top-level ERROR node
    // (Kotlin 2.2 `$$"…"` that the grammar doesn't support yet, or a string that is
    // still being typed); the file still declares its type, so icons and markers stay.
    for (language, source, kind) in [
        (
            "kotlin",
            "@Service\nclass Foo {\n    @Value($$\"${demo.kafka.topic}\")\n    private lateinit var topic: String\n}\n",
            Class,
        ),
        ("kotlin", "class Foo {\n    val x = \"unclosed\n    val y = 1\n}\n", Class),
        ("kotlin", "interface Foo {\n    val s = $$\"${demo.kafka.topic}\"\n}\n", Interface),
        ("kotlin", "abstract class Foo {\n    val s = $$\"${demo.kafka.topic}\"\n}\n", AbstractClass),
        ("kotlin", "object Foo {\n    val s = $$\"${demo.kafka.topic}\"\n}\n", Object),
    ] {
        assert_eq!(presentation(language, source).kind, Some(kind), "{language}: {source}");
    }
    // Markers derived from the declaration survive too.
    assert!(presentation(
        "kotlin",
        "@Deprecated(\"x\")\nclass Foo {\n    @Value($$\"${demo.kafka.topic}\")\n    private lateinit var topic: String\n}\n"
    )
    .deprecated);
    assert!(presentation(
        "kotlin",
        "@SpringBootApplication\nclass Foo {\n    @Value($$\"${demo.kafka.topic}\")\n    private lateinit var topic: String\n}\n"
    )
    .spring_boot);
    // A broken file that declares no type stays unclassified.
    assert_eq!(presentation("kotlin", "val s = $$\"${demo.kafka.topic}\"\n"), JvmPresentation::default());
}

#[test]
fn deprecated_primary_types() {
    for (language, source) in [
        ("java", "@Deprecated public class Foo {}"),
        ("java", "@java.lang.Deprecated(since = \"2\") interface Foo {}"),
        ("java", "/**\n * Old.\n * @deprecated use Bar\n */\npublic class Foo {}"),
        ("java", "/** @deprecated */ class Foo {}"),
        ("kotlin", "@Deprecated(\"use Bar\") class Foo"),
        ("kotlin", "@kotlin.Deprecated(\"x\", level = DeprecationLevel.ERROR) object Foo {}"),
    ] {
        assert!(presentation(language, source).deprecated, "{language}: {source}");
    }
    for (language, source) in [
        ("java", "public class Foo {}"),
        ("java", "/* @deprecated */ class Foo {}"),
        ("java", "// @Deprecated\nclass Foo {}"),
        ("java", "/** See {@link Old}; @deprecatedSince is not a tag. */ class Foo {}"),
        ("java", "class Foo { @Deprecated void old() {} }"),
        ("java", "@Deprecated class Other {} class Foo {}"),
        ("kotlin", "class Foo { @Deprecated(\"x\") fun old() {} }"),
        ("kotlin", "/** @deprecated */ class Foo"),
    ] {
        assert!(!presentation(language, source).deprecated, "{language}: {source}");
    }
}

#[test]
fn a_compact_source_file_is_a_runnable_class() {
    for source in [
        "// Run: java Foo.java\nenum Day { MONDAY }\n\nvoid main() {\n  IO.println(Day.MONDAY);\n}\n",
        "sealed interface Shape permits Circle {}\nrecord Circle(double r) implements Shape {}\n\
         double area(Shape s) { return 0; }\nvoid main() {}\n",
        "import java.util.List;\n\nstatic void main(String[] args) {}\n",
    ] {
        let p = presentation("java", source);
        assert_eq!((p.kind, p.runnable, p.spring_boot), (Some(Class), true, false), "{source}");
    }
    assert_eq!(presentation("java", "interface Other {}\nvoid helper() {}\n").kind, Some(Class));
    assert!(!presentation("java", "interface Other {}\nvoid helper() {}\n").runnable);
    assert!(!presentation("java", "int main() { return 0; }\n").runnable);
}
