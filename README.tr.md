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
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · Türkçe · <a href="README.az.md">Azərbaycanca</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.ar.md">العربية</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <a href="#i%CC%87ndir"><b>İndir</b></a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh">Web sitesi</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/en/introduction">Belgeler</a>
  &nbsp;·&nbsp;
  <a href="https://openidea.sh/plugins">Eklentiler</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/AsZqMgxZm">Discord</a>
  &nbsp;·&nbsp;
  <a href="https://x.com/l0ng_ai">X</a>
</p>

https://github.com/user-attachments/assets/234dd54c-1255-4b3a-b35c-533d78d737c0

## İndir

| Platform         | İndir                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------- |
| **macOS**        | [Apple Silicon · Intel][desktop]                                                             |
| **Windows**      | [EXE · MSI · Taşınabilir sürüm][desktop]                                                     |
| **Linux**        | [AppImage · DEB · RPM][desktop]                                                              |
| **iOS / iPadOS** | [TestFlight](https://testflight.apple.com/join/AnGmv4mr) (önizleme)                          |
| **Android**      | [ARM64 APK](https://github.com/l0ng-ai/openidea/releases?q=%22OpenIDEA+Mobile%22) (önizleme) |

[desktop]: https://github.com/l0ng-ai/openidea/releases/latest

Tüm masaüstü platformları için x64 ve ARM64 sürümleri mevcuttur.

```sh
# macOS
brew install --cask l0ng-ai/tap/openidea
```

[Tüm sürümler](https://github.com/l0ng-ai/openidea/releases) · [Kurulum kılavuzu](https://openidea.sh/en/guide/install) · [Ayarları içe aktar](https://openidea.sh/en/guide/migrate)

## Özellikler

OpenIDEA, çekirdeği Rust ile yazılmış hafif ve açık kaynaklı bir IDE’dir. IntelliJ IDEA kullandıysanız klavye kısayolları, araç pencereleri ve Search Everywhere size tanıdık gelecektir. VS Code, Eclipse ve Vim için de tuş eşlemeleri hazırdır.

- **60’tan fazla dil** — Java, Kotlin, Go, Rust, Python, TypeScript, C#, PHP, Swift ve [diğerleri](https://openidea.sh/en/languages/index).
- **Kod desteği** — Kod tamamlama, kod içinde gezinme, denetimler, hızlı düzeltmeler ve yeniden düzenleme.
- **Çalıştırma ve hata ayıklama** — Kesme noktaları, test çalıştırma, kod kapsamı ölçümü ve profil oluşturma.
- **Yerleşik araçlar** — Git, GitHub çekme istekleri, Docker, terminal, HTTP istemcisi ve veritabanı istemcisi.
- **Uzaktan geliştirme** — Projeleri SSH veya P2P bağlantısıyla, WSL’de ya da geliştirme konteynerlerinde açın.
- **Mobil** — Projelerinize, terminallerinize ve ajanlarınıza telefonunuzdan erişin.
- **Eklentiler** — [Mağazadan](https://openidea.sh/plugins) yüklediğiniz eklentiler WebAssembly korumalı alanında çalışır.

## Kodlama ajanları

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

Claude Code, Codex, Gemini CLI, GitHub Copilot, Cursor ve OpenCode’u mevcut hesaplarınızla kullanın. [ACP](https://agentclientprotocol.com) destekleyen diğer ajanları da ekleyebilirsiniz.

- **Swarm** — Hedefinizi koordinatöre iletin. Koordinatör işi en fazla sekiz ajana dağıtır ve dallar birleştirilmeden önce kodun incelenmesini sağlar.
- **Karşılaştırma** — Aynı istemi birden fazla modele gönderin. Her model ayrı bir Git çalışma ağacında çalışır. Sonuçları karşılaştırıp istediğiniz çözümü seçin.
- **İnceleme** — Değişiklikleri görev veya konuşma turu bazında inceleyin, satırlara yorum ekleyin ve tek tek değişiklikleri geri alın.
- **Ajan değiştirme** — Claude Code ile başladığınız konuşmaya Codex ile devam edin.
- **Zamanlama** — Görevleri kendi bilgisayarınızda veya uzak bir makinede düzenli aralıklarla çalıştırın.

[Ajanlar hakkında daha fazla bilgi →](https://openidea.sh/en/guide/agents)

## Uzaktan geliştirme

Kodunuzu uzak bir makinede tutun. Dil sunucuları, derleme işlemleri ve ajanlar orada çalışır. Dizüstü bilgisayarınızın kapağını kapatsanız da işlemler devam eder.

Başka bir bilgisayardan bağlanarak aynı terminallere ve ajan oturumlarına dönebilirsiniz. OpenIDEA Mobile ile doğrudan sunucuya bağlanıp komutları onaylayabilir, soruları yanıtlayabilir ve yeni görevler başlatabilirsiniz.

[SSH](https://openidea.sh/en/guide/remote/ssh) · [Geliştirme konteynerleri](https://openidea.sh/en/guide/remote/containers) · [P2P](https://openidea.sh/en/guide/remote/p2p) · [Mobil](https://openidea.sh/en/guide/remote/mobile)

## Performans testi

Yaklaşık 770 dosyadan oluşan [freqtrade](https://github.com/freqtrade/freqtrade) adlı Python projesinin açılış ve kapanış ölçümleri.

| Pencerenin açılması | CPU kullanımının dengelenmesi | Bellek (USS) |   Çıkış   |
| :-----------------: | :---------------------------: | :----------: | :-------: |
|      **0.9 s**      |           **1.1 s**           |  **169 MB**  | **0.3 s** |

Testler Windows 11, 32 çekirdekli AMD işlemci ve 62 GB RAM ile yapıldı. Değerler, önbellek ısıtıldıktan sonra yapılan beş ölçümün medyanıdır. Bellek kullanımına tüm alt süreçler dahildir.

[Testi kendiniz çalıştırın →](perf/compare)

## Belgeler

Kılavuzlar, desteklenen diller ve yapılandırma seçenekleri için [openidea.sh](https://openidea.sh/en/introduction) adresini ziyaret edin.

Eklenti mi geliştirmek istiyorsunuz? [Rust SDK hızlı başlangıç kılavuzuyla](https://openidea.sh/en/plugins/quickstart) başlayın. Eklenti API’si önizleme aşamasındadır.

## Katkıda bulunma

Çekme isteği göndermeden önce lütfen [katkı kılavuzunu](CONTRIBUTING.md) okuyun.

[Geliştirme ortamını kurma](https://openidea.sh/en/contribute/setup) · [Hata bildir](https://github.com/l0ng-ai/openidea/issues) · [Güvenlik politikası](SECURITY.md)

## Lisans

[Apache 2.0](LICENSE) · [Üçüncü taraf lisansları](THIRD_PARTY_LICENSES.md)

---

**Topluluğumuza katılın** · [Discord](https://discord.gg/AsZqMgxZm) · [X](https://x.com/l0ng_ai)
