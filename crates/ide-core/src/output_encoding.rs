//! Makes the output of JVM and Python processes match the encoding the IDE decodes.
//!
//! On Windows both write piped output in the ANSI code page (GBK on a Chinese
//! system: `System.out.println`, `javac` errors, Maven / Gradle logs, `print`), while
//! the console decodes the configured encoding (UTF-8 by default). They are told
//! which one to use:
//! - `java`: `stdout.encoding` / `stderr.encoding` (JDK 19+) and their `sun.*`
//!   forerunners (JDK 8–18) on the command line, plus `file.encoding=UTF-8` for a
//!   UTF-8 console, the default charset of JDK 18+, which logging frameworks' console
//!   appenders write in on older JDKs too.
//! - Build tools and launcher scripts (Maven, Gradle, sbt, …): standard stream encoding
//!   properties in `JAVA_TOOL_OPTIONS`, the one variable every JVM reads, so the JVMs
//!   they fork get them too (`spring-boot:run`, Surefire, `bootRun`, test workers).
//!   Each JVM then reports "Picked up JAVA_TOOL_OPTIONS: …" on stderr (which a build tool
//!   may copy to its stdout); that line is hidden again ([`NoticeFilter`]). `file.encoding` is left alone there: it would change
//!   how a build reads sources that declare no encoding. The application JVMs a build
//!   forks get `file.encoding=UTF-8` for a UTF-8 console instead, through the build's own
//!   options: `-Dspring-boot.run.jvmArguments` for Maven `spring-boot:run`, an init script
//!   ([`GRADLE_FILE_ENCODING_SCRIPT`]) for Gradle `JavaExec` tasks (`bootRun`, `run`).
//! - Python: `PYTHONIOENCODING`.

use std::collections::BTreeMap;

/// Removes ANSI escape sequences (colour, cursor movement).
pub fn strip_ansi(s: &str) -> String {
    if !s.contains('\u{1b}') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() || c == '~' {
                    break;
                }
            }
        } else {
            chars.next();
        }
    }
    out
}

/// Decodes complete lines or collected output from IDE-managed tools, preferring UTF-8.
/// Windows launcher/native diagnostics fall back to the system ANSI code page.
/// Callers must buffer incomplete lines so multibyte characters are never split.
/// Run consoles and protocol streams have their own encoding contracts.
pub fn decode_tool_output(bytes: &[u8]) -> String {
    decode_tool_output_with_code_pages(bytes, ansi_code_page(), None)
}

/// Decodes tool diagnostics that can come from a console launcher such as `cmd.exe`.
/// Prefers UTF-8, then the OEM code page Windows console programs use, then ANSI.
pub fn decode_console_tool_output(bytes: &[u8]) -> String {
    decode_tool_output_with_code_pages(bytes, ansi_code_page(), console_code_page())
}

fn ansi_code_page() -> u32 {
    #[cfg(windows)]
    // SAFETY: GetACP is an argument-less query with no preconditions.
    return unsafe { windows_sys::Win32::Globalization::GetACP() };
    #[cfg(not(windows))]
    65001
}

fn decode_tool_output_with_code_pages(bytes: &[u8], code_page: u32, console_page: Option<u32>) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_owned();
    }
    let encoding = encoding_for_code_page(code_page).unwrap_or(encoding_rs::UTF_8);
    let console_page = console_page.filter(|&page| page != code_page);
    // Collected output can mix UTF-8 JVM lines with native launcher diagnostics.
    let mut text = String::new();
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        match std::str::from_utf8(line) {
            Ok(line) => text.push_str(line),
            Err(_) => {
                if let Some(decoded) = console_page.and_then(|page| decode_console_line(line, page)) {
                    text.push_str(&decoded);
                } else {
                    text.push_str(&encoding.decode_without_bom_handling(line).0);
                }
            }
        }
    }
    text
}

fn decode_console_line(bytes: &[u8], page: u32) -> Option<std::borrow::Cow<'_, str>> {
    if let Some(encoding) = encoding_for_code_page(page) {
        return encoding.decode_without_bom_handling_and_without_replacement(bytes);
    }
    #[cfg(windows)]
    return decode_windows_code_page(bytes, page, windows_sys::Win32::Globalization::MB_ERR_INVALID_CHARS)
        .map(std::borrow::Cow::Owned);
    #[cfg(not(windows))]
    None
}

/// The `encoding_rs` encoding of a Windows code page, when it has one.
pub fn encoding_for_code_page(cp: u32) -> Option<&'static encoding_rs::Encoding> {
    Some(match cp {
        65001 => encoding_rs::UTF_8,
        936 => encoding_rs::GBK,
        54936 => encoding_rs::GB18030,
        950 => encoding_rs::BIG5,
        932 => encoding_rs::SHIFT_JIS,
        949 => encoding_rs::EUC_KR,
        866 => encoding_rs::IBM866,
        874 => encoding_rs::WINDOWS_874,
        1250 => encoding_rs::WINDOWS_1250,
        1251 => encoding_rs::WINDOWS_1251,
        1252 => encoding_rs::WINDOWS_1252,
        1253 => encoding_rs::WINDOWS_1253,
        1254 => encoding_rs::WINDOWS_1254,
        1255 => encoding_rs::WINDOWS_1255,
        1256 => encoding_rs::WINDOWS_1256,
        1257 => encoding_rs::WINDOWS_1257,
        1258 => encoding_rs::WINDOWS_1258,
        20866 => encoding_rs::KOI8_R,
        21866 => encoding_rs::KOI8_U,
        _ => return None,
    })
}

