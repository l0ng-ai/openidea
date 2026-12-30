<p align="center">
  <a href="https://openidea.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
      <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="80">
    </picture>
  </a>
</p>

<h3 align="center">One IDE. Every Stack. Anywhere.</h3>

<p align="center" dir="rtl">بيئة تطوير مفتوحة المصدر لكل التقنيات، وعلى أي جهاز.</p>

<p align="center">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><img src="https://img.shields.io/github/v/release/l0ng-ai/openidea?style=flat-square" alt="Release"></a>
  <a href="https://discord.gg/AsZqMgxZm"><img src="https://img.shields.io/badge/Discord-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square" alt="Apache 2.0"></a>
</p>

<p align="center" dir="rtl">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest">التنزيل</a> ·
  <a href="https://openidea.sh/en/introduction">التوثيق</a> ·
  <a href="https://openidea.sh/plugins">الإضافات</a> ·
  <a href="https://openidea.sh/en/roadmap">خارطة الطريق</a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · العربية</sub>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

<div dir="rtl">

OpenIDEA بيئة تطوير شاملة بنواة مكتوبة بلغة Rust. اكتب الواجهة الأمامية والخلفية وتطبيق الهاتف وSQL في نافذة واحدة. سلّم العمل إلى فريق من وكلاء البرمجة، واحتفظ بالمشروع على جهاز بعيد، وتابعه من هاتفك. تعمل على macOS وWindows وLinux.

## التثبيت

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

