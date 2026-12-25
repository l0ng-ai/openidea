<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="52">
  </picture>
</h1>

<div dir="rtl">

بيئة التطوير OpenIDEA مفتوحة المصدر، وتجمع بين اختصارات IntelliJ IDEA وأسلوب العمل فيها ومساحة عمل لتشغيل وكلاء البرمجة بالتوازي. الواجهة الخلفية مكتوبة بلغة Rust، وتعمل على macOS وWindows وLinux.

[تنزيل](https://github.com/l0ng-ai/openidea/releases/latest) | [التوثيق](https://openidea.sh/en/introduction) | [الإضافات](https://openidea.sh/plugins) | [خارطة الطريق](https://openidea.sh/en/roadmap) | [Discord](https://discord.gg/AsZqMgxZm)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Русский](README.ru.md) | [Türkçe](README.tr.md) | [Azərbaycanca](README.az.md) | العربية

- **بيئة تطوير متكاملة.** تحليل الشيفرة والمصحح ومشغّل الاختبارات وGit وعميلا قواعد البيانات وHTTP كلها مدمجة.
- **أكثر من 60 لغة.** Java وPython وTypeScript وGo وRust وC/C++&lrm; وC#&lrm; وPHP وغيرها في تطبيق واحد.
- **وكلاء بالتوازي.** شغّل Claude Code وCodex وAntigravity وغيرها جنبًا إلى جنب، كل منها في Git worktree خاص به.
- **حساباتك الخاصة.** يشغّل OpenIDEA أدوات سطر الأوامر للوكلاء التي ثبّتّها وسجّلت الدخول إليها، ولا يعيد بيع النماذج.
- **محليًا أو عن بُعد.** اعمل عبر SSH أو في WSL أو داخل حاوية تطوير. يواصل الوكلاء العمل على المضيف البعيد بعد قطع الاتصال.
- **استهلاك منخفض للموارد.** ذاكرة قدرها &lrm;169 MB&lrm; مع فتح مشروع Python من 770 ملفًا، مقابل &lrm;2011 MB&lrm; في IntelliJ IDEA ([التفاصيل](#الأداء)).

## التثبيت

</div>

```bash
# macOS
brew install --cask l0ng-ai/tap/openidea
```

<div dir="rtl">

حزم Windows (<code dir="ltr">.exe</code> و<code dir="ltr">.msi</code> و<code dir="ltr">.zip</code>) وLinux (<code dir="ltr">.deb</code> و<code dir="ltr">.rpm</code> و<code dir="ltr">.AppImage</code>) وملف <code dir="ltr">.dmg</code> لنظام macOS متاحة في صفحة [Releases](https://github.com/l0ng-ai/openidea/releases/latest)، وكلها لمعماريتي x64 وarm64.

## اللغات

| اللغة                                                                                                                                                                                                                                 | خادم اللغة                         | المصحح                    | الاختبارات                         | التغطية | محلل الأداء |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------- | --------------------------------- | :-----: | :--------: |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/java_dark.svg"><img src="src/ui/expui/fileTypes/java.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;Java                               | java-analyzer, Eclipse JDT LS      | java-analyzer, java-debug | JUnit, TestNG                     |    ✓    |     ✓      |
| <img src="src/ui/brands/kotlin.svg" width="16" height="16" alt="">&nbsp;&nbsp;Kotlin                                                                                                                                                  | Kotlin LSP                         | kotlin-debug-adapter      | JUnit, TestNG                     |    ✓    |     ✓      |
| <img src="src/ui/brands/python.svg" width="16" height="16" alt="">&nbsp;&nbsp;Python                                                                                                                                                  | basedpyright, Pyright, ty, Pyrefly | debugpy                   | pytest, unittest                  |    ✓    |     ✓      |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/expui/fileTypes/typeScript_dark.svg"><img src="src/ui/expui/fileTypes/typeScript.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;TypeScript, JavaScript | vtsls, typescript-language-server  | vscode-js-debug           | Jest, Vitest, Playwright, Cypress |    ✓    |     ✓      |
| <img src="src/ui/brands/go.svg" width="16" height="16" alt="">&nbsp;&nbsp;Go                                                                                                                                                          | gopls                              | Delve                     | `go test`, testify                |    ✓    |            |
| <img src="src/ui/brands/rust.svg" width="16" height="16" alt="">&nbsp;&nbsp;Rust                                                                                                                                                      | rust-analyzer                      | CodeLLDB                  | `cargo test`, nextest             |    ✓    |   Linux    |
| <img src="src/ui/brands/cpp.svg" width="16" height="16" alt="">&nbsp;&nbsp;C،&nbsp;C++&lrm;                                                                                                                                           | clangd                             | lldb-dap, GDB             | CTest                             |         |   Linux    |
| <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/brands/dotnet_dark.svg"><img src="src/ui/brands/dotnet.svg" width="16" height="16" alt=""></picture>&nbsp;&nbsp;C#&lrm;                                          | Roslyn, csharp-ls                  | netcoredbg                | xUnit, NUnit, MSTest              |    ✓    |     ✓      |
| <img src="src/ui/brands/php.svg" width="16" height="16" alt="">&nbsp;&nbsp;PHP                                                                                                                                                        | Intelephense, PHPantom, Phpactor   | Xdebug                    | PHPUnit, Pest                     |    ✓    |            |
| <img src="src/ui/brands/ruby.svg" width="16" height="16" alt="">&nbsp;&nbsp;Ruby                                                                                                                                                      | Ruby LSP, Solargraph               | rdbg                      | Minitest, RSpec                   |    ✓    |            |
| <img src="src/ui/brands/swift.svg" width="16" height="16" alt="">&nbsp;&nbsp;Swift                                                                                                                                                    | sourcekit-lsp                      | lldb-dap                  | XCTest, Swift Testing             |    ✓    |            |

أكثر من 60 لغة إجمالًا، منها Vue وSvelte وAstro وDart وScala وElixir وZig وLua وSQL: راجع [القائمة الكاملة](https://openidea.sh/en/languages/index#support-matrix).

| المجال          | أطر العمل والمنصات                                           |
| --------------- | ------------------------------------------------------------ |
| JVM             | Spring, Micronaut, JAX-RS, MyBatis                           |
| Python          | Django, Flask, FastAPI, Jupyter                              |
| الويب           | React, Vue, Angular, Svelte, Astro, Express, NestJS, Fastify |
| PHP, Ruby       | Laravel, Symfony, Rails                                      |
| &lrm;.NET       | ASP.NET Core, Aspire, EF Core                                |
| الهواتف والألعاب | Android مع معاينة Compose، وFlutter، وUnity، وGodot          |

## الأدوات المدمجة

| الأداة          | أبرز الميزات                                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| البحث          | البحث في كل مكان (Search Everywhere)، والبحث والاستبدال البنيوي، ونقاط نهاية HTTP حسب المسار                                            |
| المصحح         | نقاط توقف شرطية، وقيم ضمن السطر، والارتباط بعملية؛ ولـ JVM إعادة تحميل الأصناف وتتبع Stream وتحليل الكومة (heap)                         |
| Git            | إيداعات جزئية، وقوائم تغييرات، ورف (shelf)، وrebase تفاعلي، ودمج ثلاثي، وسجل محلي                                                       |
| GitHub         | مراجعة طلبات السحب والتعليق عليها وإنشاؤها                                                                                             |
| قواعد البيانات | PostgreSQL وMySQL وSQL Server وOracle وSQLite وClickHouse وSnowflake وDuckDB؛ وخطط الاستعلام، ومخططات ER، والربط بين قواعد بيانات مختلفة |
| عميل HTTP      | يشغّل ملفات <code dir="ltr">.http</code> بصيغة IntelliJ                                                                                 |
| الحاويات       | Docker وDocker Compose                                                                                                                 |
| خرائط المفاتيح | IntelliJ IDEA وVS Code وEclipse؛ ووضع Vim يقرأ <code dir="ltr">.ideavimrc</code>                                                       |
| الإضافات        | نحو 400 إضافة في [المتجر](https://openidea.sh/plugins)، تعمل في بيئة WebAssembly معزولة                                                |

## وكلاء البرمجة

<table>
  <tr>
    <td align="center" width="160"><img src="src/ui/openidea/agents/claude.svg" width="28" height="28" alt=""><br>Claude Code</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="28" height="28" alt=""></picture><br>Codex</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="28" height="28" alt=""></picture><br>GitHub Copilot</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="28" height="28" alt=""></picture><br>Antigravity</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/gemini.svg" width="28" height="28" alt=""><br>Gemini CLI</td>
  </tr>
  <tr>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="28" height="28" alt=""></picture><br>Cursor</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="28" height="28" alt=""></picture><br>OpenCode</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="28" height="28" alt=""></picture><br>Kimi CLI</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/qwen.svg" width="28" height="28" alt=""><br>Qwen Code</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/kiro.svg" width="28" height="28" alt=""><br>Kiro</td>
  </tr>
  <tr>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="28" height="28" alt=""></picture><br>Qoder</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="28" height="28" alt=""></picture><br>CodeBuddy</td>
    <td align="center" width="160"><img src="src/ui/openidea/agents/vibe.svg" width="28" height="28" alt=""><br>Mistral Vibe</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="28" height="28" alt=""></picture><br>Goose</td>
    <td align="center" width="160"><picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/auggie_dark.svg"><img src="src/ui/openidea/agents/auggie.svg" width="28" height="28" alt=""></picture><br>Auggie</td>
  </tr>
</table>

يُدعم أيضًا Hermes Agent وJcode وOMP، وأي وكيل آخر يستخدم [Agent Client Protocol](https://agentclientprotocol.com). راجع [دليل الإعداد](https://openidea.sh/en/guide/agents#supported-agents).

| الميزة                                                          | الوصف                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| مهام متوازية                                                    | تشغيل كل مهمة في Git worktree جديد أو في نسخة العمل الحالية               |
| حالة المهام                                                     | معرفة المهام الجارية أو التي تنتظر ردًا أو الجاهزة للمراجعة                |
| مراجعة الفروق                                                   | مراجعة تغييرات المهمة كاملة أو جولتها الأخيرة، وإرسال التعليقات إلى الوكيل |
| التراجع                                                         | العودة إلى رسالة سابقة، مع استعادة الملفات التي غيّرها الوكيل              |
| مقارنة النماذج                                                  | إرسال طلب واحد إلى ما يصل إلى ثمانية نماذج ومقارنة النتائج جنبًا إلى جنب   |
| تبديل الوكيل                                                    | متابعة المحادثة مع وكيل آخر                                               |
| استيراد الجلسات                                                 | متابعة جلسة بدأتها في الطرفية                                             |
| [Swarm](https://openidea.sh/en/guide/agents#swarms)             | يوزّع منسّق المهمة على عدة وكلاء، على هذا الجهاز أو على أجهزة أخرى عبر SSH   |
| [الأتمتة](https://openidea.sh/en/guide/agents#agent-automations) | تشغيل المهام وفق جدول cron دون خدمة سحابية                                |
| [الهاتف](https://openidea.sh/en/guide/remote/mobile)            | متابعة المهام والرد على الوكلاء من iOS أو Android (نسخة معاينة)            |

## التطوير عن بُعد

تعمل الفهرسة وخوادم اللغات وعمليات البناء والوكلاء على الجهاز الذي توجد فيه الشيفرة.

| طريقة الاتصال                                                     | ملاحظات                                         |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| [SSH](https://openidea.sh/en/guide/remote/ssh)                   | مضيفات Linux وmacOS وWindows                   |
| WSL                                                              | يفتح التوزيعة مباشرة دون SSH                   |
| [حاويات التطوير](https://openidea.sh/en/guide/remote/containers) | يستخدم ملف `devcontainer.json` الخاص بالمشروع  |
| [نظير إلى نظير](https://openidea.sh/en/guide/remote/p2p)         | الوصول إلى مضيفات Linux وmacOS خلف NAT دون VPN |
| [المتصفح](https://openidea.sh/en/guide/web-server)               | يُقدَّم من جهازك الخاص                            |
| [iOS وAndroid](https://openidea.sh/en/guide/remote/mobile)       | متابعة مهام الوكلاء والرد عليها؛ نسخة معاينة    |

## الأداء

فتح مشروع [freqtrade](https://github.com/freqtrade/freqtrade) (Python، نحو 770 ملفًا):

|                            |         OpenIDEA | IntelliJ IDEA 2026.2.3 |
| -------------------------- | ---------------: | ---------------------: |
| ظهور نافذة المشروع         |  &lrm;0.9 s&lrm; |        &lrm;3.1 s&lrm; |
| الجاهزية (استقرار المعالج) |  &lrm;1.1 s&lrm; |       &lrm;13.2 s&lrm; |
| الذاكرة (كل العمليات)      | &lrm;169 MB&lrm; |      &lrm;2011 MB&lrm; |

ذاكرة تخزين مؤقت جاهزة، ووسيط 5 مرات تشغيل، وإعدادات افتراضية، وWindows 11، ومعالج AMD من 32 نواة، وذاكرة &lrm;62 GB&lrm;. يحلّل IDEA شيفرة Python بعمق أكبر، لذا يختلف مقدار العمل المنجز قبل الجاهزية. الطريقة والبرامج النصية: [`perf/compare`](perf/compare).

## الترخيص

المشروع مرخّص بموجب [Apache 2.0](LICENSE). لا يرتبط المشروع بشركة JetBrains، وIntelliJ IDEA علامة تجارية لشركة JetBrains s.r.o.

</div>