/// The code page Windows console programs write to a pipe in: the OEM code page (GBK on a
/// Chinese system, Shift_JIS on a Japanese one, EUC-KR on a Korean one, 437 / 850 / 866…
/// elsewhere). `None` when it is UTF-8 (Windows' "Use Unicode UTF-8" option) or off Windows.
pub fn console_code_page() -> Option<u32> {
    #[cfg(windows)]
    {
        // SAFETY: GetOEMCP is an argument-less query with no preconditions.
        let cp = unsafe { windows_sys::Win32::Globalization::GetOEMCP() };
        (cp != 65001).then_some(cp)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// The ANSI code page of the user's locale (936 for Chinese) when Windows' "Use Unicode UTF-8"
/// option hides it from [`console_code_page`]. JVMs before 18 ask the locale rather than the
/// system, so they go on writing GBK there. `None` without that option, and off Windows.
pub fn locale_code_page() -> Option<u32> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::{GetLocaleInfoEx, LOCALE_IDEFAULTANSICODEPAGE, LOCALE_RETURN_NUMBER};
        if console_code_page().is_some() {
            return None;
        }
        let mut cp = 0u32;
        // SAFETY: a null name is the user's locale; with LOCALE_RETURN_NUMBER the value is a
        // DWORD, and the size is counted in UTF-16 units.
        let written = unsafe {
            GetLocaleInfoEx(
                std::ptr::null(),
                LOCALE_IDEFAULTANSICODEPAGE | LOCALE_RETURN_NUMBER,
                (&raw mut cp).cast(),
                (size_of::<u32>() / size_of::<u16>()) as i32,
            )
        };
        (written > 0 && !matches!(cp, 0 | 65001)).then_some(cp)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Whether every character of code page `cp` is one byte, so text in it can be decoded
/// piece by piece.
#[cfg(windows)]
pub fn is_single_byte_code_page(cp: u32) -> bool {
    use windows_sys::Win32::Globalization::{CPINFO, GetCPInfo};
    // SAFETY: CPINFO is plain data, which GetCPInfo fills in.
    unsafe {
        let mut info: CPINFO = std::mem::zeroed();
        GetCPInfo(cp, &mut info) != 0 && info.MaxCharSize == 1
    }
}

/// `bytes` in code page `cp`, decoded by Windows (for the code pages `encoding_rs` lacks,
/// like the OEM pages 437, 850 or 852).
#[cfg(windows)]
pub fn decode_code_page(bytes: &[u8], cp: u32) -> String {
    decode_windows_code_page(bytes, cp, 0).unwrap_or_else(|| String::from_utf8_lossy(bytes).into_owned())
}

#[cfg(windows)]
fn decode_windows_code_page(bytes: &[u8], cp: u32, flags: u32) -> Option<String> {
    use windows_sys::Win32::Globalization::MultiByteToWideChar;
    let len = i32::try_from(bytes.len()).ok()?;
    if len == 0 {
        return Some(String::new());
    }
    // SAFETY: `bytes` holds `len` bytes; no output buffer asks for the length needed.
    let needed = unsafe { MultiByteToWideChar(cp, flags, bytes.as_ptr(), len, std::ptr::null_mut(), 0) };
    if needed <= 0 {
        return None;
    }
    let mut wide = vec![0u16; needed as usize];
    // SAFETY: `wide` holds `needed` units.
    let written = unsafe { MultiByteToWideChar(cp, flags, bytes.as_ptr(), len, wide.as_mut_ptr(), needed) };
    (written > 0).then(|| String::from_utf16_lossy(&wide[..written as usize]))
}

const STREAM_PROPERTIES: &[&str] = &["stdout.encoding", "stderr.encoding"];
const STD_PROPERTIES: &[&str] =
    &[STREAM_PROPERTIES[0], STREAM_PROPERTIES[1], "sun.stdout.encoding", "sun.stderr.encoding"];
const FILE_ENCODING: &str = "file.encoding";
const TOOL_OPTIONS: &str = "JAVA_TOOL_OPTIONS";
const SPRING_BOOT_JVM_ARGS: &str = "-Dspring-boot.run.jvmArguments=";

/// Build tools and launcher scripts that run on (and may fork) JVMs.
const JVM_TOOLS: &[&str] = &["sbt", "ant", "kotlin", "kotlinc", "groovy", "scala", "jbang"];
const MAVEN: &[&str] = &["mvn", "mvnw", "mvnd"];
const GRADLE: &[&str] = &["gradle", "gradlew"];

/// Gradle init script giving the `JavaExec` tasks (`bootRun`, `run`, custom ones) a UTF-8
/// default charset before the build configures them, so the build can override it, and keeping
/// their UTF-8 output whole on its way through Gradle's JVM.
/// Gradle's own JVM and the compiler's source encoding are untouched.
pub const GRADLE_FILE_ENCODING_SCRIPT: &str = "\
// Written by OpenIDEA: a UTF-8 default charset for applications run by Gradle, as the Run console decodes UTF-8.
import org.gradle.util.GradleVersion
// `configureEach` (lazy) is Gradle 4.9+; older ones configure each task as it is added.
def each = { tasks, Closure action -> GradleVersion.current() >= GradleVersion.version('4.9') ? tasks.configureEach(action) : tasks.all(action) }
// Isolated Projects forbids reading other projects (`allprojects`, `projectsEvaluated`): there
// (Gradle 8.8+) each project is configured on its own instead. Its `BuildFeatures` (8.5+) is
// only injected, so a class compiled here reads it.
def isolated = false
// When that fails, the build is treated as one without Isolated Projects.
if (GradleVersion.current() >= GradleVersion.version('8.8')) try {
    def features = new GroovyClassLoader(Gradle.classLoader).parseClass('''
        abstract class OpenideaIsolatedProjects implements org.gradle.api.Plugin<org.gradle.api.invocation.Gradle> {
            @javax.inject.Inject abstract org.gradle.api.configuration.BuildFeatures getFeatures()
            boolean active
            void apply(org.gradle.api.invocation.Gradle gradle) { active = features.isolatedProjects.active.getOrElse(false) }
        }''')
    gradle.pluginManager.apply(features)
    isolated = gradle.plugins.getPlugin(features).active
} catch (Throwable ignored) {}
def eachProject = { Closure action -> isolated ? gradle.lifecycle.beforeProject(action) : allprojects(action) }
eachProject { p ->
    each(p.tasks.withType(JavaExec)) { t ->
        t.defaultCharacterEncoding = 'UTF-8'
        t.doFirst { OpenideaUtf8Output.attach(it) }
    }
}
// Gradle passes on what an application writes as text in the default charset of its own JVM
// (GBK on a Chinese Windows before JDK 18), which loses bytes of UTF-8. A line it would damage is
// given to it in that charset instead: the Run console decodes lines that aren't UTF-8 with it.
@groovy.transform.CompileStatic
class OpenideaUtf8Output extends OutputStream {
    private static final java.nio.charset.Charset UTF_8 = java.nio.charset.StandardCharsets.UTF_8
    private final java.nio.charset.Charset charset = java.nio.charset.Charset.defaultCharset()
    private final PrintStream out
    private final ByteArrayOutputStream held = new ByteArrayOutputStream()
    private boolean converting

    OpenideaUtf8Output(PrintStream out) { this.out = out }

    static void attach(JavaExec task) {
        if (java.nio.charset.Charset.defaultCharset() == UTF_8) return
        if (task.standardOutput == null) task.standardOutput = new OpenideaUtf8Output(System.out)
        if (task.errorOutput == null) task.errorOutput = new OpenideaUtf8Output(System.err)
    }

    synchronized void write(int b) {
        held.write(b)
        if (b == 10) emit(false)
    }

    synchronized void write(byte[] bytes, int off, int len) {
        for (int i = off; i < off + len; i++) write((int) bytes[i])
    }

    synchronized void flush() {
        emit(false)
        out.flush()
    }

    synchronized void close() {
        emit(true)
        out.flush()
    }

    private void emit(boolean all) {
        byte[] bytes = held.toByteArray()
        int end = all ? bytes.length : bytes.length - unfinished(bytes)
        if (end == 0) return
        held.reset()
        held.write(bytes, end, bytes.length - end)
        byte[] text = Arrays.copyOf(bytes, end)
        boolean ends = bytes[end - 1] == (byte) 10
        if (!converting && survives(text, UTF_8)) {
            // The rest of an unfinished line may not survive, and a line has one charset.
            converting = !survives(text, charset) ||
                !ends && !ascii(text) && charset.newEncoder().canEncode(new String(text, UTF_8))
        }
        if (converting) text = new String(text, UTF_8).getBytes(charset)
        if (ends) converting = false
        out.write(text, 0, text.length)
    }

    private static boolean survives(byte[] bytes, java.nio.charset.Charset charset) {
        Arrays.equals(new String(bytes, charset).getBytes(charset), bytes)
    }

    private static boolean ascii(byte[] bytes) {
        for (byte b : bytes) if (b < 0) return false
        return true
    }

    // The bytes at the end that start a character whose rest hasn't come yet.
    private static int unfinished(byte[] bytes) {
        for (int n = 1; n <= 3 && n <= bytes.length; n++) {
            int b = bytes[bytes.length - n] & 0xff
            if (b < 0x80) return 0
            if (b >= 0xc0) return n < (b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2) ? n : 0
        }
        return 0
    }
}
";

/// What a launch needs: `-D` options to put first on a `java` command line,
/// environment variables to set, and the notice line its JVMs print because of them.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct EncodingFix {
    pub java_args: Vec<String>,
    /// The build tool's arguments, rewritten to pass options to the JVM it forks.
    pub args: Option<Vec<String>>,
    /// Gradle: pass [`GRADLE_FILE_ENCODING_SCRIPT`] with `--init-script`.
    pub gradle_init_script: bool,
    pub env: Vec<(String, String)>,
    /// "Picked up JAVA_TOOL_OPTIONS: …" for a variable set here alone, to drop from the output.
    pub notice: Option<String>,
}

pub fn is_utf8(encoding: &str) -> bool {
    matches!(encoding.trim().to_ascii_lowercase().replace('_', "-").as_str(), "utf-8" | "utf8")
}

/// File name of `command` without a Windows executable extension: `C:\jdk\bin\java.exe` → `java`.
fn program_name(command: &str) -> String {
    let name = command.rsplit(['/', '\\']).next().unwrap_or(command).to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat"] {
        if let Some(stem) = name.strip_suffix(ext) {
            return stem.to_owned();
        }
    }
    name
}

