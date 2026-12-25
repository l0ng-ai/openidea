# OpenIDEA Android Preview Host (`java/android-preview`)

Standalone Java compatibility layer (`ai.openidea.android.preview.Main`) that drives Google Maven's public `layoutlib` directly to render Android XML layouts and Jetpack Compose `@Preview` functions to PNG.

- **No `aapt2`**: framework resources come from public `com.android.tools.layoutlib:layoutlib-resources:17.1.1` and project/AAR resources are merged in-process with `com.android.tools:sdk-common:32.5.3` (`ResourceSet` + `ResourceMerger` + `ResourceResolver`).
- **No `compose-preview-renderer`**: Compose previews synthesize `<androidx.compose.ui.tooling.ComposeViewAdapter>` XML using the project's own `androidx.compose.ui:ui-tooling`.
- **No Android Studio private jars**: 100% of runtime artifacts are public releases from Google Maven (`dl.google.com`) and Maven Central (`repo1.maven.org`).
- **Stub `android.jar` isolation**: `ProjectClassLoader` hard-filters Android SDK stub `android.jar` entries (detected both by SDK path and by `android/os/Build.class` without `com/android/layoutlib/bridge/Bridge.class`) and keeps `android.*` parent-first from `layoutlib.jar`.

---

## 1. Locked JDK Baseline & Matrix Verification (M0a)

**Minimum required JDK: JDK 21 (LTS).**
**Supported baseline: JDK 21 LTS and JDK 25 LTS.**
**Windows ARM64**: must launch with an **x64 JDK 21+** (Prism emulation matching `layoutlib-runtime-17.1.1-win.jar` x64 DLLs); all other platforms (including Linux ARM64 and macOS ARM64) use native JDKs.

Bytecode inspection of `layoutlib-17.1.1.jar` confirmed **553 Java 21 (`class file version 65.0`) classes**, including `com.android.layoutlib.bridge.Bridge` and all framework delegates.

### Real-machine matrix results (Windows x64)

| JDK        | Exact Build Tested                | Bare Run (no `--add-opens`)                                                                                                       | Locked Flags Run                                           | Result                                 |
| ---------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------- |
| **JDK 17** | Eclipse Temurin `17.0.21.1+2`     | Fails immediately: `UnsupportedClassVersionError: com/android/layoutlib/bridge/Bridge ... class file version 65.0 ... up to 61.0` | Unsupported                                                | **Rejected (`MIN_PREVIEW_JAVA = 21`)** |
| **JDK 21** | Eclipse Temurin `21.0.13.1+2-LTS` | XML (`1080×2400`) & Compose (`1079×410`) both exit 0, `diagnostics: []`, 0 warnings                                               | XML & Compose exit 0, `diagnostics: []`, 0 stderr warnings | **Supported baseline**                 |
| **JDK 25** | Azul Zulu `25.0.5.1+2-LTS`        | XML & Compose exit 0, `diagnostics: []`; stderr emits JEP 472 native-access warning for `Bridge` calling `System::load`           | XML & Compose exit 0, `diagnostics: []`, 0 stderr warnings | **Supported**                          |

---

## 2. Locked JVM Startup Arguments (`--add-opens` / `--add-exports` / heap caps)

Every preview worker launch MUST pass these fixed arguments (mirrored in `crates/ide-android-preview/src/jdk.rs::PREVIEW_JVM_ARGS`):

```text
-Dfile.encoding=UTF-8
-Dstdout.encoding=UTF-8
-Xms32m
-Xmx1024m
-XX:MaxMetaspaceSize=256m
-XX:TieredStopAtLevel=1
-XX:+UseG1GC
-XX:MinHeapFreeRatio=5
-XX:MaxHeapFreeRatio=15
-XX:SoftRefLRUPolicyMSPerMB=0
-XX:G1PeriodicGCInterval=5000
-XX:-G1PeriodicGCInvokesConcurrent
--enable-native-access=ALL-UNNAMED
--add-opens=java.base/java.lang=ALL-UNNAMED
--add-opens=java.base/java.lang.reflect=ALL-UNNAMED
--add-opens=java.base/java.util=ALL-UNNAMED
--add-opens=java.base/java.io=ALL-UNNAMED
--add-opens=java.base/java.nio=ALL-UNNAMED
--add-opens=java.desktop/java.awt=ALL-UNNAMED
--add-opens=java.desktop/java.awt.image=ALL-UNNAMED
--add-exports=java.base/jdk.internal.ref=ALL-UNNAMED
--add-exports=java.base/sun.util.locale=ALL-UNNAMED
--add-exports=java.base/sun.util.locale.provider=ALL-UNNAMED
```

