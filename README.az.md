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
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.tr.md">Türkçe</a> · Azərbaycanca · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="#yüklə"><b>Yüklə</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Vebsayt</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Sənədlər</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">Plaginlər</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## Yüklə

| Platforma        | Yüklə                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                                    |
| **Windows**      | [EXE · MSI · Portativ versiya][desktop]                                                             |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                                     |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) (sınaq versiyası)                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) (sınaq versiyası) |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

Bütün masaüstü platformalar üçün x64 və ARM64 versiyaları mövcuddur.

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[Bütün buraxılışlar](https://github.com/l0ng-ai/openidea/releases) · [Quraşdırma təlimatı](https://openidea.sh/en/guide/install) · [Parametrləri idxal et](https://openidea.sh/en/guide/migrate)

## İmkanlar

OpenIDEA nüvəsi Rust dilində yazılmış yüngül, açıq mənbəli proqramlaşdırma mühitidir. IntelliJ IDEA ilə işləmisinizsə, klaviatura qısayolları, alət pəncərələri və Search Everywhere funksiyası sizə tanış gələcək. VS Code, Eclipse və Vim üçün də düymə sxemləri var.

- **60-dan çox dil** — Java, Kotlin, Go, Rust, Python, TypeScript, C#, PHP, Swift və [digər dillər](https://openidea.sh/en/languages/index).
- **Kod yazmağa kömək** — Kodun tamamlanması, kod daxilində naviqasiya, yoxlamalar, sürətli düzəlişlər və refaktorinq.
- **İşə salma və sazlama** — Dayanma nöqtələri, testlərin icrası, kodun testlərlə əhatəsinin ölçülməsi və profilləmə.
- **Daxili alətlər** — Git, GitHub birləşdirmə sorğuları, Docker, terminal, HTTP müştərisi və verilənlər bazası müştərisi.
- **Uzaqdan proqramlaşdırma** — Layihələri SSH və ya P2P bağlantısı ilə, WSL-də və ya proqramlaşdırma konteynerlərində açın.
- **Mobil tətbiq** — Layihələrə, terminallara və agentlərə telefonunuzdan daxil olun.
- **Plaginlər** — [Mağazadan](https://openidea.sh/plugins) quraşdırdığınız plaginlər təcrid olunmuş WebAssembly mühitində işləyir.

## Proqramlaşdırma agentləri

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

Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor və OpenCode ilə işləmək üçün mövcud hesablarınızdan istifadə edin. [ACP](https://agentclientprotocol.com) protokolunu dəstəkləyən istənilən agenti də əlavə edə bilərsiniz.

- **Swarm** — Məqsədinizi koordinatora bildirin. O, işi səkkizədək agent arasında bölüşdürür və budaqlar birləşdirilməzdən əvvəl kodun nəzərdən keçirilməsini təşkil edir.
- **Müqayisə** — Eyni sorğunu bir neçə modelə göndərin. Hər model ayrıca Git iş ağacında işləyir. Nəticələri müqayisə edib istədiyiniz həlli seçin.
- **Baxış** — Dəyişiklikləri tapşırıq üzrə və ya söhbətin hər addımı üçün ayrıca nəzərdən keçirin, sətirlərə şərh yazın və ayrı-ayrı dəyişiklikləri geri qaytarın.
- **Agentin dəyişdirilməsi** — Claude Code ilə başladığınız söhbəti Codex ilə davam etdirin.
- **Planlaşdırma** — Tapşırıqları öz kompüterinizdə və ya uzaq kompüterdə müntəzəm olaraq işə salın.

[Agentlər haqqında ətraflı →](https://openidea.sh/en/guide/agents)

## Uzaqdan proqramlaşdırma

Kodu uzaq kompüterdə saxlayın. Dil serverlərini və agentləri orada işə salın, layihəni də orada yığın. Noutbukun qapağını bağlasanız belə, iş davam edir.

Başqa kompüterdən yenidən qoşulub eyni terminallara və agent sessiyalarına qayıda bilərsiniz. OpenIDEA Mobile ilə birbaşa serverə qoşularaq əmrləri təsdiqləyə, sualları cavablandıra və yeni tapşırıqlar verə bilərsiniz.

[SSH](https://openidea.sh/en/guide/remote/ssh) · [Proqramlaşdırma konteynerləri](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [Mobil tətbiq](https://openidea.sh/en/guide/remote/mobile)

## Performans testi

Təxminən 770 fayldan ibarət [freqtrade](https://github.com/freqtrade/freqtrade) adlı Python layihəsinin açılış və bağlanış göstəriciləri.

| Pəncərənin açılması | Prosessor yükünün sabitləşməsi | Yaddaş (USS) |   Çıxış   |
| :-----------------: | :----------------------------: | :----------: | :-------: |
|      **0.9 s**      |           **1.1 s**            |  **169 MB**  | **0.3 s** |

Testlər Windows 11, 32 nüvəli AMD prosessoru və 62 GB operativ yaddaşı olan kompüterdə aparılıb. Göstəricilər keş doldurulduqdan sonra aparılan beş ölçmənin medianıdır. Yaddaş sərfiyyatına bütün alt proseslər daxildir.

[Testi özünüz keçirin →](perf/compare)

## Sənədlər

Təlimatlar, dəstəklənən dillər və sazlama seçimləri üçün [openidea.sh](https://openidea.sh/en/introduction) saytına baxın.

Plagin hazırlamaq istəyirsiniz? [Rust SDK üzrə başlanğıc təlimatından](https://openidea.sh/en/plugins/quickstart) başlayın. Plagin API-si hələ sınaq mərhələsindədir.

## Layihəyə töhfə

Birləşdirmə sorğusu göndərməzdən əvvəl [töhfə vermək üçün təlimatı](CONTRIBUTING.md) oxuyun.

[Proqramlaşdırma mühitinin qurulması](https://openidea.sh/en/contribute/setup) · [Xəta bildir](https://github.com/l0ng-ai/openidea/issues) · [Təhlükəsizlik siyasəti](SECURITY.md)

## Lisenziya

[Apache 2.0](LICENSE) · [Üçüncü tərəflərin lisenziyaları](THIRD_PARTY_LICENSES.md)

---

**İcmamıza qoşulun** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)
