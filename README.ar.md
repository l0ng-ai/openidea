<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center">
  One IDE. Every Stack. Anywhere.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · العربية · <a href="README.uk.md">Українська</a>
</p>

<p align="center" dir="rtl">
  <a href="#التنزيل"><b>التنزيل</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">الموقع</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">التوثيق</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">الإضافات</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

<div dir="rtl">

## التنزيل

| المنصة           | التنزيل                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                                 |
| **Windows**      | [EXE · MSI · نسخة محمولة][desktop]                                                               |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                                  |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) (نسخة تجريبية)                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) (نسخة تجريبية) |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

تتوفر إصدارات سطح المكتب لجميع الأنظمة بمعماريتَي x64 وARM64.

<div dir="ltr">

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

</div>

[جميع الإصدارات](https://github.com/l0ng-ai/openidea/releases) · [دليل التثبيت](https://openidea.sh/en/guide/install) · [استيراد الإعدادات](https://openidea.sh/en/guide/migrate)

## الميزات

OpenIDEA بيئة تطوير متكاملة خفيفة ومفتوحة المصدر، نواتها مكتوبة بلغة Rust. إذا سبق لك استخدام IntelliJ IDEA فستألف اختصارات لوحة المفاتيح ونوافذ الأدوات وميزة Search Everywhere. تتوفر أيضًا اختصارات VS Code وEclipse وVim.

- **أكثر من 60 لغة** — منها Java وKotlin وGo وRust وPython وTypeScript وC# وPHP وSwift [وغيرها](https://openidea.sh/en/languages/index).
- **المساعدة في كتابة الشيفرة** — الإكمال التلقائي والتنقل بين التعريفات وفحص الشيفرة والإصلاحات السريعة وإعادة الهيكلة.
- **التشغيل وتصحيح الأخطاء** — نقاط التوقف وتشغيل الاختبارات وقياس تغطية الشيفرة وتحليل الأداء.
- **أدوات مدمجة** — Git وطلبات السحب على GitHub وDocker وطرفية وعميل HTTP وعميل لقواعد البيانات.
- **التطوير عن بُعد** — افتح المشاريع عبر SSH أو اتصال مباشر بين جهازين، أو داخل WSL أو حاويات التطوير.
- **تطبيق الهاتف** — تابع مشاريعك وجلسات الطرفية والوكلاء من هاتفك.
- **الإضافات** — ثبّت الإضافات من [المتجر](https://openidea.sh/plugins). تعمل كل إضافة في بيئة WebAssembly معزولة.

## وكلاء البرمجة

<p align="center">
  <img src="src/ui/openidea/agents/claude.svg" width="26" height="26" alt="Claude Code" title="Claude Code"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/codex_dark.svg"><img src="src/ui/openidea/agents/codex.svg" width="26" height="26" alt="Codex" title="Codex"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/gemini.svg" width="26" height="26" alt="Gemini CLI" title="Gemini CLI"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/copilot_dark.svg"><img src="src/ui/openidea/agents/copilot.svg" width="26" height="26" alt="GitHub Copilot" title="GitHub Copilot"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/cursor_dark.svg"><img src="src/ui/openidea/agents/cursor.svg" width="26" height="26" alt="Cursor" title="Cursor"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/antigravity-acp_dark.svg"><img src="src/ui/openidea/agents/antigravity-acp.svg" width="26" height="26" alt="Antigravity" title="Antigravity"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/opencode_dark.svg"><img src="src/ui/openidea/agents/opencode.svg" width="26" height="26" alt="OpenCode" title="OpenCode"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/qwen.svg" width="26" height="26" alt="Qwen Code" title="Qwen Code"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/kimi_dark.svg"><img src="src/ui/openidea/agents/kimi.svg" width="26" height="26" alt="Kimi CLI" title="Kimi CLI"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/kiro.svg" width="26" height="26" alt="Kiro" title="Kiro"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/goose_dark.svg"><img src="src/ui/openidea/agents/goose.svg" width="26" height="26" alt="Goose" title="Goose"></picture> &nbsp;&nbsp;
  <img src="src/ui/openidea/agents/vibe.svg" width="26" height="26" alt="Mistral Vibe" title="Mistral Vibe"> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/qoder_dark.svg"><img src="src/ui/openidea/agents/qoder.svg" width="26" height="26" alt="Qoder" title="Qoder"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="src/ui/openidea/agents/trae_dark.svg"><img src="src/ui/openidea/agents/trae.svg" width="26" height="26" alt="TRAE" title="TRAE"></picture> &nbsp;&nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/agents/codebuddy-code_dark.svg"><img src="src/ui/openidea/agents/codebuddy-code.svg" width="26" height="26" alt="CodeBuddy" title="CodeBuddy"></picture>
</p>

استخدم حساباتك الحالية مع Claude Code وCodex وGemini CLI وGitHub Copilot وCursor وOpenCode. يمكنك أيضًا إضافة أي وكيل يدعم بروتوكول [ACP](https://agentclientprotocol.com).

- **Swarm** — حدّد الهدف للمنسّق ليوزّع العمل على ما يصل إلى ثمانية وكلاء ويرتّب لمراجعة التغييرات قبل دمج الفروع.
- **المقارنة** — أرسل الطلب نفسه إلى عدة نماذج يعمل كل منها في شجرة عمل مستقلة في Git. قارن النتائج واختر الحل الذي يناسبك.
- **المراجعة** — استعرض التغييرات لكل مهمة أو جولة محادثة، وعلّق على الفروق بين الملفات وتراجع عن أي تعديل على حدة.
- **تبديل الوكيل** — ابدأ المحادثة مع Claude Code ثم واصلها مع Codex دون أن تفقد سجلّها.
- **الجدولة** — شغّل المهام المتكررة على جهازك أو على جهاز بعيد.

[المزيد عن وكلاء البرمجة ←](https://openidea.sh/en/guide/agents)

## التطوير عن بُعد

احتفظ بالشيفرة على جهاز بعيد وشغّل عليه خوادم اللغات وعمليات البناء والوكلاء. يستمر العمل على الجهاز البعيد حتى بعد إغلاق غطاء حاسوبك المحمول.

اتصل من حاسوب آخر للعودة إلى جلسات الطرفية والوكلاء نفسها. يتيح لك OpenIDEA Mobile الاتصال بالخادم مباشرةً للموافقة على الأوامر والإجابة عن الأسئلة وبدء مهام جديدة.

[SSH](https://openidea.sh/en/guide/remote/ssh) · [حاويات التطوير](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [تطبيق الهاتف](https://openidea.sh/en/guide/remote/mobile)

## اختبار الأداء

قِسنا الأداء عند فتح [freqtrade](https://github.com/freqtrade/freqtrade)، وهو مشروع بلغة Python يضم نحو 770 ملفًا.

| ظهور النافذة | استقرار استخدام المعالج | الذاكرة (USS) |  الخروج   |
| :----------: | :---------------------: | :-----------: | :-------: |
|  **0.9 s**   |        **1.1 s**        |  **169 MB**   | **0.3 s** |

تمثّل الأرقام وسيط خمس عمليات تشغيل بعد تهيئة ذاكرة التخزين المؤقت على جهاز يعمل بنظام Windows 11 بمعالج AMD ذي 32 نواة وذاكرة بسعة 62 غيغابايت. يشمل استهلاك الذاكرة جميع العمليات الفرعية.

[شغّل الاختبار بنفسك ←](perf/compare)

## التوثيق

تجد على [openidea.sh](https://openidea.sh/en/introduction) أدلة الاستخدام وتفاصيل دعم اللغات وخيارات الإعداد.

هل تريد تطوير إضافة؟ ابدأ من [دليل البدء السريع لحزمة Rust SDK](https://openidea.sh/en/plugins/quickstart). لا تزال واجهة برمجة الإضافات في المرحلة التجريبية.

## المساهمة

يرجى قراءة [دليل المساهمة](CONTRIBUTING.md) قبل فتح طلب سحب.

[إعداد بيئة التطوير](https://openidea.sh/en/contribute/setup) · [الإبلاغ عن خطأ](https://github.com/l0ng-ai/openidea/issues) · [سياسة الأمان](SECURITY.md)

## الترخيص

[Apache 2.0](LICENSE) · [تراخيص الجهات الخارجية](THIRD_PARTY_LICENSES.md)

---

**انضم إلى مجتمعنا** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)

</div>