Rationale from `jdeps --jdk-internals` on `layoutlib-17.1.1.jar` and runtime matrix tests:

- `-Xms32m -Xmx1024m -XX:MaxMetaspaceSize=256m`: a resident worker keeps layoutlib, the Compose runtime and merged project/framework resources in memory. Without a cap the JVM sizes its heap at 1/4 of physical RAM (4 GB on a 16 GB machine) and a large Compose project reached ~1.7 GB committed. The cap bounds one project's worker; renders that exceed it fail with `OutOfMemoryError` instead of starving the machine. 768 MiB was too tight for a real Compose project with interactive mode, where the render session, the frame buffers and the tooling state all stay live; `ide-android-preview` recycles the worker above 1280 MiB resident or after 50 renders.
- `-XX:TieredStopAtLevel=1`: C1-only JIT. It skips the ~100 MiB C2 code cache and shortens cold start, which matters more than peak throughput for a preview worker.
- `-XX:+UseG1GC -XX:MinHeapFreeRatio=5 -XX:MaxHeapFreeRatio=15 -XX:SoftRefLRUPolicyMSPerMB=0 -XX:G1PeriodicGCInterval=5000 -XX:-G1PeriodicGCInvokesConcurrent`: G1 shrinks the committed heap aggressively and runs a periodic (non-concurrent) collection when idle, so heap pages go back to the OS between renders instead of staying at their peak.
- `--enable-native-access=ALL-UNNAMED`: required on JDK 24/25+ (accepted silently on JDK 21) so `Bridge.loadNativeLibraries` calls `System.load` for `libandroid_runtime.dll` / `layoutlib_jni.{dll,so,dylib}` with zero warnings.
- `--add-exports=java.base/{jdk.internal.ref,sun.util.locale,sun.util.locale.provider}=ALL-UNNAMED`: covers `android.system.SystemCleaner` → `jdk.internal.ref.CleanerFactory`, `libcore.icu.LocaleData` → `sun.util.locale.provider.CalendarDataUtility`, and `libcore.icu.SimpleDateFormatData` → `sun.util.locale.LanguageTag`.
- `--add-opens=java.base/...` and `--add-opens=java.desktop/...`: covers reflective access by layoutlib, Compose tooling, and `BufferedImage` / AWT graphics paths across JDK 21–25.

---

## 3. Pinned Engine Dependencies & SHA-256 (`17.1.1-32.5.3`)

### 3.1 Platform-independent artifacts (`build-dependencies.sha256`, 16 jars, 110,943,563 bytes / 105.80 MiB)