fn sets(text: &str, properties: &[&str]) -> bool {
    properties.iter().any(|p| text.contains(&format!("-D{p}=")))
}

fn options(properties: &[&str], encoding: &str) -> Vec<String> {
    properties.iter().map(|p| format!("-D{p}={encoding}")).collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Java,
    Maven,
    Gradle,
    JvmTool,
    Python,
    Other,
}

pub fn is_maven_or_gradle(program: &str) -> bool {
    matches!(kind(program), Kind::Maven | Kind::Gradle)
}

fn kind(program: &str) -> Kind {
    let name = program_name(program);
    if name == "java" || name == "javaw" {
        Kind::Java
    } else if MAVEN.contains(&name.as_str()) {
        Kind::Maven
    } else if GRADLE.contains(&name.as_str()) {
        Kind::Gradle
    } else if JVM_TOOLS.contains(&name.as_str()) {
        Kind::JvmTool
    } else if is_python(&name) {
        Kind::Python
    } else {
        Kind::Other
    }
}

/// The options for a launch of `program` (`args`, environment `vars` over the
/// `inherited` one) whose output is decoded as `encoding`; nothing when the
/// process already writes it (UTF-8 off Windows) or the user chose the options.
pub fn fix(
    program: &str,
    args: &[String],
    vars: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<String>,
    encoding: &str,
    windows: bool,
) -> EncodingFix {
    fix_kind(kind(program), Some(args), vars, inherited, encoding, windows)
}

/// [`fix`] for a command line run by the shell (`cmd /C "mvn spring-boot:run"`), whose
/// arguments cannot be changed: its first word decides, and only variables are set.
pub fn fix_command_line(
    line: &str,
    vars: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<String>,
    encoding: &str,
    windows: bool,
) -> EncodingFix {
    fix_kind(kind(first_word(line)), None, vars, inherited, encoding, windows)
}

/// The program a shell line starts with, without its quotes.
pub fn first_word(line: &str) -> &str {
    let line = line.trim_start();
    match line.chars().next() {
        Some(q @ ('"' | '\'')) => line[1..].split(q).next(),
        _ => line.split(char::is_whitespace).next(),
    }
    .unwrap_or_default()
}

