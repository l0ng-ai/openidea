<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src-tauri/icons/source/openidea-wordmark-dark.svg">
    <img src="src-tauri/icons/source/openidea-wordmark.svg" alt="OpenIDEA" height="56">
  </picture>
</p>

<p align="center" dir="rtl">
  بيئة التطوير التي تعرفها، أُعيد بناؤها بلغة Rust.
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · العربية
</p>

<p align="center" dir="rtl">
  <a href="https://github.com/l0ng-ai/openidea/releases/latest"><b>التنزيل</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">الموقع</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">التوثيق</a>
  &nbsp;·&nbsp;
  <a href="#قياس-الأداء">قياس الأداء</a>
  &nbsp;·&nbsp;
  <a href="#الإضافات">الإضافات</a>
  &nbsp;·&nbsp;
  <a href="#المجتمع">المجتمع</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

<div dir="rtl">

يقدّم OpenIDEA أسلوب العمل في IntelliJ IDEA (اختصارات لوحة المفاتيح، ونوافذ الأدوات،
وعادة البحث في كل شيء) في تطبيق أصلي (native) نواته مكتوبة بلغة Rust.

محرر، وتحليل للشيفرة (code insight)، ومصحح أخطاء (debugger)، وGit، وطرفية (terminal)،
وعميل لقواعد البيانات وآخر لـ HTTP، لأكثر من 60 لغة. تتوفر نسخ لأنظمة macOS وWindows وLinux.

على macOS يمكنك أيضًا تثبيته باستخدام Homebrew:

</div>

```bash
brew install --cask l0ng-ai/tap/openidea
```

<div dir="rtl">

## الرعاة

<table>
  <tr>
    <td width="180" align="center"><a href="https://openidea.hualong-ai.com/"><img src=".github/assets/hualong.png" alt="HuaLongAI" width="150"></a></td>
    <td>شكرًا لـ <strong>HuaLongAI</strong> على رعاية هذا المشروع!<br>HuaLongAI خدمة وسيطة (relay) مستقرة وفعّالة لواجهات API الخاصة بنماذج Codex وDeepSeek وClaude، توفّر وصولًا مباشرًا بنسبة 100% إلى المصادر الرسمية، ونماذج غير منقوصة، ومستوى خدمة (SLA) يتجاوز متوسطه 99.2%. وتقدّم فوترة شفافة على مستوى الرمز (token) يمكنك التحقق منها سطرًا بسطر، إضافة إلى عقود للمؤسسات وفواتير. <a href="https://openidea.hualong-ai.com/">سجّل عبر OpenIDEA لتحصل على رصيد مجاني بقيمة دولارين ($2).</a></td>
  </tr>
</table>

## قياس الأداء

فتح مشروع [freqtrade](https://github.com/freqtrade/freqtrade) (بلغة Python، نحو 770 ملفًا)
مع ذاكرة تخزين مؤقت جاهزة (warm caches)، ووسيط 5 مرات تشغيل:

|                              | OpenIDEA              | IntelliJ IDEA 2026.2.3 |
| ---------------------------- | --------------------- | ---------------------- |
| ظهور النافذة مع المشروع      | **0.9 s**             | 3.1 s                  |
| الجاهزية (استقرار المعالج)   | **1.1 s**             | 13.2 s                 |
| الذاكرة (USS، لكل العمليات)  | **169 MB**            | 2011 MB                |
| وقت المعالج حتى الجاهزية     | **2.4 s**             | 47.9 s                 |
| استهلاك المعالج في وضع الخمول | **4 %** من نواة واحدة | 7 % من نواة واحدة      |
| الإغلاق                        | **0.3 s**             | 5.9 s                  |

بناء إصدار (release build) من OpenIDEA من الفرع `main`، وIDEA بالإعدادات والإضافات الافتراضية، على
Windows 11، بمعالج AMD من 32 نواة، وذاكرة RAM بسعة 62 GB.
يحلّل IDEA شيفرة Python بعمق أكبر، لذا لا تعني "الجاهزية" القدر نفسه من العمل لدى
الطرفين. يُقاس كلاهما من الخارج بالطريقة نفسها: راجع
[`perf/compare`](perf/compare) لتشغيل القياس على جهازك ومشاريعك.

## الإضافات

توفّر الإضافات (plugins) إجراءات، وإكمالًا تلقائيًا، وإصلاحات سريعة، ونوافذ أدوات، ومحررات مخصصة،
وسمات، وأيقونات للملفات، ولغات. وتعمل بوصفها مكوّنات WebAssembly معزولة (sandboxed)؛
أما السمات وسمات الأيقونات واللغات فلا تحتاج إلى أي شيفرة إطلاقًا.

ثبّتها من Settings › Plugins، أو ابدأ إضافتك الخاصة بالأمر
`openidea-plugin new`، وراجع [كتابة إضافات OpenIDEA](https://openidea.sh/en/plugins).
واجهة برمجة الإضافات (plugin API) ما زالت في مرحلة المعاينة.

## المجتمع

- [Discord](https://discord.gg/AsZqMgxZm): للأسئلة والملاحظات وأخبار الإصدارات.
- مجموعة QQ (المعرّف `959996167`)، امسح الرمز للانضمام:

  <img src=".github/assets/qq-group-qr.png" alt="رمز QR لمجموعة OpenIDEA على QQ" width="200">

- مجموعة WeChat: امسح الرمز للانضمام:

  <img src=".github/assets/wechat-group-9.png" alt="رمز QR لمجموعة WeChat" width="200">

- المساهمة: راجع [CONTRIBUTING.md](CONTRIBUTING.md) و[توثيق المساهمين](https://openidea.sh/en/contribute/setup).

## الترخيص

[Apache 2.0](LICENSE). الأصول المضمّنة من أطراف ثالثة مذكورة في [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md).

<sub>لا يرتبط المشروع بشركة JetBrains. IntelliJ IDEA علامة تجارية لشركة JetBrains s.r.o.</sub>

</div>