| Artifact                                | Size (bytes) | SHA-256                                                            | Source URL                                                                                                                                   |
| --------------------------------------- | -----------: | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `layoutlib-17.1.1.jar`                  |   65,937,711 | `2b1b06df7dba7d448023305afcef7a97652a17dc3e0f531d61f01e652ce50bb1` | `https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib/17.1.1/layoutlib-17.1.1.jar`                                  |
| `layoutlib-resources-17.1.1.jar`        |   37,207,091 | `8f117f5251016bb9587dda957940f48a3578c95c6249db278e5dbb7fa197a942` | `https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-resources/17.1.1/layoutlib-resources-17.1.1.jar`              |
| `layoutlib-api-32.5.3.jar`              |      126,836 | `24d9d0877a956ebd6e586640147bc6bd52ce904f0e6ab740be0899271e354543` | `https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-api/32.5.3/layoutlib-api-32.5.3.jar`                          |
| `sdk-common-32.5.3.jar`                 |    1,658,317 | `1c31ae4dad5fd22d6cabc938cbd24a4842c133cd2452f9daf8ca32489c909b09` | `https://dl.google.com/dl/android/maven2/com/android/tools/sdk-common/32.5.3/sdk-common-32.5.3.jar`                                          |
| `common-32.5.3.jar`                     |      567,499 | `5afc610d5f939fd47204da82a45974c38c6c72ce697059c1418ec65077236aea` | `https://dl.google.com/dl/android/maven2/com/android/tools/common/32.5.3/common-32.5.3.jar`                                                  |
| `annotations-32.5.3.jar`                |       10,691 | `c2c8afae90aa72cf1b94e345f793f47e4c46336f1ed5b0503afc61326035163a` | `https://dl.google.com/dl/android/maven2/com/android/tools/annotations/32.5.3/annotations-32.5.3.jar`                                        |
| `ninepatch-32.5.3.jar`                  |       17,223 | `7d1681592cef8603d8eae1606907a3285a502b0b47f85f366d5a95a09ed7244f` | `https://dl.google.com/dl/android/maven2/com/android/tools/ninepatch/32.5.3/ninepatch-32.5.3.jar`                                            |
| `kxml2-2.3.0.jar`                       |       43,858 | `f264dd9f79a1fde10ce5ecc53221eff24be4c9331c830b7d52f2f08a7b633de2` | `https://repo1.maven.org/maven2/net/sf/kxml/kxml2/2.3.0/kxml2-2.3.0.jar`                                                                     |
| `guava-33.4.0-jre.jar`                  |    3,080,298 | `b918c98a7e44dbe94ebd9fe3e40cddaadb5a93e6a78eb6008b42df237241e538` | `https://repo1.maven.org/maven2/com/google/guava/guava/33.4.0-jre/guava-33.4.0-jre.jar`                                                      |
| `failureaccess-1.0.2.jar`               |        4,740 | `8a8f81cf9b359e3f6dfa691a1e776985c061ef2f223c9b2c80753e1b458e8064` | `https://repo1.maven.org/maven2/com/google/guava/failureaccess/1.0.2/failureaccess-1.0.2.jar`                                                |
| `kotlin-stdlib-2.2.10.jar`              |    1,750,374 | `9c67cc79efd6b9215b49d2a4308f5f3433537376c7c88e89bdd6729bd096e61a` | `https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/2.2.10/kotlin-stdlib-2.2.10.jar`                                          |
| `annotations-23.0.0.jar`                |       29,371 | `7b0f19724082cbfcbc66e5abea2b9bc92cf08a1ea11e191933ed43801eb3cd05` | `https://repo1.maven.org/maven2/org/jetbrains/annotations/23.0.0/annotations-23.0.0.jar`                                                     |
| `gson-2.11.0.jar`                       |      298,435 | `57928d6e5a6edeb2abd3770a8f95ba44dce45f3b23b7a9dc2b309c581552a78b` | `https://repo1.maven.org/maven2/com/google/code/gson/gson/2.11.0/gson-2.11.0.jar`                                                            |
| `asm-9.7.1.jar`                         |      126,093 | `8cadd43ac5eb6d09de05faecca38b917a040bb9139c7edeb4cc81c740b713281` | `https://repo1.maven.org/maven2/org/ow2/asm/asm/9.7.1/asm-9.7.1.jar`                                                                         |
| `asm-commons-9.7.1.jar`                 |       73,459 | `9a579b54d292ad9be171d4313fd4739c635592c2b5ac3a459bbd1049cddec6a0` | `https://repo1.maven.org/maven2/org/ow2/asm/asm-commons/9.7.1/asm-commons-9.7.1.jar`                                                         |
| `animation-tooling-internal-1.13.1.jar` |       11,567 | `6fc81c63db63b8811e493c624c98ae0370dd0ee4f23b4adae8a0ef450b96c2b7` | `https://dl.google.com/dl/android/maven2/androidx/compose/animation/animation-tooling-internal/1.13.1/animation-tooling-internal-1.13.1.jar` |

### 3.2 Platform-specific `layoutlib-runtime:17.1.1` variants (from `.module`)

Metadata URL: `https://dl.google.com/dl/android/maven2/com/android/tools/layoutlib/layoutlib-runtime/17.1.1/layoutlib-runtime-17.1.1.module`

| Variant    | Target Platforms                             | Artifact                                 | Size (bytes) | Total First Download | SHA-256                                                            |
| ---------- | -------------------------------------------- | ---------------------------------------- | -----------: | -------------------: | ------------------------------------------------------------------ |
| `windows`  | Windows x64, Windows ARM64 (Prism + x64 JDK) | `layoutlib-runtime-17.1.1-win.jar`       |   77,452,880 |           179.67 MiB | `a2f74f1dce293d4ff025d8961b20d8d25c3e3ad477c77d5931d23e1ad272f13d` |
| `linux`    | Linux x64                                    | `layoutlib-runtime-17.1.1-linux.jar`     |   82,494,991 |           184.48 MiB | `d5052615b36422dab8e9cc4f20885295f45d2793f6652b3ab049092aa06ec0df` |
| `linuxArm` | Linux ARM64                                  | `layoutlib-runtime-17.1.1-linux-arm.jar` |   81,380,589 |           183.41 MiB | `3445d909aaf095da7532aa7089908ec07b6f24a1a38eacdad059f4a8fbfae1a4` |
| `macX86`   | macOS x64                                    | `layoutlib-runtime-17.1.1-mac.jar`       |   81,286,326 |           183.32 MiB | `a0b36edca38f5da226c1aadd823e88cce0d25ca4f18c39d858634ddf69c84c40` |
| `macArm`   | macOS ARM64                                  | `layoutlib-runtime-17.1.1-mac-arm.jar`   |   79,558,391 |           181.68 MiB | `fa907677f66635b6c348b9e35764e6ea7f1a620489eb49d08de3e269e3a419f3` |