fn fix_kind(
    kind: Kind,
    args: Option<&[String]>,
    vars: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<String>,
    encoding: &str,
    windows: bool,
) -> EncodingFix {
    let encoding = encoding.trim();
    let mut out = EncodingFix::default();
    if encoding.is_empty() || (!windows && is_utf8(encoding)) {
        return out;
    }
    let current = |key: &str| vars.get(key).cloned().or_else(|| inherited(key)).unwrap_or_default();
    let tool_options = current(TOOL_OPTIONS);
    match (kind, args) {
        (Kind::Java, Some(args)) => {
            let java_options = format!("{} {tool_options}", current("JDK_JAVA_OPTIONS"));
            let chosen =
                |properties: &[&str]| args.iter().any(|a| sets(a, properties)) || sets(&java_options, properties);
            if !chosen(STD_PROPERTIES) {
                out.java_args = options(STD_PROPERTIES, encoding);
            }
            if is_utf8(encoding) && !chosen(&[FILE_ENCODING]) {
                out.java_args.push(format!("-D{FILE_ENCODING}=UTF-8"));
            }
        }
        (Kind::Java | Kind::Maven | Kind::Gradle | Kind::JvmTool, _) => {
            if let Some(args) = args
                && is_utf8(encoding)
                && !sets(&tool_options, &[FILE_ENCODING])
            {
                match kind {
                    Kind::Maven => out.args = spring_boot_file_encoding(args),
                    Kind::Gradle => out.gradle_init_script = true,
                    _ => {}
                }
            }
            if !sets(&tool_options, STD_PROPERTIES) {
                // On JDK 17 setting both sun.* streams can change when the JVM resolves its
                // default charset, changing how javac reads sources without an explicit encoding.
                // UTF-8 consoles already accept native output from older build JVMs on Windows.
                let properties = if matches!(kind, Kind::Maven | Kind::Gradle) && is_utf8(encoding) {
                    STREAM_PROPERTIES
                } else {
                    STD_PROPERTIES
                };
                let added = options(properties, encoding).join(" ");
                let value = match tool_options.trim() {
                    "" => {
                        out.notice = Some(format!("Picked up {TOOL_OPTIONS}: {added}"));
                        added
                    }
                    own => format!("{own} {added}"),
                };
                out.env.push((TOOL_OPTIONS.to_owned(), value));
            }
        }
        (Kind::Python, _) if current("PYTHONIOENCODING").trim().is_empty() => {
            out.env.push(("PYTHONIOENCODING".to_owned(), encoding.to_owned()));
        }
        _ => {}
    }
    out
}

fn spring_boot_file_encoding(args: &[String]) -> Option<Vec<String>> {
    if !args.iter().any(|a| a == "spring-boot:run" || (a.contains(":spring-boot-maven-plugin:") && a.ends_with(":run")))
    {
        return None;
    }
    let option = format!("-D{FILE_ENCODING}=UTF-8");
    let mut out = args.to_vec();
    match out.iter_mut().rfind(|a| a.starts_with(SPRING_BOOT_JVM_ARGS)) {
        Some(own) if sets(own, &[FILE_ENCODING]) => return None,
        Some(own) => {
            if own.len() > SPRING_BOOT_JVM_ARGS.len() {
                own.push(' ');
            }
            own.push_str(&option);
        }
        None => out.push(format!("{SPRING_BOOT_JVM_ARGS}{option}")),
    }
    Some(out)
}

/// `vmArgs` of a launch by java-debug, which decodes the JVM's output as `encoding`
/// (its launch attribute; when unset, the default charset of the jdtls JVM, see
/// [`java_debug_encoding`]). java-debug sets `file.encoding` only when that attribute
/// is nonblank; use the same defaults and user overrides as [`fix`].
pub fn java_debug_vm_args(
    vm_args: &str,
    vars: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<String>,
    encoding: Option<&str>,
    windows: bool,
) -> Option<String> {
    let encoding = encoding.map(str::trim).filter(|e| !e.is_empty()).unwrap_or("UTF-8");
    let added = fix_kind(Kind::Java, Some(&[vm_args.to_owned()]), vars, inherited, encoding, windows).java_args;
    if added.is_empty() {
        return None;
    }
    let added = added.join(" ");
    Some(match vm_args.trim() {
        "" => added,
        own => format!("{own} {added}"),
    })
}

/// The `encoding` attribute for a java-debug launch whose `vm_args` (with
/// [`java_debug_vm_args`] applied) and Java options in the environment give
/// `file.encoding` and every standard stream property the same charset; `None` when they
/// don't. Without the attribute java-debug decodes the debuggee's output in the default
/// charset of the jdtls JVM, which need not be the one the debuggee writes. With it,
/// java-debug appends `-Dfile.encoding=<encoding>`, which then changes nothing.
pub fn java_debug_encoding(
    vm_args: &str,
    vars: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    let current = |key: &str| vars.get(key).cloned().or_else(|| inherited(key)).unwrap_or_default();
    // The JVM reads JAVA_TOOL_OPTIONS, then JDK_JAVA_OPTIONS, then the command line; the last value wins.
    let text = format!("{} {} {vm_args}", current(TOOL_OPTIONS), current("JDK_JAVA_OPTIONS"));
    let value = |property: &str| {
        let prefix = format!("-D{property}=");
        text.split_whitespace().filter_map(|a| a.trim_matches('"').strip_prefix(prefix.as_str())).next_back()
    };
    let file = value(FILE_ENCODING).filter(|v| !v.is_empty())?;
    let same = |v: &str| v.eq_ignore_ascii_case(file) || (is_utf8(v) && is_utf8(file));
    STD_PROPERTIES.iter().all(|p| value(p).is_some_and(same)).then(|| file.to_owned())
}

/// The UTF-8 stream options java-analyzer's debugger puts on the command line of a JVM whose
/// `vm_args` (one line) leave them out, space-separated.
pub fn java_analyzer_options(vm_args: &str) -> String {
    let own = |property: &str| vm_args.split_whitespace().any(|a| a.starts_with(&format!("-D{property}=")));
    STD_PROPERTIES.iter().filter(|p| !own(p)).map(|p| format!("-D{p}=UTF-8")).collect::<Vec<_>>().join(" ")
}