نزّل حزم Windows وLinux وmacOS من [أحدث إصدار](https://github.com/l0ng-ai/openidea/releases/latest)، وتتوفر كلها لمعماريتي x64 وarm64. خرائط مفاتيح IntelliJ IDEA وVS Code وEclipse وVim مدمجة، ويمكنك [استيراد إعداداتك](https://openidea.sh/en/guide/migrate).

## التطوير الشامل

اكتب `POST /api/users` في Search Everywhere لفتح الدالة التي تعالج الطلب، في Spring وFastAPI وDjango وLaravel وASP.NET Core وExpress وNestJS وGo. أنشئ طلبًا من المسار، وتوقّف عند نقطة توقف، ثم اطّلع على الصف الذي كُتب.

يكمل عميل قواعد البيانات استعلامات SQL وفق مخططك، ويتيح تعديل النتائج في مكانها. ويمكن لجملة `SELECT` واحدة أن تربط جداول من PostgreSQL وClickHouse وSQLite:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/db-dark.webp">
    <img src=".github/assets/readme/db-light.webp" alt="استعلام يربط جداول من ثلاث قواعد بيانات مع نتائجه" width="100%">
  </picture>
</p>

<table>
  <tr>
    <th align="right">الواجهة الأمامية</th>
    <td>TypeScript, React, Vue, Angular, Svelte, Next.js, Astro</td>
  </tr>
  <tr>
    <th align="right">الواجهة الخلفية</th>
    <td>Java, Kotlin, Go, C++, Python, C#, PHP, Ruby, Rust</td>
  </tr>
  <tr>
    <th align="right">تطبيقات الهاتف</th>
    <td>Android (Compose), Flutter (hot reload), Swift</td>
  </tr>
  <tr>
    <th align="right">قواعد البيانات</th>
    <td>PostgreSQL, MySQL, SQL Server, Oracle, SQLite, ClickHouse, MongoDB</td>
  </tr>
</table>

إعادة الهيكلة والاختبارات والتغطية وتحليل الأداء وGit وطلبات السحب على GitHub وDocker كلها مدمجة. وتدعم أكثر من 60 لغة؛ [اطّلع على ما تقدمه كل لغة](https://openidea.sh/en/languages/index).

## وكلاء البرمجة

استخدم الوكلاء الذين تشترك فيهم أصلًا. يعمل نحو 20 وكيلًا مباشرة، منهم Claude Code وCodex وGemini CLI وGitHub Copilot وCursor، ويمكن إضافة أي وكيل يدعم [ACP](https://agentclientprotocol.com). تشغّلهم OpenIDEA بحساباتك أنت.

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

### سلّم مهمة كبيرة إلى Swarm

اشرح الهدف للمنسّق، فيقسّم العمل ويكلّف ما يصل إلى ثمانية وكلاء في الوقت نفسه، ثم تُراجع فروعهم قبل دمجها. يمكن أن يستخدم الأعضاء وكلاء ونماذج مختلفة، وأن يعملوا على أجهزة أخرى عبر SSH. [دليل Swarm](https://openidea.sh/en/guide/agents#swarms)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/swarm-dark.webp">
    <img src=".github/assets/readme/swarm-light.webp" alt="مهام Swarm المفتوحة ومن يتولاها وحالة المراجعة" width="100%">
  </picture>
</p>

### قارن النماذج في المهمة نفسها

أرسل طلبًا واحدًا إلى ما يصل إلى ثمانية نماذج، يعمل كل منها في Git worktree مستقل. يقارن وكيل محكّم النتائج، بما فيها الاختبارات والبناء وفحص الشيفرة. اقبل ما يعجبك، وتراجع عنه إن غيّرت رأيك.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/compare-dark.webp">
    <img src=".github/assets/readme/compare-light.webp" alt="بطاقة تقييم تقارن ثلاثة حلول لمهمة واحدة" width="100%">
  </picture>
</p>

### القرار لك

- **راجع حسب المهمة أو الجولة أو التغيير الواحد.** علّق على أسطر الفروق وأعدها إلى الوكيل.
- **عُد إلى أي رسالة.** وتُستعاد أيضًا الملفات التي غيّرها الوكيل بعدها.
- **بدّل الوكيل في منتصف العمل.** ابدأ مع Claude Code وأكمل مع Codex مع الاحتفاظ بالمحادثة. ويمكن استيراد الجلسات التي بدأت في الطرفية.
- **جدول الأعمال المتكررة.** شغّل طلبًا كل صباح باستخدام cron على حاسوبك أو على مضيف بعيد، دون خدمة سحابية.
- **اعرف أين تُنفق الرموز.** اطّلع على الاستهلاك والزمن واستدعاءات الأدوات في كل جولة، أو صدّرها كتتبعات OpenTelemetry.

## التطوير عن بُعد

افتح المشروع عبر [SSH](https://openidea.sh/en/guide/remote/ssh) أو في WSL أو في [حاوية تطوير](https://openidea.sh/en/guide/remote/containers) أو عبر [اتصال مباشر بين الأجهزة](https://openidea.sh/en/guide/remote/p2p) لا يحتاج إلى VPN. تعمل الفهرسة وخوادم اللغات والبناء والوكلاء بجوار الشيفرة. أغلق حاسوبك المحمول وسيستمر العمل، ثم اتصل من حاسوب آخر بالطرفيات والجلسات نفسها.

## على هاتفك

امسح الرمز لربط [تطبيق iOS أو Android](https://openidea.sh/en/guide/remote/mobile) بحاسوبك. سترى المشروع نفسه والطرفيات والوكلاء، بما في ذلك التعديلات غير المحفوظة. وافق على أمر، أو أجب عن سؤال، أو ابدأ مهمة جديدة. ويمكن للهاتف الاتصال مباشرة بخادم بعيد وحاسوبك مغلق. التطبيقات في مرحلة المعاينة.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/mobile-dark.webp">
    <img src=".github/assets/readme/mobile-light.webp" alt="تطبيق الهاتف يعرض قائمة المهام والموافقة على أمر وسؤالًا من وكيل" width="88%">
  </picture>
</p>

## الأداء

عند فتح [freqtrade](https://github.com/freqtrade/freqtrade)، وهو مشروع Python من نحو 770 ملفًا:

| ظهور النافذة | الجاهزية للعمل | الذاكرة لكل العمليات |   الإغلاق   |
| :----------: | :------------: | :------------------: | :-------: |
|  **0.9 s**   |   **1.1 s**    |      **169 MB**      | **0.3 s** |

وسيط 5 مرات تشغيل بذاكرة تخزين مؤقت جاهزة، على Windows 11 بمعالج AMD من 32 نواة وذاكرة 62 GB. [شغّل الاختبار بنفسك](perf/compare).

## الإضافات

ثبّت دعم اللغات وأطر العمل ونوافذ الأدوات وقواعد البيانات والسمات من [المتجر](https://openidea.sh/plugins). تعمل الإضافات في بيئة WebAssembly معزولة، ولا تستخدم إلا ما تسمح به. لكتابة إضافة، ابدأ من [دليل Rust SDK](https://openidea.sh/en/plugins/quickstart). واجهة API للإضافات في مرحلة المعاينة.

## المجتمع

اطرح أسئلتك وشارك ملاحظاتك على [Discord](https://discord.gg/AsZqMgxZm)، وتابع التطوير على [X](https://x.com/l0ng_ai).

## الترخيص

تُنشر OpenIDEA برخصة [Apache License 2.0](LICENSE). وترد موارد الأطراف الأخرى في [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

</div>