---

## 4. Key Runtime Findings Confirmed in M0a

1. **Framework resources live in `layoutlib-resources-17.1.1.jar`** (not inside `layoutlib-runtime-*.jar`). Unpacking its `res/` directory once (stripping AOSP-only metadata tags `<java-symbol>`, `<public>`, `<staging-public-group*>`, `<eat-comment>`, `<skip>`) lets `sdk-common`'s `ResourceSet` + `ResourceMerger` + `ResourceResolver` resolve all framework themes/styles/drawables without `aapt2` or AS's private `sdk-tools.jar`.
2. **`layoutlib-17.1.1.jar` renames `android.os.Build*` to `android.os._Original_Build*`**: `ProjectClassLoader` remaps `android/os/_Original_Build*.class` → `android/os/Build*.class` on demand with ASM `ClassRemapper`, matching Android Studio's `LayoutlibClassLoader` behavior without bundling any AS jar.
3. **Transitive R classes under AGP 8+/9+ `nonTransitiveRClass=true`**: `RClassRegistry` parses `AndroidManifest.xml` + `R.txt` next to every exploded AAR `res/` directory, synthesizes missing `<pkg>.R` / `<pkg>.R$*` bytecode on demand with ASM, and dynamically assigns non-zero IDs to zero-initialized non-final `R$*` fields from `generateDebugRFile/R.jar` in the same shared table used by `PreviewLayoutlibCallback.resolveResourceId`. The IDs listed in an AAR's `R.txt` are never used: old AARs carry stale `0x7f…` values that collide with the app's. IDs compiled into the app's R classes always win, and generated IDs start at `0x7f800001`, above every ID AAPT2 assigns.
4. **`RenderSession.getRecyclableImage()`**: `layoutlib 17.1.1` / `layoutlib-api 32.5.3` renders into `RecyclableImage` (`getImage()` returns `null`); `BridgeHost` copies from `getRecyclableImage()` and closes it deterministically.
5. **Compose `Dispatchers.Main` & `LocalInspectionMode`**: verified via `fixtures/android-compose-app` `RuntimeCheckPreview` rendering `inspection=true main=true` with `ComposeSession.advanceAndRender` advancing `Choreographer`/`Handler` frames and `Thread.currentThread().setContextClassLoader(projectClassLoader)`.
6. **Animated composables**: `ComposeViewAdapter.findAndTrackAnimations` requires the tiny public `androidx.compose.animation:animation-tooling-internal:1.13.1` jar (11.5 KB) to run with zero diagnostics on composables using `animate*AsState`.

### 4.1 Interactive & Animation Verification (M0b)

Verified on Windows x64 (JDK 21, `fixtures/android-compose-app` `GreetingPreview` containing a stateful click `Button` and `animateColorAsState(..., label = "buttonColor")`):

- **Interactive Mode (`--mode interactive-test`)**: `pixelsChanged: true` (button color shifts from `RGB(103,80,164)` → `RGB(138,99,112)` → `RGB(125,82,96)` across `interactive_before/mid/after.png`), `framesRendered: 42`, `idleEntered: true` (automatic sleep after 10 pixel-identical frames), `rssMb: 654`.
- **Animation Preview (`--mode animation-test`)**: ASM instrumentation on `PreviewAnimationClock.notifySubscribe`/`notifyUnsubscribe` captured `buttonColor` (`ANIMATE_X_AS_STATE`, `maxDurationMs: 128`), `allFramesDistinct: true` (`RGB(103,80,164)` at 0 ms → `RGB(213,121,118)` at 64 ms → `RGB(255,122,73)` at 128 ms across `anim_start/mid/end.png`), `rssMb: 645`.
- **Key runtime findings locked into `InteractiveLoop` / `AnimationSupport`**:
  1. `RenderSession` creation and all subsequent `render()` / `execute()` / touch / key calls must execute on the same dedicated render thread (`Only the original thread that created a view hierarchy can touch its views`).
  2. `getRecyclableImage()` consumes `mImage` once per frame, so `InteractiveLoop` caches a copy (`latestImage`) for on-demand snapshots and HTTP `/frame` serving.
  3. Synthesized `<ComposeViewAdapter>` must include `tools:animationClockStartTime="0"` in animation mode so `ComposeViewAdapter` instantiates `PreviewAnimationClock` and runs `findAndTrackAnimations`.
  4. `ComposeViewAdapter.onLayout` re-attaches fresh `ToolingState` instances on relayout; `AnimationSupport.attachTrackedToolingOverrides()` rebinds `AnimateValueAsStateToolingHandle` to the clock-driven `ToolingState` so scrubbing updates pixels reliably.