/// The `-Dfile.encoding` option a JVM debugged by java-analyzer needs besides those of
/// [`java_analyzer_options`], as [`fix`] adds it for Run: on Windows the console appenders of
/// logging frameworks write in the ANSI code page without it on a JDK before 18.
pub fn java_analyzer_file_encoding(
    vm_args: &str,
    vars: &BTreeMap<String, String>,
    inherited: impl Fn(&str) -> Option<String>,
    windows: bool,
) -> Option<String> {
    let added = fix_kind(Kind::Java, Some(&[vm_args.to_owned()]), vars, inherited, "UTF-8", windows).java_args;
    added.into_iter().find(|option| sets(option, &[FILE_ENCODING]))
}

/// `python`, `python3`, `python3.12`, `py`, and the runners that start one.
fn is_python(name: &str) -> bool {
    name == "python"
        || name == "py"
        || name.strip_prefix("python").is_some_and(|v| v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        || matches!(name, "uv" | "poetry" | "pdm" | "pytest" | "pipenv")
}

/// Drops whole lines equal to `notice` from a stream of decoded text (the
/// [`EncodingFix::notice`] each JVM prints), passing everything else through.
/// The start of a line is held back only while it can still become the notice.
#[derive(Debug)]
pub struct NoticeFilter {
    notice: String,
    held: String,
    at_line_start: bool,
}

impl NoticeFilter {
    pub fn new(notice: String) -> Self {
        Self { notice, held: String::new(), at_line_start: true }
    }

    pub fn filter(&mut self, text: &str, out: &mut String) {
        for piece in text.split_inclusive('\n') {
            if !self.at_line_start && self.held.is_empty() {
                out.push_str(piece);
                self.at_line_start = piece.ends_with('\n');
                continue;
            }
            self.held.push_str(piece);
            if self.held.ends_with('\n') {
                if self.held.trim_end_matches(['\n', '\r']) != self.notice {
                    out.push_str(&self.held);
                }
                self.held.clear();
                self.at_line_start = true;
            } else if !self.could_be_notice() {
                out.push_str(&self.held);
                self.held.clear();
                self.at_line_start = false;
            }
        }
    }

    /// The held text is the start of the notice, or all of it before a `\r\n`.
    fn could_be_notice(&self) -> bool {
        match self.held.strip_suffix('\r') {
            Some(line) => line == self.notice,
            None => self.notice.starts_with(self.held.as_str()),
        }
    }

    /// The held-back start of a line, at the end of the stream.
    pub fn finish(&mut self) -> String {
        std::mem::take(&mut self.held)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn java_analyzer_options_leave_the_users_choice() {
        assert_eq!(
            java_analyzer_options("-Dstdout.encoding=GBK -Xmx1g"),
            "-Dstderr.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8"
        );
        assert_eq!(java_analyzer_options("").matches("=UTF-8").count(), 4);
        // What a pseudo-console in code page 936 makes of the UTF-8 bytes of 应用 (#9059).
        let (mojibake, ..) = encoding_rs::GBK.decode("应用".as_bytes());
        assert_eq!(mojibake, "搴旂敤");
    }

    #[test]
    fn tool_output_prefers_utf8() {
        for cp in [936, 1252, 65001, 0] {
            for text in ["", "plain ASCII\r\n", "中文 café 🦀\n"] {
                assert_eq!(decode_tool_output_with_code_pages(text.as_bytes(), cp, None), text);
            }
        }
    }

    #[test]
    fn tool_output_decodes_native_diagnostics_and_mixed_lines() {
        const GBK: &[u8] = b"\xcf\xb5\xcd\xb3\xd5\xd2\xb2\xbb\xb5\xbd\xd6\xb8\xb6\xa8\xb5\xc4\xc2\xb7\xbe\xb6\xa1\xa3";
        assert_eq!(decode_tool_output_with_code_pages(GBK, 936, None), "系统找不到指定的路径。");
        let mut mixed = "JVM: 中文\r\n".as_bytes().to_vec();
        mixed.extend_from_slice(GBK);
        mixed.extend_from_slice(b"\r\nlast");
        assert_eq!(
            decode_tool_output_with_code_pages(&mixed, 936, None),
            "JVM: 中文\r\n系统找不到指定的路径。\r\nlast"
        );
        assert_eq!(decode_tool_output_with_code_pages(b"caf\xe9", 1252, None), "café");
        for cp in [65001, 0] {
            assert_eq!(decode_tool_output_with_code_pages(b"a\xffb", cp, None), "a�b");
        }
    }

    #[test]
    fn console_diagnostics_keep_utf8_and_fall_back_to_oem_then_ansi() {
        let mut mixed = "Prettier: UTF-8 输出\r\n".as_bytes().to_vec();
        mixed.extend_from_slice(b"\xd6\xd0\xce\xc4\r\ncaf\xe9");
        assert_eq!(decode_tool_output_with_code_pages(&mixed, 1252, Some(936)), "Prettier: UTF-8 输出\r\n中文\r\ncafé",);
    }

    #[cfg(windows)]
    #[test]
    fn console_diagnostics_prefer_native_oem_pages_to_ansi() {
        let mut stderr = "UTF-8 输出\r\n".as_bytes().to_vec();
        stderr.extend_from_slice(b"caf\x82\r\n");
        for page in [437, 850] {
            assert_eq!(decode_tool_output_with_code_pages(&stderr, 1252, Some(page)), "UTF-8 输出\r\ncafé\r\n");
        }
    }

    const STD_UTF8: [&str; 4] = [
        "-Dstdout.encoding=UTF-8",
        "-Dstderr.encoding=UTF-8",
        "-Dsun.stdout.encoding=UTF-8",
        "-Dsun.stderr.encoding=UTF-8",
    ];
    const BUILD_UTF8: &str = "-Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8";
    const TOOL_UTF8: &str =
        "-Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8";

    fn vars(vars: &[(&str, &str)]) -> BTreeMap<String, String> {
        vars.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
    }

    fn run(program: &str, args: &[&str], env: &[(&str, &str)], encoding: &str, windows: bool) -> EncodingFix {
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        fix(program, &args, &vars(env), |_| None, encoding, windows)
    }

    fn tool_env(f: &EncodingFix) -> Option<&str> {
        f.env.iter().find(|(k, _)| k == TOOL_OPTIONS).map(|(_, v)| v.as_str())
    }

    #[test]
    fn java_launches_write_the_console_encoding_on_windows() {
        let mut expected: Vec<&str> = STD_UTF8.to_vec();
        expected.push("-Dfile.encoding=UTF-8");
        // A source-file launch through the Oracle `javapath` shim, and an Application / Spring Boot launch.
        let java = "C:/Program Files/Common Files/Oracle/Java/javapath/java.exe";
        for program in [java, "java", "javaw.exe", r"C:\jdk\bin\java.exe", "JAVA.EXE"] {
            for args in [&["Main.java"][..], &["-cp", "a;b", "org.dromara.DromaraApplication"]] {
                let f = run(program, args, &[], "UTF-8", true);
                assert_eq!(f.java_args, expected, "{program}");
                assert!(f.env.is_empty() && f.notice.is_none());
            }
        }
        // Another console encoding: the streams follow it, the default charset stays the platform's.
        assert_eq!(
            run("java", &["-cp", "x", "a.Main"], &[], "GBK", true).java_args,
            [
                "-Dstdout.encoding=GBK",
                "-Dstderr.encoding=GBK",
                "-Dsun.stdout.encoding=GBK",
                "-Dsun.stderr.encoding=GBK"
            ]
        );
    }

    #[test]
    fn nothing_changes_where_output_already_matches() {
        for (program, args) in [("java", vec!["Main.java"]), ("mvn", vec!["package"]), ("python3", vec!["a.py"])] {
            assert_eq!(run(program, &args, &[], "UTF-8", false), EncodingFix::default(), "{program}");
            assert_eq!(run(program, &args, &[], "utf8", false), EncodingFix::default(), "{program}");
            assert_eq!(run(program, &args, &[], "", true), EncodingFix::default(), "{program}");
        }
        for program in ["node", "cargo", "go", "npm.cmd", "cmd.exe", "javac-wrapper"] {
            assert_eq!(run(program, &[], &[], "UTF-8", true), EncodingFix::default(), "{program}");
        }
        // A console set to another encoding elsewhere still gets it.
        assert_eq!(run("java", &["Main"], &[], "GBK", false).java_args.len(), 4);
    }

    #[test]
    fn options_chosen_by_the_user_win() {
        let f = run("java", &["-Dstdout.encoding=GBK", "Main"], &[], "UTF-8", true);
        assert_eq!(f.java_args, ["-Dfile.encoding=UTF-8"]);
        let f = run("java", &["-Dfile.encoding=GBK", "Main"], &[], "UTF-8", true);
        assert_eq!(f.java_args, STD_UTF8);
        for key in ["JDK_JAVA_OPTIONS", TOOL_OPTIONS] {
            let f = run("java", &["Main"], &[(key, "-Dsun.stdout.encoding=GBK -Dfile.encoding=GBK")], "UTF-8", true);
            assert!(f.java_args.is_empty(), "{key}");
        }
        assert!(run("mvn.cmd", &[], &[(TOOL_OPTIONS, "-Dstdout.encoding=GBK")], "UTF-8", true).env.is_empty());
        assert!(run("python.exe", &[], &[("PYTHONIOENCODING", "gbk")], "UTF-8", true).env.is_empty());
    }

    /// Maven's `spring-boot:run` and Surefire, Gradle's `bootRun` and test workers fork JVMs
    /// that never see `MAVEN_OPTS` / `GRADLE_OPTS`: the options go where every JVM reads them.
    #[test]
    fn build_tools_reach_the_jvms_they_fork() {
        for program in ["mvn.cmd", "mvnw.cmd", r"C:\maven\bin\mvn.cmd", "mvnd.cmd", "gradlew.bat", "gradle.bat"] {
            let f = run(program, &["spring-boot:run"], &[], "UTF-8", true);
            assert_eq!(tool_env(&f), Some(BUILD_UTF8), "{program}");
            assert_eq!(f.notice.as_deref(), Some(format!("Picked up JAVA_TOOL_OPTIONS: {BUILD_UTF8}").as_str()));
            assert!(f.java_args.is_empty());
            assert!(!tool_env(&f).unwrap().contains("file.encoding"), "a build's source encoding is left alone");
        }
        // Existing options are kept, from the configuration or the inherited environment; the
        // JVMs then print the user's own variable, which stays visible.
        let f = run("mvn.cmd", &[], &[(TOOL_OPTIONS, "-javaagent:a.jar")], "UTF-8", true);
        assert_eq!(tool_env(&f), Some(format!("-javaagent:a.jar {BUILD_UTF8}").as_str()));
        assert!(f.notice.is_none());
        let inherited =
            fix("gradlew.bat", &[], &BTreeMap::new(), |k| (k == TOOL_OPTIONS).then(|| "-Xss4m".into()), "UTF-8", true);
        assert_eq!(tool_env(&inherited), Some(format!("-Xss4m {BUILD_UTF8}").as_str()));
        for program in ["sbt.bat", "kotlinc.bat"] {
            assert_eq!(tool_env(&run(program, &[], &[], "UTF-8", true)), Some(TOOL_UTF8));
        }
        for program in ["python.exe", "python3", "python3.12", "py.exe", "uv.exe", "poetry"] {
            assert_eq!(
                run(program, &[], &[], "UTF-8", true).env,
                [("PYTHONIOENCODING".to_owned(), "UTF-8".to_owned())],
                "{program}"
            );
        }
        assert_eq!(run("python3", &[], &[], "GBK", false).env, [("PYTHONIOENCODING".to_owned(), "GBK".to_owned())]);
    }

    #[test]
    fn spring_boot_run_forks_get_a_utf8_default_charset() {
        let boot = |args: &[&str], env: &[(&str, &str)]| run("mvn.cmd", args, env, "UTF-8", true).args;
        let utf8 = "-Dspring-boot.run.jvmArguments=-Dfile.encoding=UTF-8";
        assert_eq!(boot(&["spring-boot:run"], &[]).unwrap(), ["spring-boot:run", utf8]);
        let plugin = "org.springframework.boot:spring-boot-maven-plugin:3.2.0:run";
        assert_eq!(boot(&["-pl", "app", plugin], &[]).unwrap(), ["-pl", "app", plugin, utf8]);
        // The user's VM options are kept; their own `file.encoding` wins.
        assert_eq!(
            boot(&["spring-boot:run", "-Dspring-boot.run.jvmArguments=-Xmx1g \"-Da=b c\""], &[]).unwrap(),
            ["spring-boot:run", "-Dspring-boot.run.jvmArguments=-Xmx1g \"-Da=b c\" -Dfile.encoding=UTF-8"]
        );
        assert_eq!(boot(&["spring-boot:run", "-Dspring-boot.run.jvmArguments="], &[]).unwrap()[1], utf8);
        assert!(boot(&["spring-boot:run", "-Dspring-boot.run.jvmArguments=-Dfile.encoding=GBK"], &[]).is_none());
        assert!(boot(&["spring-boot:run"], &[(TOOL_OPTIONS, "-Dfile.encoding=GBK")]).is_none());
        // Other goals and tools, other consoles, and other platforms are left alone.
        assert!(boot(&["package"], &[]).is_none());
        assert!(run("mvn", &["spring-boot:run"], &[], "GBK", true).args.is_none());
        assert!(run("mvn", &["spring-boot:run"], &[], "UTF-8", false).args.is_none());
    }

    #[test]
    fn build_console_does_not_change_the_compilers_default_charset() {
        for (program, key, goal) in [("mvnw.cmd", "MAVEN_OPTS", "compile"), ("gradlew.bat", "GRADLE_OPTS", "build")] {
            let args = &[goal];
            let env = &[(key, "-Dfile.encoding=MS936")];
            let fix = run(program, args, env, "UTF-8", true);
            assert_eq!(fix.env, [(TOOL_OPTIONS.to_owned(), BUILD_UTF8.to_owned())]);
            let gbk = run(program, args, env, "GBK", true);
            assert_eq!(tool_env(&gbk), Some(TOOL_UTF8.replace("UTF-8", "GBK").as_str()));
        }
    }

    #[test]
    fn forked_application_jvms_get_a_utf8_default_charset() {
        // Reported: a Spring Boot app run by the build on Chinese Windows (JDK 8–17, GBK default).
        for (tool, args) in [
            ("C:\\p\\gradlew.bat", &["bootRun"][..]),
            ("gradle", &[":app:run"]),
            ("mvnw.cmd", &["spring-boot:run"]),
            ("mvnd", &["org.springframework.boot:spring-boot-maven-plugin:2.7.18:run"]),
        ] {
            let f = run(tool, args, &[], "UTF-8", true);
            let gradle = tool.contains("gradle");
            assert_eq!(f.gradle_init_script, gradle, "{tool}");
            assert_eq!(f.args.is_some(), !gradle, "{tool}");
            // The build tool's own JVM keeps its default charset.
            assert!(!tool_env(&f).unwrap().contains("file.encoding"), "{tool}");
            // The user's choice, a GBK console and other platforms are left alone.
            let own = run(tool, args, &[(TOOL_OPTIONS, "-Dfile.encoding=GBK")], "UTF-8", true);
            assert!(!own.gradle_init_script && own.args.is_none(), "{tool}");
            let gbk = run(tool, args, &[], "GBK", true);
            assert!(!gbk.gradle_init_script && gbk.args.is_none(), "{tool}");
            assert_eq!(run(tool, args, &[], "UTF-8", false), EncodingFix::default(), "{tool}");
        }
        // Shell command lines can't take arguments; other JVM tools fork no application.
        assert!(!fix_command_line("gradlew bootRun", &BTreeMap::new(), |_| None, "UTF-8", true).gradle_init_script);
        let sbt = run("sbt", &["run"], &[], "UTF-8", true);
        assert!(!sbt.gradle_init_script && sbt.args.is_none());
    }

    #[test]
    fn gradle_script_respects_the_builds_own_file_encoding() {
        let s = GRADLE_FILE_ENCODING_SCRIPT;
        assert!(s.contains("each(p.tasks.withType(JavaExec))"), "{s}");
        assert!(s.contains("t.defaultCharacterEncoding = 'UTF-8'"), "{s}");
        assert_eq!(s.matches("doFirst").count(), 1, "the build must be able to override the default: {s}");
        assert!(!s.contains("withType(Test)") && !s.contains("JavaCompile"), "{s}");
        // Gradle before 4.9 has no `configureEach` (#3864).
        assert!(s.contains("? tasks.configureEach(action) : tasks.all(action)"), "{s}");
    }

    #[test]
    fn shell_command_lines_get_variables_from_their_first_word() {
        let line = |l: &str| fix_command_line(l, &BTreeMap::new(), |_| None, "UTF-8", true);
        for l in [
            "mvn spring-boot:run -pl ruoyi-admin",
            "\"C:\\Program Files\\Maven\\bin\\mvn.cmd\" test",
            "gradlew.bat build",
        ] {
            let f = line(l);
            assert_eq!(tool_env(&f), Some(BUILD_UTF8), "{l}");
            assert!(f.java_args.is_empty());
        }
        assert_eq!(tool_env(&line("java -jar app.jar")), Some(TOOL_UTF8));
        assert_eq!(line("python manage.py runserver").env[0].0, "PYTHONIOENCODING");
        assert_eq!(line("npm run dev && echo done"), EncodingFix::default());
        assert_eq!(fix_command_line("mvn test", &BTreeMap::new(), |_| None, "UTF-8", false), EncodingFix::default());
    }

    #[test]
    fn java_debug_launches_write_what_java_debug_decodes() {
        let debug =
            |args: &str, encoding, windows| java_debug_vm_args(args, &BTreeMap::new(), |_| None, encoding, windows);
        for encoding in [None, Some(""), Some("  "), Some("UTF-8"), Some("utf8")] {
            let streams = encoding.filter(|e| !e.trim().is_empty()).unwrap_or("UTF-8");
            let utf8 = format!("{} -Dfile.encoding=UTF-8", options(STD_PROPERTIES, streams).join(" "));
            assert_eq!(debug("", encoding, true), Some(utf8.clone()));
            assert_eq!(debug("-Xmx1g", encoding, true), Some(format!("-Xmx1g {utf8}")));
            assert_eq!(debug("-Xmx1g", encoding, false), None);
        }
        for windows in [true, false] {
            assert_eq!(debug("", Some("GBK"), windows), Some(options(STD_PROPERTIES, "GBK").join(" ")));
        }
    }

    #[test]
    fn java_debug_preserves_user_options_independently() {
        let debug = |args: &str| java_debug_vm_args(args, &BTreeMap::new(), |_| None, None, true);
        assert_eq!(debug("-Dfile.encoding=GBK"), Some(format!("-Dfile.encoding=GBK {TOOL_UTF8}")));
        for property in STD_PROPERTIES {
            let args = format!("-D{property}=GBK");
            assert_eq!(debug(&args), Some(format!("{args} -Dfile.encoding=UTF-8")));
            assert_eq!(debug(&format!("{args} -Dfile.encoding=GBK")), None);
        }
        for key in ["JDK_JAVA_OPTIONS", TOOL_OPTIONS] {
            for (own, expected) in [
                ("-Dfile.encoding=GBK", Some(TOOL_UTF8.to_owned())),
                ("-Dstdout.encoding=GBK", Some("-Dfile.encoding=UTF-8".to_owned())),
                ("-Dstdout.encoding=GBK -Dfile.encoding=GBK", None),
            ] {
                assert_eq!(java_debug_vm_args("", &vars(&[(key, own)]), |_| None, None, true), expected);
                assert_eq!(
                    java_debug_vm_args("", &BTreeMap::new(), |k| (k == key).then(|| own.to_owned()), None, true),
                    expected
                );
            }
            // A launch environment value overrides the inherited one, as in Run.
            assert_eq!(
                java_debug_vm_args(
                    "",
                    &vars(&[(key, "")]),
                    |k| (k == key).then(|| "-Dfile.encoding=GBK".into()),
                    None,
                    true
                ),
                Some(format!("{TOOL_UTF8} -Dfile.encoding=UTF-8"))
            );
        }
    }

    #[test]
    fn java_debug_encoding_follows_resolved_options() {
        let encoding = |args: &str| java_debug_encoding(args, &BTreeMap::new(), |_| None);
        let utf8 = java_debug_vm_args("", &BTreeMap::new(), |_| None, None, true).unwrap();
        assert_eq!(encoding(&utf8), Some("UTF-8".to_owned()));
        assert_eq!(encoding(&format!("-Xmx1g {utf8}")), Some("UTF-8".to_owned()));
        let gbk = format!("{} -Dfile.encoding=GBK", options(STD_PROPERTIES, "GBK").join(" "));
        assert_eq!(encoding(&gbk), Some("GBK".to_owned()));
        assert_eq!(encoding(&gbk.replace("=GBK", "=gbk")), Some("gbk".to_owned()));
        assert_eq!(
            encoding(&format!("\"-Dfile.encoding=utf8\" {}", options(STD_PROPERTIES, "UTF-8").join(" "))),
            Some("utf8".to_owned())
        );
        // Streams and file.encoding disagree, or one is unknown: java-debug keeps its default.
        assert_eq!(encoding(""), None);
        assert_eq!(encoding("-Dfile.encoding=UTF-8"), None);
        assert_eq!(encoding(&format!("-Dfile.encoding=GBK {}", options(STD_PROPERTIES, "UTF-8").join(" "))), None);
        assert_eq!(encoding(&format!("{utf8} -Dsun.stdout.encoding=GBK")), None);
        assert_eq!(encoding(&format!("{} -Dfile.encoding=", options(STD_PROPERTIES, "UTF-8").join(" "))), None);
        // The command line overrides the environment's Java options, which count when it is silent.
        for key in ["JDK_JAVA_OPTIONS", TOOL_OPTIONS] {
            let env = vars(&[(key, &gbk)]);
            assert_eq!(java_debug_encoding(&utf8, &env, |_| None), Some("UTF-8".to_owned()));
            assert_eq!(java_debug_encoding("-Xmx1g", &env, |_| None), Some("GBK".to_owned()));
            assert_eq!(java_debug_encoding("-Dfile.encoding=UTF-8", &env, |_| None), None);
            assert_eq!(
                java_debug_encoding("", &BTreeMap::new(), |k| (k == key).then(|| gbk.clone())),
                Some("GBK".to_owned())
            );
        }
    }

    fn filtered(chunks: &[&str]) -> String {
        let mut f = NoticeFilter::new(format!("Picked up JAVA_TOOL_OPTIONS: {TOOL_UTF8}"));
        let mut out = String::new();
        for c in chunks {
            f.filter(c, &mut out);
        }
        out.push_str(&f.finish());
        out
    }

    #[test]
    fn notice_lines_are_dropped_wherever_the_chunks_split() {
        let notice = format!("Picked up JAVA_TOOL_OPTIONS: {TOOL_UTF8}");
        let text =
            format!("{notice}\r\nerror: one\n{notice}\nPicked up nothing\nPicked up JAVA_TOOL_OPTIONS: -Dx\nlast");
        let expected = "error: one\nPicked up nothing\nPicked up JAVA_TOOL_OPTIONS: -Dx\nlast";
        assert_eq!(filtered(&[&text]), expected);
        // Every split point, also inside the notice and between `\r` and `\n`.
        for i in 1..text.len() {
            let (a, b) = text.split_at(i);
            assert_eq!(filtered(&[a, b]), expected, "split at {i}");
        }
        // A line that only starts like it is not held: text mid-line passes through at once.
        let mut f = NoticeFilter::new(notice.clone());
        let mut out = String::new();
        f.filter("Pick a number: ", &mut out);
        assert_eq!(out, "Pick a number: ");
        f.filter("Picked", &mut out);
        assert_eq!(out, "Pick a number: Picked");
        // A prefix at the end of the stream comes out on finish.
        assert_eq!(filtered(&["Picked up"]), "Picked up");
    }
}