---

## 5. Reproducible Jar Build & CLI PoC Usage

### 5.1 Reproducible build & verification of `openidea-android-preview.jar`

`java/android-preview/openidea-android-preview.jar` is a thin, deterministic helper JAR built solely from the Java sources in `java/android-preview/src/` (no third-party classes are shaded or bundled; all runtime dependencies live in the user's downloaded engine directory and are verified by SHA-256).

Build (or verify) from source with any JDK 21+ (`JAVA_HOME` is respected when set):

```sh
python3 java/android-preview/build.py --engine-dir <engine-dir> --fetch
```

What `build.py` guarantees for reproducible auditing:

1. **Pinned compile classpath**: verifies all 16 jars listed in `java/android-preview/build-dependencies.sha256` against their exact SHA-256 digests before invoking `javac` (`--fetch` downloads any missing jars from Google Maven / Maven Central).
2. **Deterministic compilation**: compiles sorted `src/**/*.java` files with `javac --release 21 -encoding UTF-8 -g -proc:none`.
3. **Deterministic JAR packaging**: writes `META-INF/MANIFEST.MF` (`Main-Class: ai.openidea.android.preview.Main`) followed by sorted `ai/openidea/android/preview/*.class` entries with a fixed ZIP timestamp (`2026-01-01 00:00:00`), so rebuilding from the same source tree yields byte-identical `.class` entries.

Runtime launch flags are mirrored line-for-line in `crates/ide-android-preview/src/jdk.rs::PREVIEW_JVM_ARGS` (see Section 2).

### 5.2 CLI PoC usage

Render an XML layout (`fixtures/android-app` `activity_main.xml`):

```sh
java -Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 --enable-native-access=ALL-UNNAMED \
  --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED \
  --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED \
  --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.desktop/java.awt=ALL-UNNAMED \
  --add-opens=java.desktop/java.awt.image=ALL-UNNAMED \
  --add-exports=java.base/jdk.internal.ref=ALL-UNNAMED \
  --add-exports=java.base/sun.util.locale=ALL-UNNAMED \
  --add-exports=java.base/sun.util.locale.provider=ALL-UNNAMED \
  -cp "java/android-preview/openidea-android-preview.jar:<engine-dir>/*" \
  ai.openidea.android.preview.Main \
  --mode xml \
  --engine-dir <engine-dir> \
  --res-dir fixtures/android-app/app/src/main/res \
  --layout fixtures/android-app/app/src/main/res/layout/activity_main.xml \
  --theme @android:style/Theme.Material.Light \
  --width-px 1080 --height-px 2400 --density 420 --locale en-US \
  --out /tmp/activity_main.png
```

Render a Jetpack Compose `@Preview` (`fixtures/android-compose-app` `GreetingPreview`):

```sh
java ... -cp "java/android-preview/openidea-android-preview.jar:<engine-dir>/*" \
  ai.openidea.android.preview.Main \
  --mode compose \
  --engine-dir <engine-dir> \
  --res-dir fixtures/android-compose-app/app/src/main/res \
  --aar-res-file <aar-res-dirs.txt> \
  --classpath-file <classpath-entries.txt> \
  --app-id com.example.compose \
  --fqcn com.example.compose.MainActivityKt --method GreetingPreview \
  --density 420 --locale en-US --show-background true \
  --out /tmp/compose_preview.png
```

Resident NDJSON worker mode (`--worker`) speaks the M1/M2 protocol over stdin/stdout (with `System.out` redirected to `stderr`), achieving ~445 ms warm Compose re-renders after initial framework load.
